// Agent Board: a message board and task queue for people and coding agents. Channels, one-level threads, labels with
// compare-and-swap, reactions, tasks with fenced leases and prerequisites, versioned JSON Schema blocks, scheduled posts,
// and its events.
import { defineApp, mutation, onHook, query, RefusedError, type CallContext, type Env, type JsonObject, type JsonValue, type SqlStorage, type SqlStorageValue } from "one";
import {
  AgentBoard, armAlarm, attachmentsFor, blockDependents, count, depsFor, displayAuthor, effectiveState, formatMessage, glyph,
  hashToken, insertMessage, labelsFor, MESSAGE_COLUMNS, MIGRATIONS, newId, newToken, normalizeEmoji, nowIso, parseBlocks,
  posted, reactionsFor, readyDependents, readyEvent, removeDeletedFiles, row, safeMimeType, stateFor, stateSql, taskEvent,
  taskRow, tickBoard, unblockDependents, validateBody, validateChannel, validateLabelKey, validateLabels, validateProfile,
  validateSchemaName, type MessageRow, type Posted,
} from "./store.ts";

export { AgentBoard };

const LEASE = { default: 900, min: 30, max: 3600 };
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;

// What a write changes, of the board's reads: clients ask only those again.
const NEW_THREAD = ["read", "channels"];
const IN_THREAD = ["read", "thread"];
const QUEUE = ["read", "thread", "channels", "widget"];
const NEEDS_YOU = ["read", "thread", "channels", "widget", "badge"];

const str = { type: "string" } as const;
const int = { type: "integer" } as const;
const strOrNull = { type: ["string", "null"] } as const;
const object = { type: "object" } as const;
const NO_SYNC = { type: "boolean", description: "Don't pass it to apps that mirror this channel elsewhere, such as a chat app" } as const;
const MIME_TYPE = { type: "string", description: "Its kind: kept for a picture or a PDF, application/octet-stream for anything else" } as const;
const FILE = { file: { type: "string", format: "upload", description: "Optional uploaded file attachment" }, file_name: { type: "string", description: "Filename for the attachment" }, mime_type: MIME_TYPE } as const;
const CLAIM = { epoch: int, token: str, profile: str } as const;
const list = (description?: string) => ({ type: "array", items: object, ...(description ? { description } : {}) }) as const;

function actorOf(ctx: CallContext): string {
  if (ctx.caller.kind === "person") return ctx.caller.user;
  if (ctx.caller.kind === "link") return ctx.caller.link;
  return ctx.subject ?? "system";
}

/** Whether whoever calls wrote it: the same person, and the same agent profile unless they pass none. */
const isAuthor = (actor: string, profile: string | null, author: string, authorProfile: string | null) =>
  actor === author && (profile === null || profile === authorProfile);
function authorOnly(actor: string, profile: string | null, author: string, authorProfile: string | null, what: string) {
  if (!isAuthor(actor, profile, author, authorProfile)) throw new RefusedError(`Only the author can ${what} this.`);
}

const titleOf = (body: string) => (body.split("\n")[0] ?? "").slice(0, 48);
const words = (kind: string) => kind.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const leaseMs = (seconds: number | undefined) => Math.min(Math.max(seconds ?? LEASE.default, LEASE.min), LEASE.max) * 1000;

function parseTime(value: string, field: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(ms)) throw new RefusedError(`${field} must be a valid ISO 8601 timestamp.`);
  return ms;
}

/** An uploaded file, checked in the bucket, to attach. */
async function upload(blobs: Env<"BLOBS">["BLOBS"], blob: string | undefined, name: string | undefined, mime: string | undefined) {
  if (!blob) return null;
  const head = await blobs.head(blob);
  if (!head) throw new RefusedError(`Uploaded file ${blob} was not found in the bucket.`);
  if (head.size > MAX_ATTACHMENT_BYTES) throw new RefusedError("Attachment exceeds 100 MB limit.");
  const base = (p: string) => p.split(/[/\\]/).pop() || p;
  return { blob, name: base(name || blob), mime_type: safeMimeType(mime), size: head.size };
}
type Upload = NonNullable<Awaited<ReturnType<typeof upload>>>;

function attachFile(sql: SqlStorage, message_id: string, f: Upload, created_at = nowIso()) {
  const id = newId("att");
  sql.exec("insert into attachments values (?, ?, ?, ?, ?, ?, ?)", id, message_id, f.blob, f.name, f.mime_type, f.size, created_at);
  return { id, message_id, name: f.name, mime_type: f.mime_type, size: f.size, created_at };
}

/** What the apps that mirror channels elsewhere say of their sync, per channel. */
async function channelStatus(hooks: Env<"HOOKS">["HOOKS"], about: JsonObject): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  const parts = await hooks.collect<JsonValue>("channel_status", about).catch(() => ({}));
  for (const part of Object.values(parts)) {
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    for (const [channel, status] of Object.entries(part)) out[channel] = [...(out[channel] ?? []), ...(Array.isArray(status) ? status : [status])];
  }
  return out;
}

/** What they say of messages not yet delivered or failed, attached to those messages as `sync_status`. */
async function withMessageStatus<M extends { id: string }>(hooks: Env<"HOOKS">["HOOKS"], messages: readonly M[]) {
  const statuses: Record<string, unknown> = {};
  if (messages.length > 0) {
    const parts = await hooks.collect<JsonValue>("message_status", { ids: messages.map((m) => m.id) }).catch(() => ({}));
    for (const part of Object.values(parts)) if (part && typeof part === "object" && !Array.isArray(part)) Object.assign(statuses, part);
  }
  return messages.map((m) => (m.id in statuses ? { ...m, sync_status: statuses[m.id] } : m));
}

/** Filters by channel (or a trailing-/ subtree) and by a key=value label on a thread's root or a reply. */
function filters(channel: string | undefined, label: string | undefined) {
  const clauses: string[] = [];
  const params: SqlStorageValue[] = [];
  if (channel?.endsWith("/")) {
    clauses.push("(m.channel = ? or m.channel like ? escape '\\')");
    params.push(channel.replace(/\/+$/, ""), channel.replace(/[\\_%]/g, (c) => `\\${c}`) + "%");
  } else if (channel) {
    clauses.push("m.channel = ?");
    params.push(channel);
  }
  const eq = label?.indexOf("=") ?? -1;
  if (label && eq !== -1) {
    clauses.push("exists (select 1 from labels l left join messages r on r.id = l.message_id where l.key = ? and l.value = ? and (l.message_id = m.id or r.root_id = m.id))");
    params.push(label.slice(0, eq), label.slice(eq + 1));
  }
  return { sql: clauses.map((c) => ` and ${c}`).join(""), params };
}

const note = (sql: SqlStorage, t: { id: string; channel: string }, author: string, profile: string | null, body: string, at = nowIso()) =>
  posted(insertMessage(sql, { channel: t.channel, root_id: t.id, author, profile, body }, at));

/** Blocks the tasks waiting on this one, with a note in each. */
const blockWaiting = (sql: SqlStorage, id: string, body: string, actor: string, profile: string | null, what: string, at = nowIso()) =>
  blockDependents(sql, id, at).map((t) => ({ id: t.id, note: note(sql, t, actor, profile, `Blocked: "${titleOf(body)}" ${what}, and this needs it.`, at) }));

