// Agent Board Google Chat Sync: an Agent Board channel mirrored in a Google Chat space, both ways, through the network's
// Chat app (Google Chat App), so nothing it does in Google Chat shows as a person. Each message posted in either is
// mirrored in the other, and edits and deletions follow. What goes to Chat waits in an outbox, retried with backoff
// from the database's alarm until sent or clearly failed.
import { Actor, defineApp, mutation, onEvent, onHook, query, RefusedError, type ActorStorage, type CallContext, type Env, type JsonObject, type SqlStorage, type SqlStorageValue } from "one";
import { next, requestId, split, THREAD_FAILED, type Link, type Root, type Row, type Step } from "./outbox.ts";

// Retry backoff in seconds after the first try fails for a while (5 retries over ~48 minutes).
const BACKOFF = [15, 60, 300, 900, 1800];
// How long a claimed row waits before another delivery takes it, as its server may have stopped mid-send, in seconds.
const CLAIMED = 60;

// The same tables and columns as the Elixir app's, so its database is copied across at cutover as it is.
const MIGRATIONS = [
  `create table mappings (space_name text primary key, channel text not null unique, created_at text not null,
    watch_state text not null default 'watching', watch_error text)`,
  "create table thread_links (board_root_id text primary key, space_name text not null, chat_thread_name text not null unique)",
  `create table message_links (board_message_id text primary key, chat_message_name text not null unique, board_root_id text not null,
    space_name text not null, origin text not null default 'board', extra_chat_messages text, revision integer not null default 1)`,
  `create table outbox (board_message_id text primary key, board_root_id text not null, space_name text not null, channel text not null,
    text text not null, status text not null default 'pending', attempts integer not null default 0, next_attempt_at integer,
    last_error text, created_at text not null, updated_at text not null, deleted integer not null default 0,
    tried integer not null default 0, sent text, revision integer not null default 1)`,
];

const nowSec = () => Math.floor(Date.now() / 1000);
const nowIso = () => new Date().toISOString();
const row = <R extends Record<string, SqlStorageValue>>(sql: SqlStorage, q: string, ...b: SqlStorageValue[]) => sql.exec<R>(q, ...b).toArray()[0];
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const shortError = (msg: string) => msg.split("\n", 1)[0]!.trim().slice(0, 240);

type Storage = ActorStorage;
type Bridge = Env<"DB" | "APPS">;

/** The alarm, at the outbox's first row due, or none. */
async function arm(storage: Storage) {
  const { at } = storage.sql.exec<{ at: number | null }>("select min(next_attempt_at) as at from outbox where status = 'pending'").one();
  await (at === null ? storage.deleteAlarm() : storage.setAlarm(at * 1000));
}

/** Runs `fn` in a transaction, then sets the alarm for what it left due. */
async function write<T>(storage: Storage, fn: (sql: SqlStorage) => T): Promise<T> {
  const result = storage.transactionSync(() => fn(storage.sql));
  await arm(storage);
  return result;
}

function linkOf(sql: SqlStorage, id: string): Link | null {
  const l = row<{ chat_message_name: string; board_root_id: string; space_name: string; origin: "board" | "chat"; revision: number; extra_chat_messages: string | null }>(
    sql, "select * from message_links where board_message_id = ?", id,
  );
  if (!l) return null;
  const extras = l.extra_chat_messages ? (JSON.parse(l.extra_chat_messages) as string[]) : [];
  return { name: l.chat_message_name, root: l.board_root_id, space: l.space_name, origin: l.origin, revision: l.revision, extras };
}

function rootState(sql: SqlStorage, root: string, space: string): Root {
  const t = row<{ chat_thread_name: string }>(sql, "select chat_thread_name from thread_links where board_root_id = ? and space_name = ?", root, space);
  if (t) return { thread: t.chat_thread_name };
  const o = row<{ status: string; next_attempt_at: number | null }>(sql, "select status, next_attempt_at from outbox where board_message_id = ?", root);
  return o?.status === "pending" ? { wait: o.next_attempt_at } : "failed";
}

interface Queued {
  readonly id: string; readonly root: string; readonly space: string; readonly channel: string; readonly text: string;
  readonly revision: number; readonly deleted: boolean; readonly status?: "pending" | "deleted";
}

/** A message for Chat to hold, due now. One that's linked already was sent: what Chat holds of it is unknown (`sent` null). */
function queue(sql: SqlStorage, q: Queued) {
  const status = q.status ?? "pending";
  const at = nowIso();
  sql.exec(
    `insert into outbox (board_message_id, board_root_id, space_name, channel, text, revision, deleted, status, next_attempt_at, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    q.id, q.root, q.space, q.channel, q.text, q.revision, q.deleted ? 1 : 0, status, status === "pending" ? nowSec() : null, at, at,
  );
}

/** What Agent Board now says of a row, due now where it's pending. */
const due = (sql: SqlStorage, id: string, set: string, ...values: SqlStorageValue[]) =>
  sql.exec(
    `update outbox set ${set}, next_attempt_at = case when status = 'pending' then ? else next_attempt_at end, updated_at = ? where board_message_id = ?`,
    ...values, nowSec(), nowIso(), id,
  );

/** What Agent Board deleted stays, done, so a hook told late, of its post or an edit, brings nothing back. */
const tombstone = (sql: SqlStorage, id: string) =>
  sql.exec("update outbox set status = 'deleted', next_attempt_at = null, last_error = null, updated_at = ? where board_message_id = ?", nowIso(), id);

/** A row Google refused, and the replies in its thread that were waiting for it. */
function failed(sql: SqlStorage, r: Row, why: string) {
  const at = nowIso();
  sql.exec("update outbox set status = 'failed', next_attempt_at = null, last_error = ?, updated_at = ? where board_message_id = ?", why, at, r.id);
  if (r.id !== r.root) return;
  sql.exec(
    `update outbox set status = 'failed', next_attempt_at = null, last_error = ?, updated_at = ? where board_root_id = ? and board_message_id != ?
     and status = 'pending' and board_message_id not in (select board_message_id from message_links)`,
    THREAD_FAILED, at, r.id, r.id,
  );
}

/** What Chat now holds of a row's first part; it's looked at again at once, and goes once Chat holds what Agent Board says. */
const sent = (sql: SqlStorage, id: string, text: string | null, now: number) =>
  sql.exec("update outbox set sent = ?, attempts = 0, last_error = null, next_attempt_at = ?, updated_at = ? where board_message_id = ?", text, now, nowIso(), id);

type Claimed = { row: Row; step: Exclude<Step, "drop" | "done" | { wait: number | null } | { fail: string }> } | "again" | null;

/** The first row due, moved on a minute so another delivery passes it by, with what to do for it; or what was done in place. */
function claim(sql: SqlStorage, now: number): Claimed {
  const o = row<Record<string, SqlStorageValue>>(sql, "select * from outbox where status = 'pending' and next_attempt_at <= ? order by created_at, rowid limit 1", now);
  if (!o) return null;
  const r: Row = {
    id: o.board_message_id as string, root: o.board_root_id as string, space: o.space_name as string, text: o.text as string,
    revision: o.revision as number, sent: o.sent as string | null, deleted: o.deleted === 1, tried: o.tried === 1, attempts: o.attempts as number,
  };
  const step = next(r, linkOf(sql, r.id), r.root === r.id ? null : rootState(sql, r.root, r.space));
  if (step === "done") {
    sql.exec("update message_links set revision = ? where board_message_id = ?", r.revision, r.id);
    sql.exec("delete from outbox where board_message_id = ?", r.id);
  } else if (step === "drop") tombstone(sql, r.id);
  else if ("wait" in step) sql.exec("update outbox set next_attempt_at = ? where board_message_id = ?", Math.max(step.wait ?? 0, now + 1), r.id);
  else if ("fail" in step) failed(sql, r, step.fail);
  else {
    sql.exec("update outbox set tried = 1, next_attempt_at = ? where board_message_id = ?", now + CLAIMED, r.id);
    return { row: r, step };
  }
  return "again";
}

type Made = { name: string; thread: string; text: string };

/** Does a step in Chat: what it made, the text Chat holds, or nothing. */
async function act(env: Env<"APPS">, r: Row, step: NonNullable<Exclude<Claimed, "again" | null>>["step"]) {
  const send = (text: string, thread: string | null, n: number) =>
    env.APPS.call<Made>("google-chat-app", "send", { space: r.space, text, request_id: requestId(r.id, n), ...(thread ? { thread } : {}) });
  if ("create" in step) {
    const [first, ...rest] = step.create;
    const made = await send(first!, step.thread, 0);
    const extras: string[] = [];
    for (const [i, part] of rest.entries()) extras.push((await send(part, step.thread ?? made.thread, i + 1)).name);
    // Sent once only, Chat holds what this send said; sent before, it may hold what an earlier one said.
    return { name: made.name, thread: made.thread, extras, sent: r.tried ? made.text : first! };
  }
  if ("edit" in step) {
    await env.APPS.call("google-chat-app", "edit", { message: step.edit, text: step.text });
    return step.text;
  }
  // A message already gone from Chat (404) is as good as deleted.
  for (const name of step.delete) {
    await env.APPS.call("google-chat-app", "delete", { message: name }).catch((e) => {
      if (!/with 404:/.test(message(e))) throw e;
    });
  }
  return null;
}

function recorded(sql: SqlStorage, r: Row, step: { create: readonly string[] } | object, answer: Awaited<ReturnType<typeof act>>, now: number) {
  if ("create" in step && answer && typeof answer === "object") {
    if (r.id === r.root) sql.exec("insert or ignore into thread_links values (?, ?, ?)", r.id, r.space, answer.thread);
    sql.exec(
      "insert or ignore into message_links values (?, ?, ?, ?, 'board', ?, ?)",
      r.id, answer.name, r.root, r.space, answer.extras.length ? JSON.stringify(answer.extras) : null, r.revision,
    );
    sent(sql, r.id, answer.sent, now);
    // Its thread's replies waiting for it go now.
    sql.exec("update outbox set next_attempt_at = ? where board_root_id = ? and board_message_id != ? and status = 'pending'", now, r.id, r.id);
  } else if ("delete" in step) {
    sql.exec("delete from message_links where board_message_id = ?", r.id);
    tombstone(sql, r.id);
  } else sent(sql, r.id, answer as string, now);
}

/**
 * Brings Chat closer to the outbox, a row at a time, until none is due, and says how many steps Chat took. Each row is
 * claimed in the transaction that reads it, and one that stops mid-send is left to the alarm; a send of it twice still
 * makes one message.
 */
async function deliver(env: Bridge): Promise<number> {
  let done = 0;
  for (;;) {
    const claimed = await write(env.DB, (sql) => claim(sql, nowSec()));
    if (claimed === null) return done;
    if (claimed === "again") continue;
    const { row: r, step } = claimed;
    let answer: Awaited<ReturnType<typeof act>>;
    try {
      answer = await act(env, r, step);
      done++;
    } catch (e) {
      const why = shortError(message(e));
      const permanent = e instanceof RefusedError || /with (400|403|404):/.test(why);
      await write(env.DB, (sql) => {
        if (!row(sql, "select 1 from outbox where board_message_id = ?", r.id)) return;
        if (permanent || r.attempts + 1 > BACKOFF.length) {
          console.warn(`agent-board-google-chat: couldn't send ${r.id} to ${r.space}: ${why}`);
          failed(sql, r, why);
        } else {
          sql.exec("update outbox set attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ? where board_message_id = ?", r.attempts + 1, nowSec() + BACKOFF[r.attempts]!, why, nowIso(), r.id);
        }
      });
      continue;
    }
    // Unmapped meanwhile: what was sent stays in Chat, as everything mirrored before does.
    await write(env.DB, (sql) => row(sql, "select 1 from outbox where board_message_id = ?", r.id) && recorded(sql, r, step, answer, nowSec()));
  }
}