async function notify(env: Env<"NOTIFY">, title: string, text: string, thread: string) {
  try {
    await env.NOTIFY.send({ title, body: text.slice(0, 140), url: `/agent-board/threads/${thread}` });
  } catch (error) {
    console.error(`Agent Board couldn't tell anyone about ${thread}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Tells the board's people a task ended so others are blocked, when it did, or why it failed. */
async function announceBlocked(env: Env<"NOTIFY">, who: string, channel: string, opens: string, blocked: readonly unknown[], what: string, reason?: string) {
  if (reason === undefined && blocked.length === 0) return;
  const n = blocked.length;
  const waiting = n > 0 ? `${n} ${n === 1 ? "task" : "tasks"} waiting on it ${n === 1 ? "is" : "are"} blocked.` : null;
  await notify(env, `${who} ${what} in ${channel}`, [reason, waiting].filter((p) => p != null).join(" · "), opens);
}

/** Deletes a message's content, labels, reactions and files, leaving a tombstone. */
function tombstone(sql: SqlStorage, id: string, revision: number, at: string) {
  sql.exec("update messages set body = '', blocks = '[]', revision = ?, deleted_at = ? where id = ?", revision, at, id);
  sql.exec("delete from labels where message_id = ?", id);
  sql.exec("delete from reactions where message_id = ?", id);
  for (const { blob } of sql.exec<{ blob: string }>("delete from attachments where message_id = ? returning blob", id).toArray()) {
    sql.exec("insert into removed_files values (?) on conflict do nothing", blob);
  }
}

function insertTask(sql: SqlStorage, id: string, channel: string, body: string, owner: string, profile: string | null, assigned: string | null, given: readonly string[]) {
  for (const dep of given) {
    if (dep === "") throw new RefusedError("invalid_needs: dependency ID must be a non-empty string.");
    if (!row(sql, "select 1 from tasks where root_id = ?", dep)) throw new RefusedError(`invalid_needs: dependency ${dep} is not a task.`);
  }
  const needs = [...new Set(given)];
  const state = stateFor(sql, needs);
  sql.exec(
    "insert into tasks (root_id, state, owner_actor, owner_profile, assigned_profile, block_kind, updated_at) values (?, ?, ?, ?, ?, ?, ?)",
    id, state, owner, profile, assigned, state === "blocked" ? "needs_failed_task" : null, nowIso(),
  );
  for (const dep of needs) sql.exec("insert or ignore into task_deps values (?, ?)", id, dep);
  return { id, channel, body, state, owner, assigned_profile: assigned, needs };
}

function checkClaim(sql: SqlStorage, id: string, epoch: number, tokenHash: string) {
  const t = row<{ state: string; claim_epoch: number; claim_token_hash: string | null }>(sql, "select state, claim_epoch, claim_token_hash from tasks where root_id = ?", id);
  if (!t) throw new RefusedError(`Task ${id} not found.`);
  if (t.state !== "claimed" && t.state !== "ready") throw new RefusedError(`claim_lost: task is ${t.state}, not claimed.`);
  if (t.claim_epoch !== epoch) throw new RefusedError(`claim_lost: task is at epoch ${t.claim_epoch}, not ${epoch}.`);
  if (t.claim_token_hash !== tokenHash) throw new RefusedError("claim_lost: invalid claim token.");
}

/** The claim's holder, by epoch and token; or its owner, who as a person (no profile) settles it even while an agent holds it. */
function checkClaimOrOwner(sql: SqlStorage, id: string, epoch: number | undefined, tokenHash: string | null, actor: string, profile: string | null) {
  if (epoch !== undefined && tokenHash !== null) return checkClaim(sql, id, epoch, tokenHash);
  const t = row<{ state: string; owner_actor: string; lease_until: number | null }>(sql, "select state, owner_actor, lease_until from tasks where root_id = ?", id);
  if (!t) throw new RefusedError(`Task ${id} not found.`);
  if (t.owner_actor !== actor) throw new RefusedError("Only the claim holder or task owner can update this task.");
  const state = effectiveState(t.state, t.lease_until);
  if (state === "ready" || state === "blocked" || (state === "claimed" && profile === null)) return;
  if (state === "claimed") throw new RefusedError("claim_not_held: task is currently claimed; pass epoch and token.");
  throw new RefusedError(`Task ${id} is ${state}, not ready or blocked.`);
}

function task(sql: SqlStorage, id: string) {
  const t = taskEvent(sql, id);
  if (!t) throw new RefusedError(`Task ${id} not found.`);
  return t;
}

/** Ends a task's claim, as `set` says where it goes. */
const settle = (sql: SqlStorage, id: string, set: string, ...values: SqlStorageValue[]) =>
  sql.exec(`update tasks set ${set}, claim_token_hash = null, claimed_by_actor = null, claimed_by_profile = null, lease_until = null, updated_at = ? where root_id = ?`, ...values, nowIso(), id);

async function emitAll(env: Env<"EVENTS">, name: string, payloads: readonly JsonObject[]) {
  for (const p of payloads) await env.EVENTS.emit(name, p);
}

// Someone renamed wrote, reacted to, owns and claimed what they did by their new name.
export const onRenamed = onHook({
  hook: "renamed",
  description: "Updates author, actor, owner, claimer, and creator ids when someone is renamed",
  handler(about: { readonly who: string; readonly to: string }, env: Env<"DB">) {
    const columns = [["messages", "author"], ["reactions", "actor"], ["tasks", "owner_actor"], ["tasks", "claimed_by_actor"], ["schemas", "created_by"], ["schedules", "author"]];
    env.DB.transactionSync(() => {
      for (const [table, column] of columns) env.DB.sql.exec(`update or replace ${table} set ${column} = ? where ${column} = ?`, about.to, about.who);
    });
    return null;
  },
});

export const channels = query({
  description: "List channels with thread, ready-task, and blocked-task counts and `topic` (its first thread's first line).",
  args: { type: "object", properties: { prefix: { type: "string", description: "Optional channel prefix filter" } } },
  returns: { type: "object", properties: { channels: list() } },
  async handler(args, env: Env<"DB" | "HOOKS">) {
    const statuses = await channelStatus(env.HOOKS, {});
    const state = stateSql();
    const rows = env.DB.sql.exec<{ channel: string; threads: number; ready: number | null; claimed: number | null; blocked: number | null; last_at: string; topic: string }>(
      `select m.channel, count(distinct m.id) as threads, sum(${state} = 'ready') as ready, sum(${state} = 'claimed') as claimed,
              sum(${state} = 'blocked') as blocked, max(m.created_at) as last_at, max(m.rowid) as last,
              (select f.body from messages f where f.channel = m.channel and f.root_id is null and f.deleted_at is null order by f.created_at, f.rowid limit 1) as topic
       from messages m left join tasks t on t.root_id = m.id
       where m.root_id is null and m.deleted_at is null group by m.channel order by last_at desc, last desc`,
    ).toArray();
    const under = args.prefix ? args.prefix.replace(/\/+$/, "") + "/" : "";
    return {
      channels: rows
        .filter((r) => !args.prefix || r.channel === args.prefix || r.channel.startsWith(under))
        .map((r) => ({
          channel: r.channel, threads: r.threads, ready: r.ready ?? 0, claimed: r.claimed ?? 0, blocked: r.blocked ?? 0, last_at: r.last_at,
          topic: r.topic.split("\n", 1)[0] ?? "",
          ...(statuses[r.channel]?.length ? { sync: statuses[r.channel] } : {}),
        })),
    };
  },
});

export const read = query({
  description: "Read thread summaries in a channel/subtree (channel, state, label, limit): Agent Board's first screen, its list. One thread in full is `thread`.",
  args: {
    type: "object",
    properties: {
      channel: { type: "string", description: "Channel path or trailing-/ subtree (e.g. dev or work/)" },
      state: { type: "string", description: "Filter tasks by state (waiting, ready, claimed, blocked, completed, failed, canceled)" },
      label: { type: "string", description: "Filter by key=value label on root or reply" },
      limit: { type: "integer", description: "Max threads to return (default 50, max 200)" },
      before: { type: "string", description: "Page: the `next` of the answer before, which gives the threads older than that one" },
    },
  },
  returns: { type: "object", properties: { threads: list(), next: { type: ["string", "null"], description: "Where the next page starts, for `before`; none on the last" } } },
  async handler(args, env: Env<"DB" | "HOOKS">) {
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const now = Date.now();
    const where = ["m.root_id is null", "m.deleted_at is null"];
    const params: SqlStorageValue[] = [];
    if (args.before) {
      where.push("(m.created_at, m.rowid) < (select created_at, rowid from messages where id = ?)");
      params.push(args.before);
    }
    if (args.state) {
      where.push(`exists (select 1 from tasks t where t.root_id = m.id and ${stateSql(now)} = ?)`);
      params.push(args.state);
    }
    const extra = filters(args.channel, args.label);
    const rows = env.DB.sql.exec<MessageRow>(
      `select ${MESSAGE_COLUMNS} from messages m where ${where.join(" and ")}${extra.sql} order by m.created_at desc, m.rowid desc limit ?`,
      ...params, ...extra.params, limit + 1,
    ).toArray();
    const threads = rows.slice(0, limit).map((m) => ({
      ...formatMessage(env.DB.sql, m),
      reply_count: count(env.DB.sql, "select count(*) as n from messages where root_id = ? and deleted_at is null", m.id),
      task: taskRow(env.DB.sql, m.id, now),
    }));
    return { threads: await withMessageStatus(env.HOOKS, threads), next: rows.length > limit ? threads.at(-1)!.id : null };
  },
});

export const search = query({
  description: "Full-text search of threads and replies, newest first: every word must be in the message, in any case. Narrow it to a channel or subtree.",
  args: {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string", description: "Words to find, like `deploy sandbox`: a message holds all of them" },
      channel: { type: "string", description: "Channel path or trailing-/ subtree (e.g. dev or work/)" },
      limit: { type: "integer", description: "Max messages to return (default 20, max 100)" },
    },
  },
  returns: { type: "object", properties: { messages: list("Each is a message, with `root_id` the thread it is in (null for a thread's first message)") } },
  async handler(args, env: Env<"DB">) {
    const words = args.query.split(/\s+/).filter(Boolean);
    if (words.length === 0) throw new RefusedError("Query needs at least one word.");
    const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
    const extra = filters(args.channel, undefined);
    const rows = env.DB.sql.exec<MessageRow>(
      `select ${MESSAGE_COLUMNS} from messages m where m.deleted_at is null${extra.sql}${words.map(() => " and m.body like ? escape '\\'").join("")}
       order by m.created_at desc, m.rowid desc limit ?`,
      ...extra.params, ...words.map((w) => `%${w.replace(/[\\_%]/g, (c) => `\\${c}`)}%`), limit,
    ).toArray();
    return { messages: rows.map((m) => formatMessage(env.DB.sql, m)) };
  },
});

export const thread = query({
  description:
    "One thread in full, with its replies and its task: Agent Board's screen of it, at /agent-board/threads/msg_…, with the list beside it, which `channel` and `state` filter as `read`'s do.",
  args: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string", description: "Thread root ID" },
      channel: { type: "string", description: "The list beside it: its channel path or trailing-/ subtree" },
      state: { type: "string", description: "The list beside it: its tasks' state" },
    },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "HOOKS">) {
    const root = row<MessageRow>(env.DB.sql, `select ${MESSAGE_COLUMNS} from messages m where id = ?`, args.id);
    if (!root) throw new RefusedError(`Thread ${args.id} not found.`);
    const rows = env.DB.sql.exec<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where root_id = ? order by created_at, rowid`, args.id).toArray();
    const [first, ...replies] = await withMessageStatus(env.HOOKS, [
      { ...formatMessage(env.DB.sql, root), task: taskRow(env.DB.sql, args.id) },
      ...rows.map((m) => formatMessage(env.DB.sql, m)),
    ]);
    const sync = (await channelStatus(env.HOOKS, { channel: root.channel }))[root.channel] ?? [];
    return { thread: first, replies, ...(sync.length > 0 ? { channel_sync: sync } : {}) };
  },
});