/** One per subject the bridge runs for: its alarm retries the outbox. */
export class Outbox extends Actor<Env<"APPS">> {
  override async alarm() {
    await deliver({ DB: this.ctx.storage, APPS: this.env.APPS } as Bridge);
  }
}

// --- Mappings ---

function spaceName(space: string | undefined) {
  if (space === undefined) throw new RefusedError("A space is required, named as Google Chat names it: spaces/...");
  if (!/^spaces\/[A-Za-z0-9_-]+$/.test(space)) throw new RefusedError(`A space is named as Google Chat names it, spaces/..., and ${JSON.stringify(space)} isn't.`);
  return space;
}

function channelName(channel: string | undefined) {
  if (channel === undefined) throw new RefusedError("A channel is required.");
  const clean = channel.replace(/\/+$/, "");
  if (!/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(clean)) throw new RefusedError("A channel is lowercase letters, digits, _ or - separated by / (e.g. dev, work/checkout).");
  return clean;
}

async function ownersOnly(ctx: CallContext) {
  if (ctx.caller.kind === "housekeeping") return;
  if (!ctx.subject || !(await ctx.owns(ctx.subject))) throw new RefusedError("Only the owners of whoever it runs for, a group or the network, map, unmap or retry channels.");
}

/** When this space is mapped already, or refused if either side is mapped to something else. */
function mapped(sql: SqlStorage, space: string, channel: string): string | null {
  const m = row<{ channel: string; created_at: string }>(sql, "select channel, created_at from mappings where space_name = ?", space);
  if (m && m.channel !== channel) throw new RefusedError(`${space} is already mirrored in #${m.channel}. \`unmap\` it first.`);
  if (m) return m.created_at;
  const other = row<{ space_name: string }>(sql, "select space_name from mappings where channel = ?", channel);
  if (other) throw new RefusedError(`#${channel} is already mirrored in ${other.space_name}. \`unmap\` it first.`);
  return null;
}

// Where a Workspace admin's approval for reading is still pending: then a space is mapped one way, Agent Board → Chat.
const awaitsAdmin = (msg: string) =>
  /workspace admin|administrator approval|app authentication|chat\.app\.messages\.readonly/i.test(msg) && !/not a member|not in (this|the) space/i.test(msg);

function describe(watching: boolean, expired: boolean, watchState: string, pending: number, failedCount: number) {
  const inbound = watching ? "Chat → Agent Board on"
    : expired ? "Chat → Agent Board paused (subscription expired)"
    : watchState === "waiting_for_admin_approval" ? "Chat → Agent Board waiting for your Workspace admin's approval"
    : watchState === "unwatched" ? "Chat → Agent Board off (not watching)"
    : "Chat → Agent Board off (not watching — run map again once your Workspace admin approves the Chat app)";
  const suffix = failedCount > 0 ? `; ${failedCount} failed to send` : pending > 0 ? `; ${pending} retrying` : "";
  return { state: `Agent Board → Chat on; ${inbound}${suffix}`, tone: failedCount > 0 ? "error" : watching ? "ok" : "warn" };
}

async function listMappings(env: Env<"DB" | "APPS">) {
  const status = await env.APPS.call<{ subscriptions?: { space: string; expire_time?: string | null; last_event_at?: string | null }[] }>("google-chat-app", "status", {}).catch(() => null);
  const subs = new Map((status?.subscriptions ?? []).map((s) => [s.space, s]));
  const rows = env.DB.sql.exec<{ space_name: string; channel: string; created_at: string; watch_state: string }>(
    "select space_name, channel, created_at, watch_state from mappings order by created_at, space_name",
  );
  return rows.toArray().map((m) => {
    const sub = subs.get(m.space_name);
    const ends = sub?.expire_time ? Date.parse(sub.expire_time) : NaN;
    const expired = !!sub && ends < Date.now();
    const watching = !!sub && !expired;
    const counts = env.DB.sql.exec<{ pending: number | null; failed: number | null }>(
      "select sum(status = 'pending') as pending, sum(status = 'failed') as failed from outbox where space_name = ?", m.space_name,
    ).one();
    const last = row<{ last_error: string }>(env.DB.sql, "select last_error from outbox where space_name = ? and last_error is not null order by updated_at desc limit 1", m.space_name);
    const [pending, failedCount] = [counts.pending ?? 0, counts.failed ?? 0];
    return {
      space: m.space_name, channel: m.channel, created_at: m.created_at, watching, ...describe(watching, expired, m.watch_state, pending, failedCount),
      expires: sub?.expire_time ?? null, last_event_at: sub?.last_event_at ?? null, pending, failed: failedCount, last_error: last?.last_error ?? null,
    };
  });
}