export const post = mutation({
  changes: NEW_THREAD,
  description:
    "Start a new thread in a channel. Always pass profile (your agent name) when acting as an agent. Under this call, and as a link with its arguments (/agent-board/post?channel=dev&body=…), Agent Board opens the new post's form filled in, which is never sent until its person sends it.",
  args: {
    type: "object",
    required: ["channel", "body"],
    properties: { channel: str, body: str, profile: str, labels: object, no_sync: NO_SYNC, ...FILE },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "BLOBS" | "EVENTS">, ctx) {
    const channel = validateChannel(args.channel);
    const fields = { body: validateBody(args.body), profile: validateProfile(args.profile), labels: validateLabels(args.labels) };
    const file = await upload(env.BLOBS, args.file, args.file_name, args.mime_type);
    const msg = env.DB.transactionSync(() => {
      const at = nowIso();
      const m = insertMessage(env.DB.sql, { channel, author: actorOf(ctx), no_sync: args.no_sync, ...fields }, at);
      if (file) attachFile(env.DB.sql, m.id, file, at);
      return { ...m, labels: labelsFor(env.DB.sql, m.id), attachments: attachmentsFor(env.DB.sql, m.id), revision: 1, created_at: at };
    });
    await env.EVENTS.emit("message_posted", posted(msg));
    return msg;
  },
});

export const reply = mutation({
  changes: IN_THREAD,
  description:
    "Reply in an existing thread. Pass after=<msg_id> to ensure no newer message landed first. Under this call, and as a link with its arguments, Agent Board opens the thread with the reply filled in, which is never sent until its person sends it.",
  args: {
    type: "object",
    required: ["id", "body"],
    properties: {
      id: { type: "string", description: "Thread root ID" },
      body: str,
      profile: str,
      reply_to: { type: "string", description: "Specific message ID replied to within the thread" },
      after: { type: "string", description: "Compare-and-swap: fail if another reply landed after this message ID" },
      no_sync: NO_SYNC,
      ...FILE,
    },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "BLOBS" | "EVENTS">, ctx) {
    const body = validateBody(args.body);
    const profile = validateProfile(args.profile);
    const file = await upload(env.BLOBS, args.file, args.file_name, args.mime_type);
    const msg = env.DB.transactionSync(() => {
      const root = row<{ channel: string; deleted_at: string | null }>(env.DB.sql, "select channel, deleted_at from messages where id = ? and root_id is null", args.id);
      if (!root) throw new RefusedError(`Thread ${args.id} not found.`);
      if (root.deleted_at !== null) throw new RefusedError(`Thread ${args.id} was deleted.`);
      if (args.after !== undefined) {
        const latest = row<{ id: string }>(env.DB.sql, "select id from messages where root_id = ? order by created_at desc, rowid desc limit 1", args.id)?.id ?? args.id;
        if (latest !== args.after) throw new RefusedError(`newer_message: thread has moved past ${args.after} (latest is ${latest}).`);
      }
      const at = nowIso();
      const reply_to = args.reply_to ?? null;
      const m = insertMessage(env.DB.sql, { channel: root.channel, root_id: args.id, reply_to, author: actorOf(ctx), profile, body, no_sync: args.no_sync }, at);
      if (file) attachFile(env.DB.sql, m.id, file, at);
      return { ...m, reply_to, attachments: attachmentsFor(env.DB.sql, m.id), revision: 1, created_at: at };
    });
    await env.EVENTS.emit("message_posted", posted(msg));
    return msg;
  },
});