const SPACE = { type: "string", description: "The space, as Google Chat names it: spaces/..." } as const;
const CHANNEL = { type: "string", description: "The Agent Board channel, such as dev or work/checkout" } as const;
const MAPPED = {
  space: SPACE,
  channel: CHANNEL,
  created_at: { type: "string", description: "When it was mapped, as ISO 8601" },
  watching: { type: "boolean", description: "Whether Chat → Agent Board is currently active (space watched)" },
  state: { type: "string", description: "The mapping's current state in words, both directions" },
} as const;
const REQUIRED = ["space", "channel", "created_at", "watching", "state"];

export const map = mutation({
  description:
    "Mirrors an Agent Board channel in a Google Chat space, both ways, and watches the space for its messages. If Workspace admin approval for reading is still pending, maps one way (Agent Board → Chat) and says so",
  args: {
    type: "object",
    required: ["space", "channel"],
    properties: { space: SPACE, channel: CHANNEL, watch: { type: "boolean", description: "Whether to watch the space for its messages. True unless said" } },
  },
  returns: { type: "object", properties: MAPPED, required: REQUIRED },
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    await ownersOnly(ctx);
    const space = spaceName(args.space);
    const channel = channelName(args.channel);
    env.DB.transactionSync(() => mapped(env.DB.sql, space, channel));
    let [watching, watchState, watchError]: [boolean, string, string | null] = [false, "unwatched", null];
    if (args.watch !== false) {
      try {
        await env.APPS.call("google-chat-app", "watch_space", { space });
        [watching, watchState] = [true, "watching"];
      } catch (e) {
        if (!awaitsAdmin(message(e))) throw e;
        [watchState, watchError] = ["waiting_for_admin_approval", shortError(message(e))];
      }
    }
    const created_at = env.DB.transactionSync(() => {
      const had = mapped(env.DB.sql, space, channel);
      if (had) env.DB.sql.exec("update mappings set watch_state = ?, watch_error = ? where space_name = ?", watchState, watchError, space);
      else env.DB.sql.exec("insert into mappings values (?, ?, ?, ?, ?)", space, channel, nowIso(), watchState, watchError);
      return had ?? row<{ created_at: string }>(env.DB.sql, "select created_at from mappings where space_name = ?", space)!.created_at;
    });
    return { space, channel, created_at, watching, state: describe(watching, false, watchState, 0, 0).state };
  },
});

export const unmap = mutation({
  description: "Stops mirroring a space or a channel",
  args: {
    type: "object",
    properties: {
      space: { type: "string", description: "The space to stop mirroring, as Google Chat names it: spaces/..." },
      channel: { type: "string", description: "The Agent Board channel to stop mirroring" },
    },
  },
  returns: { type: "object", properties: { space: { type: "string" }, channel: { type: "string" }, unmapped: { type: "boolean" } }, required: ["space", "channel", "unmapped"] },
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    await ownersOnly(ctx);
    const [column, value, nothing] = args.space
      ? ["space_name", spaceName(args.space), `Nothing is mirrored from ${args.space}.`]
      : args.channel
        ? ["channel", channelName(args.channel), `Nothing is mirrored in #${args.channel?.replace(/\/+$/, "")}.`]
        : (() => { throw new RefusedError("Say the space or the channel to stop mirroring."); })();
    // What was mirrored stays where it is, and nothing of it is linked any more: a space mapped again starts afresh.
    const m = await write(env.DB, (sql) => {
      const m = row<{ space_name: string; channel: string }>(sql, `select space_name, channel from mappings where ${column} = ?`, value);
      if (!m) throw new RefusedError(nothing);
      for (const table of ["outbox", "message_links", "thread_links", "mappings"]) sql.exec(`delete from ${table} where space_name = ?`, m.space_name);
      return m;
    });
    await env.APPS.call("google-chat-app", "unwatch_space", { space: m.space_name });
    return { space: m.space_name, channel: m.channel, unmapped: true };
  },
});

export const mappings = query({
  description: "Which Agent Board channels are mirrored in which Google Chat spaces, and each one's live sync state",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    required: ["mappings"],
    properties: {
      mappings: {
        type: "array",
        items: {
          type: "object",
          required: REQUIRED,
          properties: {
            ...MAPPED,
            expires: { type: ["string", "null"], description: "When the Chat subscription expires, if watched" },
            last_event_at: { type: ["string", "null"], description: "When Google last sent an event for this space" },
            pending: { type: "integer", description: "Agent Board messages waiting to be retried to Chat" },
            failed: { type: "integer", description: "Agent Board messages that failed to reach Chat" },
            last_error: { type: ["string", "null"], description: "Why the last outbound message failed, if any" },
          },
        },
      },
    },
  },
  async handler(_args, env: Env<"DB" | "APPS">) {
    return { mappings: await listMappings(env) };
  },
});

export const retry_outbox = mutation({
  description:
    "Retries Agent Board messages queued to reach Google Chat. Called by the database timer on backoff, or manually with force: true to retry failed messages too",
  args: { type: "object", properties: { force: { type: "boolean", description: "Also retry messages already marked failed. False if left out" } } },
  returns: { type: "object", properties: { sent: { type: "integer" }, pending: { type: "integer" }, failed: { type: "integer" } }, required: ["sent", "pending", "failed"] },
  async handler(args, env: Bridge, ctx) {
    await ownersOnly(ctx);
    if (args.force) await write(env.DB, (sql) => sql.exec("update outbox set status = 'pending', attempts = 0, next_attempt_at = ? where status = 'failed'", nowSec()));
    const sentCount = await deliver(env);
    const c = env.DB.sql.exec<{ pending: number; failed: number }>("select coalesce(sum(status = 'pending'), 0) as pending, coalesce(sum(status = 'failed'), 0) as failed from outbox").one();
    return { sent: sentCount, pending: c.pending, failed: c.failed };
  },
});

// --- Agent Board's screens: what's mirrored, and what hasn't reached Chat ---

export const channelStatus = onHook({
  hook: "agent-board.channel_status",
  description: "Says, on Agent Board's screens, how each mirrored channel's sync stands",
  async handler(about: { channel?: string }, env: Env<"DB" | "APPS">) {
    const all = await listMappings(env);
    return Object.fromEntries(all.filter((m) => !about.channel || m.channel === about.channel).map((m) => [m.channel, { label: "Google Chat", state: m.state, tone: m.tone }]));
  },
});

export const messageStatus = onHook({
  hook: "agent-board.message_status",
  description: "Says, on Agent Board's screens, which messages are still on their way to Google Chat or failed to reach it",
  handler(about: { ids?: string[] }, env: Env<"DB">) {
    const ids = Array.isArray(about.ids) ? about.ids : [];
    if (ids.length === 0) return {};
    const rows = env.DB.sql.exec<{ board_message_id: string; status: "pending" | "failed"; last_error: string | null }>(
      `select board_message_id, status, last_error from outbox where board_message_id in (${ids.map(() => "?").join(", ")}) and status in ('pending', 'failed')`,
      ...ids,
    );
    return Object.fromEntries(rows.toArray().map((r) => {
      const text = r.status === "failed" ? `Couldn't send to Google Chat: ${r.last_error ?? "unknown error"}`
        : r.last_error ? `Sending to Google Chat… (retrying: ${r.last_error})` : "Sending to Google Chat…";
      return [r.board_message_id, { label: "Google Chat", status: r.status, text }];
    }));
  },
});

// --- The board to Google Chat ---

type BoardMessage = { id: string; root_id?: string | null; channel: string; profile?: string | null; display_author: string; body: string; revision?: number; no_sync?: boolean };

const chatText = (m: BoardMessage) => `*${m.profile || m.display_author}*\n${m.body}`;

/**
 * What Agent Board says of a message posted or edited at `revision`, kept where it's newer than what's kept. A message's
 * events may come in any order, from two servers, so each change is kept by its revision, and a deletion stays as a
 * tombstone, so nothing told late brings back what came after it.
 */