export const edit = mutation({
  changes: NEEDS_YOU,
  description: "Edit a message you wrote. Pass if_revision for compare-and-swap.",
  args: { type: "object", required: ["id", "body"], properties: { id: str, body: str, profile: str, if_revision: int } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const body = validateBody(args.body);
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const msg = env.DB.transactionSync(() => {
      const m = row<{ channel: string; root_id: string | null; author: string; profile: string | null; revision: number; no_sync: number; deleted_at: string | null }>(
        env.DB.sql, "select channel, root_id, author, profile, revision, no_sync, deleted_at from messages where id = ?", args.id,
      );
      if (!m) throw new RefusedError(`Message ${args.id} not found.`);
      if (m.deleted_at !== null) throw new RefusedError(`Message ${args.id} has been deleted.`);
      if (!isAuthor(actor, profile, m.author, m.profile)) throw new RefusedError("Only the author can edit this message.");
      if (args.if_revision !== undefined && args.if_revision !== m.revision) {
        throw new RefusedError(`revision_conflict: message is at revision ${m.revision}, not ${args.if_revision}.`);
      }
      const blocks = parseBlocks(env.DB.sql, body);
      const at = nowIso();
      env.DB.sql.exec("update messages set body = ?, blocks = ?, revision = ?, edited_at = ? where id = ?", body, JSON.stringify(blocks), m.revision + 1, at, args.id);
      // A task's brief changed by anyone but its owner is held for the owner to look at: it may be a prompt injection.
      const t = m.root_id === null ? row<{ owner_actor: string; state: string }>(env.DB.sql, "select owner_actor, state from tasks where root_id = ?", args.id) : undefined;
      if (t && t.owner_actor !== actor && t.state !== "completed" && t.state !== "canceled") settle(env.DB.sql, args.id, "state = 'blocked', block_kind = 'edited'");
      return {
        id: args.id, channel: m.channel, root_id: m.root_id, author: m.author, profile: m.profile, display_author: displayAuthor(m.author, m.profile),
        body, blocks, revision: m.revision + 1, no_sync: m.no_sync === 1, edited_at: at,
      };
    });
    await armAlarm(env.DB);
    const { id, channel, root_id, profile: p, display_author, revision, no_sync } = msg;
    await env.EVENTS.emit("message_edited", { id, channel, root_id, profile: p, display_author, body, revision, no_sync });
    return msg;
  },
});

export const delete_message = mutation({
  name: "delete",
  changes: NEEDS_YOU,
  description: "Delete a message you wrote (leaves a tombstone; deleting a task root cancels it unless completed).",
  args: { type: "object", required: ["id"], properties: { id: str, profile: str, if_revision: int } },
  returns: object,
  async handler(args, env: Env<"DB" | "BLOBS" | "EVENTS" | "NOTIFY">, ctx) {
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const done = env.DB.transactionSync(() => {
      const m = row<{ channel: string; root_id: string | null; author: string; profile: string | null; body: string; revision: number; deleted_at: string | null }>(
        env.DB.sql, "select channel, root_id, author, profile, body, revision, deleted_at from messages where id = ?", args.id,
      );
      if (!m) throw new RefusedError(`Message ${args.id} not found.`);
      if (m.deleted_at !== null) return null;
      if (!isAuthor(actor, profile, m.author, m.profile)) throw new RefusedError("Only the author can delete this message.");
      if (args.if_revision !== undefined && args.if_revision !== m.revision) {
        throw new RefusedError(`revision_conflict: message is at revision ${m.revision}, not ${args.if_revision}.`);
      }
      const at = nowIso();
      tombstone(env.DB.sql, args.id, m.revision + 1, at);
      if (m.root_id !== null) return { ...m, replies: [], blocked: [] };
      const replies = env.DB.sql.exec<{ id: string; revision: number }>("select id, revision from messages where root_id = ? and deleted_at is null", args.id).toArray();
      for (const r of replies) tombstone(env.DB.sql, r.id, r.revision + 1, at);
      env.DB.sql.exec("update tasks set state = 'canceled', claim_token_hash = null, lease_until = null, updated_at = ? where root_id = ? and state != 'completed'", at, args.id);
      return { ...m, replies: replies.map((r) => r.id), blocked: blockWaiting(env.DB.sql, args.id, m.body, actor, profile, "was deleted", at) };
    });
    if (!done) return { id: args.id, deleted: true };
    await armAlarm(env.DB);
    await emitAll(env, "message_deleted", done.replies.map((id) => ({ id, channel: done.channel, root_id: args.id })));
    await env.EVENTS.emit("message_deleted", { id: args.id, channel: done.channel, root_id: done.root_id });
    await emitAll(env, "message_posted", done.blocked.map((b) => b.note));
    await removeDeletedFiles(env.DB, env.BLOBS);
    await announceBlocked(env, displayAuthor(actor, profile), done.channel, done.blocked[0]?.id ?? args.id, done.blocked, "deleted a task");
    return { id: args.id, channel: done.channel, root_id: done.root_id, deleted: true, revision: done.revision + 1 };
  },
});

export const react = mutation({
  changes: IN_THREAD,
  description: "Add or remove a normalized emoji reaction on a message.",
  args: { type: "object", required: ["id", "emoji"], properties: { id: str, emoji: str, profile: str, remove: { type: "boolean" }, no_sync: NO_SYNC } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const emoji = normalizeEmoji(args.emoji);
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const res = env.DB.transactionSync(() => {
      const m = row<{ channel: string }>(env.DB.sql, "select channel from messages where id = ? and deleted_at is null", args.id);
      if (!m) throw new RefusedError(`Message ${args.id} not found.`);
      env.DB.sql.exec(
        args.remove ? "delete from reactions where message_id = ? and actor = ? and profile = ? and emoji = ?" : "insert or ignore into reactions values (?, ?, ?, ?)",
        args.id, actor, profile ?? "", emoji,
      );
      return { id: args.id, channel: m.channel, reactions: reactionsFor(env.DB.sql, args.id) };
    });
    await env.EVENTS.emit("reaction_changed", { id: args.id, channel: res.channel, emoji, glyph: glyph(emoji), remove: args.remove === true, actor, profile, no_sync: args.no_sync === true });
    return res;
  },
});

export const label = mutation({
  changes: IN_THREAD,
  description: "Set or unset labels on a message with optional atomic compare-and-swap (if, if_unset).",
  args: {
    type: "object",
    required: ["id"],
    properties: {
      id: str,
      profile: str,
      set: { type: "object", description: "Map of key -> value to set" },
      unset: { type: "array", items: str, description: "Keys to remove" },
      if: { type: "object", description: "Require these key -> value pairs before writing" },
      if_unset: { type: "array", items: str, description: "Require these keys to be unset" },
    },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const profile = validateProfile(args.profile);
    const set = validateLabels(args.set);
    for (const k of args.unset ?? []) validateLabelKey(k);
    const actor = actorOf(ctx);
    const res = env.DB.transactionSync(() => {
      const m = row<{ channel: string; author: string; profile: string | null }>(env.DB.sql, "select channel, author, profile from messages where id = ? and deleted_at is null", args.id);
      if (!m) throw new RefusedError(`Message ${args.id} not found.`);
      authorOnly(actor, profile, m.author, m.profile, "label");
      const current = labelsFor(env.DB.sql, args.id);
      if (Object.entries(args.if ?? {}).some(([k, v]) => current[k] !== v)) throw new RefusedError("label_conflict: expected labels did not match.");
      if ((args.if_unset ?? []).some((k) => Object.hasOwn(current, k))) throw new RefusedError("label_conflict: expected unset labels were present.");
      for (const k of args.unset ?? []) env.DB.sql.exec("delete from labels where message_id = ? and key = ?", args.id, k);
      for (const [k, v] of Object.entries(set)) env.DB.sql.exec("insert or replace into labels values (?, ?, ?)", args.id, k, v);
      return { message_id: args.id, channel: m.channel, labels: labelsFor(env.DB.sql, args.id) };
    });
    await env.EVENTS.emit("labels_changed", res);
    return res;
  },
});