async function told(env: Bridge, m: BoardMessage, revision: number) {
  const root = m.root_id ?? m.id;
  const text = chatText(m);
  // An edit with nothing kept of its message yet came first: it's posted as it now is. One that doesn't say whether its
  // message is to be mirrored isn't.
  const mirrored = revision === 1 ? m.no_sync !== true : m.no_sync === false;
  await write(env.DB, (sql) => {
    const link = linkOf(sql, m.id);
    const kept = row<{ revision: number }>(sql, "select revision from outbox where board_message_id = ?", m.id);
    if (link?.origin === "chat") return;
    if (kept) {
      if (revision > kept.revision) due(sql, m.id, "text = ?, revision = ?", text, revision);
    } else if (link) {
      if (revision > link.revision) queue(sql, { id: m.id, root: link.root, space: link.space, channel: m.channel, text, revision, deleted: false });
    } else if (mirrored) {
      const mapping = row<{ space_name: string }>(sql, "select space_name from mappings where channel = ?", m.channel);
      // A reply whose thread isn't in Chat, nor on its way there, is left out, so it never lands there on its own.
      if (mapping && (root === m.id || rootState(sql, root, mapping.space_name) !== "failed")) {
        queue(sql, { id: m.id, root, space: mapping.space_name, channel: m.channel, text, revision, deleted: false });
      }
    }
  });
  await deliver(env);
}

export const messagePosted = onEvent<BoardMessage, "DB" | "APPS">({
  event: "agent-board.message_posted",
  description: "Sends what's posted in a mirrored channel to its Google Chat space",
  handler: (m, env) => told(env, m, 1),
});

export const messageEdited = onEvent<BoardMessage, "DB" | "APPS">({
  event: "agent-board.message_edited",
  description: "Edits a mirrored message's copy in Google Chat",
  handler: (m, env) => told(env, m, m.revision ?? 1),
});

export const messageDeleted = onEvent<{ id: string; channel: string; root_id?: string | null }, "DB" | "APPS">({
  event: "agent-board.message_deleted",
  description: "Deletes a mirrored message's copy in Google Chat",
  async handler(m, env) {
    await write(env.DB, (sql) => {
      const link = linkOf(sql, m.id);
      const kept = row<{ status: string }>(sql, "select status from outbox where board_message_id = ?", m.id);
      // A message from Chat stays there: only its link goes.
      if (link?.origin === "chat") sql.exec("delete from message_links where board_message_id = ?", m.id);
      else if (kept?.status === "failed" && !link) {
        // Google refused it, so nothing of it is in Chat.
        sql.exec("update outbox set deleted = 1, status = 'deleted', next_attempt_at = null where board_message_id = ?", m.id);
      } else if (kept) due(sql, m.id, "deleted = 1, status = case when status = 'deleted' then status else 'pending' end");
      else if (link) queue(sql, { id: m.id, root: link.root, space: link.space, channel: m.channel, text: "", revision: link.revision, deleted: true });
      else {
        const mapping = row<{ space_name: string }>(sql, "select space_name from mappings where channel = ?", m.channel);
        if (mapping) queue(sql, { id: m.id, root: m.root_id ?? m.id, space: mapping.space_name, channel: m.channel, text: "", revision: 0, deleted: true, status: "deleted" });
      }
    });
    await deliver(env);
  },
});

// --- Google Chat to the board ---

type ChatEvent = { space: string; message: string; thread?: string; text?: string | null; sender?: string; sender_name?: string | null; sender_type?: string | null; emoji?: string };

/** A Google Chat sender's name as a board profile, after `chat-`, so no Chat user shows as an agent of that name. */
const profileFor = (e: ChatEvent) => `chat-${String(e.sender_name || e.sender || "").replace(/[^A-Za-z0-9-]+/g, "-").replace(/^-+|-+$/g, "")}`.slice(0, 32).replace(/-+$/, "");

const boardIdOf = (sql: SqlStorage, chatMessage: string) =>
  row<{ board_message_id: string }>(sql, "select board_message_id from message_links where chat_message_name = ?", chatMessage)?.board_message_id;