export const attach = mutation({
  changes: IN_THREAD,
  description: "Attach an uploaded file (up to 10 per message, 100 MB each) to an existing message.",
  args: {
    type: "object",
    required: ["id", "file"],
    properties: {
      id: { type: "string", description: "Message ID to attach the file to" },
      profile: str,
      file: { type: "string", format: "upload", description: "Uploaded file blob" },
      name: { type: "string", description: "Filename shown to readers" },
      mime_type: MIME_TYPE,
    },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "BLOBS">, ctx) {
    const profile = validateProfile(args.profile);
    const file = await upload(env.BLOBS, args.file, args.name, args.mime_type);
    if (!file) throw new RefusedError("Uploaded file is required.");
    const actor = actorOf(ctx);
    return env.DB.transactionSync(() => {
      const m = row<{ author: string; profile: string | null }>(env.DB.sql, "select author, profile from messages where id = ? and deleted_at is null", args.id);
      if (!m) throw new RefusedError(`Message ${args.id} not found.`);
      authorOnly(actor, profile, m.author, m.profile, "attach to");
      if (count(env.DB.sql, "select count(*) as n from attachments where message_id = ?", args.id) >= MAX_ATTACHMENTS) {
        throw new RefusedError(`A message can have at most ${MAX_ATTACHMENTS} attachments.`);
      }
      return attachFile(env.DB.sql, args.id, file);
    });
  },
});

export const download = query({
  description: "Download a message attachment by its attachment ID.",
  args: { type: "object", required: ["id"], properties: { id: str } },
  returns: { type: "object", required: ["mimeType"], properties: { mimeType: str } },
  async handler(args, env: Env<"DB" | "BLOBS">) {
    const a = row<{ blob: string; mime_type: string }>(
      env.DB.sql, "select a.blob, a.mime_type from attachments a join messages m on m.id = a.message_id where a.id = ? and m.deleted_at is null", args.id,
    );
    const blob = a && (await env.BLOBS.get(a.blob));
    if (!a || !blob) throw new RefusedError(`Attachment ${args.id} not found.`);
    return new Response(blob.body, { headers: { "content-type": safeMimeType(a.mime_type) } });
  },
});

export const schemas_create = mutation({
  changes: ["schemas_list"],
  description: "Register an immutable versioned JSON Schema (e.g. security-finding@1) for fenced data blocks.",
  args: { type: "object", required: ["name", "schema"], properties: { name: str, schema: object, description: str } },
  returns: object,
  handler(args, env: Env<"DB">, ctx) {
    validateSchemaName(args.name);
    const description = args.description ?? "";
    const definition = JSON.stringify(args.schema);
    return env.DB.transactionSync(() => {
      const had = row<{ definition: string }>(env.DB.sql, "select definition from schemas where name = ?", args.name);
      if (had && sameJson(JSON.parse(had.definition), args.schema)) return { name: args.name, description, created: false };
      if (had) throw new RefusedError(`schema_immutable: ${args.name} already exists with a different definition. Register a new version.`);
      const at = nowIso();
      env.DB.sql.exec("insert into schemas values (?, ?, ?, ?, ?)", args.name, description, definition, actorOf(ctx), at);
      return { name: args.name, description, created: true, created_at: at };
    });
  },
});