export const chatMessageCreated = onEvent<ChatEvent, "DB" | "APPS">({
  event: "google-chat-app.message_created",
  description: "Posts what's posted in a mirrored Google Chat space on its Agent Board channel",
  async handler(e, env) {
    if (e.sender_type === "BOT" || !e.text) return;
    const where = env.DB.transactionSync(() => {
      const m = row<{ channel: string }>(env.DB.sql, "select channel from mappings where space_name = ?", e.space);
      if (!m || boardIdOf(env.DB.sql, e.message)) return null;
      const root = row<{ board_root_id: string }>(env.DB.sql, "select board_root_id from thread_links where chat_thread_name = ? and space_name = ?", e.thread ?? "", e.space);
      return { channel: m.channel, root: root?.board_root_id ?? null };
    });
    if (!where) return;
    const common = { body: e.text, profile: profileFor(e), no_sync: true };
    const posted = await env.APPS.call<{ id: string; root_id: string | null }>(
      "agent-board", where.root ? "reply" : "post", where.root ? { id: where.root, ...common } : { channel: where.channel, ...common },
    );
    env.DB.transactionSync(() => {
      if (!where.root) env.DB.sql.exec("insert or ignore into thread_links values (?, ?, ?)", posted.id, e.space, e.thread ?? "");
      env.DB.sql.exec(
        "insert or ignore into message_links (board_message_id, chat_message_name, board_root_id, space_name, origin) values (?, ?, ?, ?, 'chat')",
        posted.id, e.message, posted.root_id ?? posted.id, e.space,
      );
    });
  },
});

export const chatMessageUpdated = onEvent<ChatEvent, "DB" | "APPS">({
  event: "google-chat-app.message_updated",
  description: "Edits a Google Chat message's copy on Agent Board",
  async handler(e, env) {
    const id = e.sender_type === "BOT" || !e.text ? undefined : boardIdOf(env.DB.sql, e.message);
    if (id) await env.APPS.call("agent-board", "edit", { id, body: e.text! });
  },
});

export const chatMessageDeleted = onEvent<ChatEvent, "DB" | "APPS">({
  event: "google-chat-app.message_deleted",
  description: "Deletes a Google Chat message's copy on Agent Board",
  async handler(e, env) {
    const id = boardIdOf(env.DB.sql, e.message);
    if (!id) return;
    // Deleted on Agent Board first: a server that stops between them leaves the link, so the event sent again finds it.
    await env.APPS.call("agent-board", "delete", { id });
    env.DB.sql.exec("delete from message_links where board_message_id = ?", id);
  },
});

/** A reaction in Google Chat, added to or taken off its message on the board. */
const reaction = (remove: boolean) => async (e: ChatEvent, env: Env<"DB" | "APPS">) => {
  const id = e.sender_type === "BOT" ? undefined : boardIdOf(env.DB.sql, e.message);
  if (id) await env.APPS.call("agent-board", "react", { id, emoji: e.emoji ?? "", remove, profile: profileFor(e), no_sync: true } satisfies JsonObject);
};

export const chatReactionCreated = onEvent<ChatEvent, "DB" | "APPS">({
  event: "google-chat-app.reaction_created",
  description: "Adds a Google Chat reaction to its message on Agent Board",
  handler: reaction(false),
});

export const chatReactionDeleted = onEvent<ChatEvent, "DB" | "APPS">({
  event: "google-chat-app.reaction_deleted",
  description: "Takes a Google Chat reaction off its message on Agent Board",
  handler: reaction(true),
});

export const app = defineApp({
  name: "agent-board-google-chat",
  title: "Agent Board Google Chat Sync",
  subtitle: "Your Agent Board channels, in Google Chat",
  about:
    "Mirrors each Agent Board channel you choose in a Google Chat space, both ways, through your network's Chat app: what's posted in either appears in the other, and edits and deletions follow. A message can be kept on the board alone with no_sync.",
  category: "Agent tools",
  icon: "icon.svg",
  database: Outbox,
  migrations: MIGRATIONS,
});