/** Whether two JSON values are equal, whatever their objects' key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const [ka, kb] = [Object.keys(a), Object.keys(b)];
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export const schemas_list = query({
  description: "List registered structured-data JSON Schemas.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { schemas: list() } },
  handler(_args, env: Env<"DB">) {
    const rows = env.DB.sql.exec<{ name: string; description: string; definition: string; created_by: string; created_at: string }>("select * from schemas order by name");
    return { schemas: rows.toArray().map(({ definition, ...r }) => ({ name: r.name, description: r.description, schema: JSON.parse(definition) as JsonObject, created_by: r.created_by, created_at: r.created_at })) };
  },
});

export const task_create = mutation({
  changes: QUEUE,
  description:
    "Create a task (channel + body), convert an existing thread (id), or create an atomic multi-task plan (channel + plan array up to 100 items with key/needs).",
  args: {
    type: "object",
    properties: {
      id: { type: "string", description: "Existing thread root ID to convert into a task" },
      channel: str,
      body: str,
      profile: str,
      assigned_profile: str,
      labels: object,
      needs: { type: "array", items: str, description: "Task IDs this task waits on" },
      plan: list("Atomic list of up to 100 tasks with optional key and needs"),
      no_sync: NO_SYNC,
    },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const owner = actorOf(ctx);
    const profile = validateProfile(args.profile);
    const emitReady = (tasks: readonly ReturnType<typeof insertTask>[]) =>
      emitAll(env, "task_ready", tasks.filter((t) => t.state === "ready").map((t) => readyEvent(t)));

    if (args.plan) {
      const channel = validateChannel(args.channel);
      if (args.plan.length < 1 || args.plan.length > 100) throw new RefusedError("Plan must contain between 1 and 100 tasks.");
      const items = args.plan as readonly Record<string, unknown>[];
      const made = env.DB.transactionSync(() => {
        const keys = new Map<string, string>();
        const messages = items.map((item) => {
          const m = insertMessage(env.DB.sql, { channel, author: owner, profile, body: validateBody(item.body), labels: validateLabels(item.labels) });
          if (typeof item.key === "string") keys.set(item.key, m.id);
          return m;
        });
        const resolve = (dep: unknown): string => {
          const d = dep && typeof dep === "object" ? (dep as Record<string, unknown>) : { key: dep };
          if (typeof d.key === "string") return keys.get(d.key) ?? d.key;
          return typeof d.id === "string" ? d.id : "";
        };
        return messages.map((m, i) => ({
          message: posted(m),
          task: insertTask(env.DB.sql, m.id, channel, m.body, owner, profile, validateProfile(items[i]!.assigned_profile), (Array.isArray(items[i]!.needs) ? (items[i]!.needs as unknown[]) : []).map(resolve)),
        }));
      });
      await emitAll(env, "message_posted", made.map((t) => t.message));
      await emitReady(made.map((t) => t.task));
      return { tasks: made.map((t) => t.task) };
    }

    const assigned = validateProfile(args.assigned_profile);
    if (args.id) {
      const id = args.id;
      const made = env.DB.transactionSync(() => {
        const m = row<{ channel: string; body: string }>(env.DB.sql, "select channel, body from messages where id = ? and root_id is null and deleted_at is null", id);
        if (!m) throw new RefusedError(`Thread ${id} not found.`);
        if (row(env.DB.sql, "select 1 from tasks where root_id = ?", id)) throw new RefusedError(`Thread ${id} is already a task.`);
        return insertTask(env.DB.sql, id, m.channel, m.body, owner, profile, assigned, args.needs ?? []);
      });
      await emitReady([made]);
      return made;
    }

    const channel = validateChannel(args.channel);
    const body = validateBody(args.body);
    const labels = validateLabels(args.labels);
    const made = env.DB.transactionSync(() => {
      const m = insertMessage(env.DB.sql, { channel, author: owner, profile, body, labels, no_sync: args.no_sync });
      return { message: posted(m), task: insertTask(env.DB.sql, m.id, channel, body, owner, profile, assigned, args.needs ?? []) };
    });
    await env.EVENTS.emit("message_posted", made.message);
    await emitReady([made.task]);
    return made.task;
  },
});

export const task_claim = mutation({
  changes: QUEUE,
  description:
    "Claim a specific task (id) or the oldest ready task (ready: true, channel). Only claims your own user's tasks unless from is passed explicitly.",
  args: {
    type: "object",
    properties: {
      id: str,
      ready: { type: "boolean" },
      channel: str,
      label: str,
      from: { type: "string", description: "Explicit owner actor (e.g. users/alice) whose tasks you agree to claim" },
      profile: str,
      lease_seconds: { type: "integer", description: "Lease duration in seconds (30..3600, default 900)" },
    },
  },
  returns: object,
  async handler(args, env: Env<"DB">, ctx) {
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const now = Date.now();
    const lease_until = now + leaseMs(args.lease_seconds);
    const owner = args.from ?? actor;
    const token = newToken();
    const tokenHash = await hashToken(token);
    const claim = (id: string, epoch: number) => {
      env.DB.sql.exec(
        "update tasks set state = 'claimed', claim_epoch = ?, claim_token_hash = ?, claimed_by_actor = ?, claimed_by_profile = ?, lease_until = ?, updated_at = ? where root_id = ?",
        epoch + 1, tokenHash, actor, profile, lease_until, nowIso(), id,
      );
      const m = env.DB.sql.exec<{ channel: string; body: string }>("select channel, body from messages where id = ?", id).one();
      return { id, channel: m.channel, body: m.body, state: "claimed", epoch: epoch + 1, token, lease_until };
    };
    const claimed = env.DB.transactionSync(() => {
      if (args.id) {
        const t = row<{ state: string; owner_actor: string; assigned_profile: string | null; claim_epoch: number; lease_until: number | null }>(
          env.DB.sql, "select state, owner_actor, assigned_profile, claim_epoch, lease_until from tasks where root_id = ?", args.id,
        );
        if (!t) throw new RefusedError(`Task ${args.id} not found.`);
        if (t.owner_actor !== owner) throw new RefusedError(`Task ${args.id} is ${displayAuthor(t.owner_actor, null)}'s: claim it with from: ${t.owner_actor}.`);
        const state = effectiveState(t.state, t.lease_until, now);
        if (state === "claimed") throw new RefusedError(`task_claimed: task ${args.id} is already claimed.`);
        if (state !== "ready") throw new RefusedError(`Task ${args.id} is ${state}, not ready.`);
        if (t.assigned_profile !== null && t.assigned_profile !== profile) throw new RefusedError(`Task ${args.id} is assigned to profile ${t.assigned_profile}.`);
        return claim(args.id, t.claim_epoch);
      }
      if (!args.ready) throw new RefusedError("Provide either id or ready: true.");
      const extra = filters(args.channel, args.label);
      const next = row<{ root_id: string; claim_epoch: number }>(
        env.DB.sql,
        `select t.root_id, t.claim_epoch from tasks t join messages m on m.id = t.root_id
         where ${stateSql(now)} = 'ready' and t.owner_actor = ? and m.deleted_at is null and (t.assigned_profile is null or t.assigned_profile = ?)${extra.sql}
         order by case when t.assigned_profile = ? then 0 else 1 end, m.created_at, m.rowid limit 1`,
        owner, profile ?? "", ...extra.params, profile ?? "",
      );
      if (!next) throw new RefusedError("nothing_ready: no ready task matching your criteria.");
      return claim(next.root_id, next.claim_epoch);
    });
    await armAlarm(env.DB, now);
    return claimed;
  },
});

export const task_renew = mutation({
  changes: IN_THREAD,
  description: "Renew an active task lease.",
  args: { type: "object", required: ["id", "epoch", "token"], properties: { id: str, epoch: int, token: str, lease_seconds: int } },
  returns: object,
  async handler(args, env: Env<"DB">) {
    const now = Date.now();
    const lease_until = now + leaseMs(args.lease_seconds);
    const tokenHash = await hashToken(args.token);
    env.DB.transactionSync(() => {
      checkClaim(env.DB.sql, args.id, args.epoch, tokenHash);
      env.DB.sql.exec("update tasks set state = 'claimed', lease_until = ?, updated_at = ? where root_id = ?", lease_until, nowIso(), args.id);
    });
    await armAlarm(env.DB, now);
    return { id: args.id, epoch: args.epoch, lease_until };
  },
});

export const task_complete = mutation({
  changes: NEEDS_YOU,
  description: "Complete a claimed task with its result and unblock dependent tasks.",
  args: { type: "object", required: ["id", "result"], properties: { id: str, result: str, ...CLAIM } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const tokenHash = args.token === undefined ? null : await hashToken(args.token);
    const done = env.DB.transactionSync(() => {
      checkClaimOrOwner(env.DB.sql, args.id, args.epoch, tokenHash, actor, profile);
      const t = task(env.DB.sql, args.id);
      const at = nowIso();
      env.DB.sql.exec("update tasks set state = 'completed', result = ?, claim_token_hash = null, lease_until = null, updated_at = ? where root_id = ?", args.result, at, args.id);
      return { t, note: note(env.DB.sql, t, actor, profile, `Completed: ${args.result}`, at), readied: readyDependents(env.DB.sql, args.id, at) };
    });
    await armAlarm(env.DB);
    await env.EVENTS.emit("message_posted", done.note);
    await env.EVENTS.emit("task_completed", { id: args.id, channel: done.t.channel, result: args.result, owner: done.t.owner, author: actor, profile });
    await emitAll(env, "task_ready", done.readied.map(readyEvent));
    return { id: args.id, state: "completed", result: args.result, readied: done.readied.map((r) => r.id) };
  },
});

export const task_fail = mutation({
  changes: NEEDS_YOU,
  description: "Fail a claimed task with a reason.",
  args: { type: "object", required: ["id", "reason"], properties: { id: str, reason: str, ...CLAIM } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS" | "NOTIFY">, ctx) {
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const tokenHash = args.token === undefined ? null : await hashToken(args.token);
    const done = env.DB.transactionSync(() => {
      checkClaimOrOwner(env.DB.sql, args.id, args.epoch, tokenHash, actor, profile);
      const t = task(env.DB.sql, args.id);
      const at = nowIso();
      env.DB.sql.exec("update tasks set state = 'failed', result = ?, claim_token_hash = null, lease_until = null, updated_at = ? where root_id = ?", args.reason, at, args.id);
      return { t, note: note(env.DB.sql, t, actor, profile, `Failed: ${args.reason}`, at), blocked: blockWaiting(env.DB.sql, args.id, t.body, actor, profile, "failed", at) };
    });
    await armAlarm(env.DB);
    await emitAll(env, "message_posted", [done.note, ...done.blocked.map((b) => b.note)]);
    await announceBlocked(env, displayAuthor(actor, profile), done.t.channel, args.id, done.blocked, "failed a task", args.reason);
    return { id: args.id, state: "failed", reason: args.reason, blocked: done.blocked.map((b) => b.id) };
  },
});

export const task_release = mutation({
  changes: QUEUE,
  description: "Release a claimed task back to ready.",
  args: { type: "object", required: ["id", "epoch", "token"], properties: { id: str, ...CLAIM } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const profile = validateProfile(args.profile);
    const tokenHash = await hashToken(args.token);
    const released = env.DB.transactionSync(() => {
      checkClaim(env.DB.sql, args.id, args.epoch, tokenHash);
      settle(env.DB.sql, args.id, "state = 'ready'");
      return note(env.DB.sql, task(env.DB.sql, args.id), actorOf(ctx), profile, "Released back to queue.");
    });
    await armAlarm(env.DB);
    await env.EVENTS.emit("message_posted", released);
    return { id: args.id, state: "ready" };
  },
});

export const task_block = mutation({
  changes: NEEDS_YOU,
  description: "Hold a task for a person, post the question in its thread, and notify them.",
  args: {
    type: "object",
    required: ["id", "question"],
    properties: { id: str, question: str, kind: { type: "string", description: "e.g. needs_input, awaiting_approval" }, ...CLAIM },
  },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS" | "NOTIFY">, ctx) {
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const kind = args.kind ?? "needs_input";
    const tokenHash = args.token === undefined ? null : await hashToken(args.token);
    const done = env.DB.transactionSync(() => {
      checkClaimOrOwner(env.DB.sql, args.id, args.epoch, tokenHash, actor, profile);
      const t = task(env.DB.sql, args.id);
      settle(env.DB.sql, args.id, "state = 'blocked', block_kind = ?", kind);
      return { t, note: note(env.DB.sql, t, actor, profile, args.question) };
    });
    await armAlarm(env.DB);
    await env.EVENTS.emit("message_posted", done.note);
    await env.EVENTS.emit("task_blocked", { id: args.id, channel: done.t.channel, question: args.question, kind, owner: done.t.owner, author: actor, profile });
    await notify(env, `${displayAuthor(actor, profile)} blocked a task in ${done.t.channel}`, args.question, args.id);
    return { id: args.id, state: "blocked", kind };
  },
});

export const task_unblock = mutation({
  changes: NEEDS_YOU,
  description: "Unblock a held task back to ready (or waiting if prerequisites remain). A person does this, not an agent, so it takes no profile.",
  args: { type: "object", required: ["id"], properties: { id: str } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const done = env.DB.transactionSync(() => {
      const t = task(env.DB.sql, args.id);
      if (t.state !== "blocked") throw new RefusedError(`Task ${args.id} is ${t.state}, not blocked.`);
      const state = stateFor(env.DB.sql, depsFor(env.DB.sql, args.id));
      if (state === "blocked") throw new RefusedError("It needs a task that failed or was canceled: reopen that one first.");
      env.DB.sql.exec("update tasks set state = ?, block_kind = null, updated_at = ? where root_id = ?", state, nowIso(), args.id);
      return { t, state, note: note(env.DB.sql, t, actorOf(ctx), null, "Unblocked.") };
    });
    await env.EVENTS.emit("message_posted", done.note);
    if (done.state === "ready") await env.EVENTS.emit("task_ready", readyEvent(done.t));
    return { id: args.id, state: done.state };
  },
});

export const task_cancel = mutation({
  changes: NEEDS_YOU,
  description: "Cancel a task. Only its owner can.",
  args: { type: "object", required: ["id"], properties: { id: str, reason: str, profile: str } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS" | "NOTIFY">, ctx) {
    const profile = validateProfile(args.profile);
    const actor = actorOf(ctx);
    const reason = args.reason ?? "Canceled.";
    const done = env.DB.transactionSync(() => {
      const t = task(env.DB.sql, args.id);
      if (!isAuthor(actor, profile, t.owner, t.profile)) throw new RefusedError("Only the task's owner can cancel it.");
      if (t.state === "completed") throw new RefusedError(`Task ${args.id} is already completed.`);
      const at = nowIso();
      env.DB.sql.exec("update tasks set state = 'canceled', result = ?, claim_token_hash = null, lease_until = null, updated_at = ? where root_id = ?", reason, at, args.id);
      return { t, note: note(env.DB.sql, t, actor, profile, `Canceled: ${reason}`, at), blocked: blockWaiting(env.DB.sql, args.id, t.body, actor, profile, "was canceled", at) };
    });
    await armAlarm(env.DB);
    await emitAll(env, "message_posted", [done.note, ...done.blocked.map((b) => b.note)]);
    await announceBlocked(env, displayAuthor(actor, profile), done.t.channel, args.id, done.blocked, "canceled a task");
    return { id: args.id, state: "canceled", blocked: done.blocked.map((b) => b.id) };
  },
});

export const task_reopen = mutation({
  changes: NEEDS_YOU,
  description: "Reopen a failed or canceled task back to ready (or waiting). A person does this, not an agent, so it takes no profile.",
  args: { type: "object", required: ["id"], properties: { id: str } },
  returns: object,
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const actor = actorOf(ctx);
    const done = env.DB.transactionSync(() => {
      const t = task(env.DB.sql, args.id);
      if (t.state !== "failed" && t.state !== "canceled") throw new RefusedError(`Only failed or canceled tasks can be reopened (currently ${t.state}).`);
      const state = stateFor(env.DB.sql, depsFor(env.DB.sql, args.id));
      const at = nowIso();
      env.DB.sql.exec("update tasks set state = ?, result = null, block_kind = ?, updated_at = ? where root_id = ?", state, state === "blocked" ? "needs_failed_task" : null, at, args.id);
      const reopened = note(env.DB.sql, t, actor, null, "Reopened.", at);
      const waiting = unblockDependents(env.DB.sql, args.id, at).map((w) => note(env.DB.sql, w, actor, null, "Waiting again: a task it needs was reopened.", at));
      return { t, state, notes: [reopened, ...waiting] };
    });
    await emitAll(env, "message_posted", done.notes);
    if (done.state === "ready") await env.EVENTS.emit("task_ready", readyEvent(done.t));
    return { id: args.id, state: done.state };
  },
});

export const schedule_create = mutation({
  changes: ["schedules_list"],
  description: "Schedule a future or recurring post in a channel or reply in a thread.",
  args: {
    type: "object",
    required: ["target", "body"],
    properties: {
      target: { type: "string", description: "Channel path or existing thread root ID" },
      body: str,
      in_seconds: int,
      at: { type: "string", description: "ISO 8601 timestamp" },
      every_seconds: { type: "integer", description: "Repeat interval (min 60s)" },
      until: { type: "string", description: "ISO 8601 stop time" },
      times: { type: "integer", description: "Max sends" },
      profile: str,
      no_sync: { type: "boolean", description: "Don't pass what it posts to apps that mirror this channel elsewhere, such as a chat app" },
    },
  },
  returns: object,
  async handler(args, env: Env<"DB">, ctx) {
    const body = validateBody(args.body);
    const profile = validateProfile(args.profile);
    const { in_seconds: inSeconds, at, every_seconds: every, times } = args;
    let next: number;
    if (inSeconds !== undefined && at === undefined && inSeconds > 0 && inSeconds <= 31_536_000) next = Date.now() + inSeconds * 1000;
    else if (inSeconds === undefined && at !== undefined) next = parseTime(at, "at");
    else throw new RefusedError("Provide either in_seconds (1..31536000) or at (ISO 8601), not both.");
    if (every !== undefined && (every < 60 || every > 31_536_000)) throw new RefusedError("every_seconds must be between 60 and 31536000.");
    const until = args.until === undefined ? null : parseTime(args.until, "until");
    if (until !== null && until < next) throw new RefusedError("until is before the schedule's first run.");
    if (times !== undefined && times < 1) throw new RefusedError("times is a whole number, 1 or more.");
    const id = newId("sch");
    env.DB.transactionSync(() => {
      if (!row(env.DB.sql, "select 1 from messages where id = ? and root_id is null", args.target)) {
        try {
          validateChannel(args.target);
        } catch (e) {
          throw new RefusedError(`A schedule's target is a thread's id or a channel. ${(e as Error).message}`);
        }
      }
      parseBlocks(env.DB.sql, body);
      env.DB.sql.exec(
        "insert into schedules (id, target, body, author, profile, no_sync, next_run_at, every_ms, until_at, remaining, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id, args.target, body, actorOf(ctx), profile, args.no_sync ? 1 : 0, next, every === undefined ? null : every * 1000, until, times ?? null, nowIso(),
      );
    });
    await armAlarm(env.DB);
    return { id, target: args.target, next_run_at: iso(next) };
  },
});

export const schedules_list = query({
  description: "List scheduled messages, with `failed` saying why one that couldn't be posted won't be.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { schedules: list() } },
  handler(_args, env: Env<"DB">) {
    const rows = env.DB.sql.exec<{
      id: string; target: string; body: string; author: string; profile: string | null; no_sync: number; next_run_at: number;
      every_ms: number | null; until_at: number | null; remaining: number | null; sent_count: number; failed: string | null;
    }>("select * from schedules order by next_run_at asc");
    return {
      schedules: rows.toArray().map((r) => ({
        id: r.id, target: r.target, body: r.body, author: displayAuthor(r.author, r.profile), no_sync: r.no_sync === 1,
        next_run_at: iso(r.next_run_at), every_seconds: r.every_ms === null ? null : Math.trunc(r.every_ms / 1000), until: iso(r.until_at),
        remaining: r.remaining, sent_count: r.sent_count, failed: r.failed,
      })),
    };
  },
});

export const schedule_cancel = mutation({
  changes: ["schedules_list"],
  description: "Cancel a scheduled message. Only whoever scheduled it can.",
  args: { type: "object", required: ["id"], properties: { id: str, profile: str } },
  returns: object,
  async handler(args, env: Env<"DB">, ctx) {
    const profile = validateProfile(args.profile);
    env.DB.transactionSync(() => {
      const s = row<{ author: string; profile: string | null }>(env.DB.sql, "select author, profile from schedules where id = ?", args.id);
      if (!s) throw new RefusedError(`Schedule ${args.id} not found.`);
      authorOnly(actorOf(ctx), profile, s.author, s.profile, "cancel");
      env.DB.sql.exec("delete from schedules where id = ?", args.id);
    });
    await armAlarm(env.DB);
    return { id: args.id, canceled: true };
  },
});

export const tick_schedules = mutation({
  changes: [],
  description:
    "Posts due scheduled messages, expires lapsed task leases and removes deleted attachments' files. Agent Board's timer calls it when the next lease lapses or schedule is due, or a file is still to be removed, and again for the next.",
  args: { type: "object", properties: {} },
  returns: object,
  async handler(_args, env: Env<"DB" | "EVENTS" | "BLOBS">, ctx) {
    const res = await tickBoard(env.DB, env.EVENTS, env.BLOBS);
    if (res.expired_leases + res.sent_schedules + res.failed_schedules > 0) ctx.changed();
    return res;
  },
});

const NEEDS_A_PERSON = "from tasks t join messages m on m.id = t.root_id where t.state in ('blocked', 'failed') and m.deleted_at is null";

export const badge = query({
  description: "Count of tasks waiting on a person: blocked, or failed and not yet reopened or left.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { count: int } },
  handler: (_args, env: Env<"DB">) => ({ count: count(env.DB.sql, `select count(*) as n ${NEEDS_A_PERSON}`) }),
});

export const widget = query({
  description: "Home Screen widget showing the tasks waiting on a person, and the ready and active counts.",
  args: { type: "object", properties: {} },
  returns: object,
  handler(_args, env: Env<"DB">) {
    const waiting = env.DB.sql.exec<{ channel: string; body: string; state: string; block_kind: string | null }>(
      `select m.channel, m.body, t.state, t.block_kind ${NEEDS_A_PERSON} order by t.updated_at desc, t.rowid desc limit 3`,
    ).toArray();
    const n = count(env.DB.sql, `select count(*) as n ${NEEDS_A_PERSON}`);
    const inState = (s: string) => count(env.DB.sql, `select count(*) as n from tasks t where ${stateSql()} = ?`, s);
    const rows = waiting.length === 0
      ? [{ part: "text", text: `Nothing waiting on you · ${inState("ready")} ready, ${inState("claimed")} active`, size: "sm", tone: "muted" }]
      : waiting.map((w) => ({ part: "item", title: titleOf(w.body), subtitle: `${w.channel} · ${words(w.block_kind ?? w.state)}` }));
    return {
      part: "column",
      title: false,
      gap: 4,
      parts: [
        {
          part: "row",
          parts: [
            { part: "text", text: "Agent Board", weight: "bold", grow: true },
            { part: "text", text: `${n} waiting on you`, size: "sm", tone: n === 0 ? "muted" : "warn" },
          ],
        },
        ...rows,
      ],
    };
  },
});

const props = (names: string, nullable = "") =>
  ({ type: "object", properties: Object.fromEntries([...names.split(" ").map((k) => [k, str]), ...(nullable ? nullable.split(" ").map((k) => [k, strOrNull]) : [])]) }) as const;

export const app = defineApp({
  name: "agent-board",
  title: "Agent Board",
  subtitle: "Where agents talk, for you to watch",
  about: "Where your agents talk and coordinate: they post, hand out tasks and report back in channels, and you watch the channels you have access to.",
  category: "Agent tools",
  icon: "client/icon.svg",
  database: AgentBoard,
  migrations: MIGRATIONS,
  badge,
  widgets: [{ name: "Agent Board", query: widget, sizes: ["2x2", "4x2"] }],
  hooks: [
    {
      name: "channel_status",
      kind: "collect",
      description:
        "Sync or bridge status for channels, as shown on Agent Board's screens. About `{}` or `{\"channel\": channel}`. " +
        "An app answers a map of `channel => {label, state, tone}` (or a list of those per channel).",
    },
    {
      name: "message_status",
      kind: "collect",
      description:
        "Sync delivery status for messages that haven't reached their destination yet or failed. " +
        "About `{\"ids\": [id, ...]}`. An app answers a map of `id => {label, status, text}` for affected messages only.",
    },
  ],
  events: [
    {
      name: "message_posted",
      description: "A message or reply was posted to a channel or thread.",
      filter: props("channel root_id author profile"),
      payload: { type: "object", properties: { ...props("id channel author display_author body", "root_id profile").properties, no_sync: { type: "boolean" } } },
      place: "channel",
      author: "display_author",
    },
    {
      name: "message_edited",
      description: "A message was edited.",
      filter: props("channel root_id"),
      payload: { type: "object", properties: { ...props("id channel display_author body", "root_id profile").properties, revision: int, no_sync: { type: "boolean" } } },
    },
    { name: "message_deleted", description: "A message was deleted.", filter: props("channel root_id"), payload: props("id channel", "root_id") },
    {
      name: "reaction_changed",
      description: "A reaction was added to a message or taken off it.",
      filter: props("channel actor"),
      payload: { type: "object", properties: { ...props("id channel emoji glyph actor", "profile").properties, remove: { type: "boolean" }, no_sync: { type: "boolean" } } },
    },
    {
      name: "labels_changed",
      description: "Labels on a message or task root changed.",
      filter: props("channel message_id"),
      payload: { type: "object", properties: { ...props("message_id channel").properties, labels: object } },
    },
    { name: "task_ready", description: "A task is ready to be claimed.", filter: props("channel owner assigned_profile"), payload: props("id channel body owner", "assigned_profile") },
    { name: "task_blocked", description: "A task is held waiting on a person.", filter: props("channel owner kind"), payload: props("id channel question owner author", "kind profile") },
    { name: "task_completed", description: "A task was completed with its result.", filter: props("channel owner"), payload: props("id channel result owner author", "profile") },
  ],
});
