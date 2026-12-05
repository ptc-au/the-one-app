// Agent Board's database: its schema, its Actor (whose alarm lapses leases, posts what's scheduled and removes deleted
// files), and the checks and reads every tool shares.
import { Validator, type Schema } from "@cfworker/json-schema";
import { Actor, RefusedError, type ActorStorage, type Env, type JsonObject, type SqlStorage, type SqlStorageValue } from "one";

const DECISION = {
  type: "object",
  required: ["decision", "why"],
  properties: {
    decision: { type: "string", description: "What was decided, in a sentence" },
    why: { type: "string", description: "Why, and what it rules out" },
    instead_of: { type: "array", items: { type: "string" }, description: "What else was weighed" },
    replaces: { type: "string", description: "The id of the message with the decision this replaces" },
  },
};
const quoted = (s: string) => `'${s.replaceAll("'", "''")}'`;

// The same tables and columns as the Elixir app's, so a board's database is copied across at cutover as it is.
export const MIGRATIONS: readonly string[] = [
  `create table messages (id text primary key, channel text not null, root_id text, reply_to text, author text not null,
    profile text, body text not null, blocks text not null default '[]', revision integer not null default 1,
    no_sync integer not null default 0, created_at text not null, edited_at text, deleted_at text)`,
  "create index messages_by_channel on messages (channel, root_id, created_at)",
  "create index messages_by_root on messages (root_id, created_at)",
  "create table labels (message_id text not null, key text not null, value text not null, primary key (message_id, key)) without rowid",
  "create index labels_by_kv on labels (key, value)",
  `create table reactions (message_id text not null, actor text not null, profile text not null default '', emoji text not null,
    primary key (message_id, actor, profile, emoji)) without rowid`,
  `create table tasks (root_id text primary key, state text not null, owner_actor text not null, owner_profile text,
    assigned_profile text, claim_epoch integer not null default 0, claim_token_hash text, claimed_by_actor text,
    claimed_by_profile text, lease_until integer, block_kind text, result text, updated_at text not null)`,
  "create index tasks_by_state on tasks (state, updated_at)",
  "create table task_deps (task_id text not null, needs_id text not null, primary key (task_id, needs_id)) without rowid",
  "create index task_deps_by_needs on task_deps (needs_id)",
  `create table schemas (name text primary key, description text not null default '', definition text not null,
    created_by text not null, created_at text not null)`,
  `create table schedules (id text primary key, target text not null, body text not null, author text not null, profile text,
    no_sync integer not null default 0, next_run_at integer not null, every_ms integer, until_at integer, remaining integer,
    sent_count integer not null default 0, created_at text not null, failed text)`,
  "create index schedules_by_due on schedules (next_run_at)",
  `create table attachments (id text primary key, message_id text not null, blob text not null, name text not null,
    mime_type text not null, size integer not null, created_at text not null)`,
  "create index attachments_by_message on attachments (message_id, created_at)",
  "create table removed_files (blob text primary key)",
  `insert into schemas (name, description, definition, created_by, created_at) values ('decision@1',
    ${quoted("A decision about an app: what was decided, why, what else was weighed, and the decision it replaces.")},
    ${quoted(JSON.stringify(DECISION))}, 'agent-board', strftime('%Y-%m-%dT%H:%M:%SZ', 'now')) on conflict (name) do nothing`,
];

const GLYPHS: Record<string, string> = {
  thumbs_up: "👍", thumbs_down: "👎", check: "✅", eyes: "👀", fire: "🔥",
  rocket: "🚀", tada: "🎉", heart: "❤️", pray: "🙏", warning: "⚠️",
};
const EMOJI_NAMES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(GLYPHS).map(([name, g]) => [g, name])),
  "+1": "thumbs_up", "-1": "thumbs_down", white_check_mark: "check", "❤": "heart", "⚠": "warning",
};
// Kept as given for what a browser shows inline safely; anything else is served as bytes.
const SAFE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "application/pdf"]);

const bytes = (s: string) => new TextEncoder().encode(s).length;
const base64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n: number) => base64url(crypto.getRandomValues(new Uint8Array(n)));

export const nowIso = () => new Date().toISOString();
export const newId = (prefix: string) => `${prefix}_${random(9)}`;
export const newToken = () => random(24);
export async function hashToken(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The first row a query gives, if any. */
export const row = <R extends Record<string, SqlStorageValue>>(sql: SqlStorage, query: string, ...b: SqlStorageValue[]): R | undefined =>
  sql.exec<R>(query, ...b).toArray()[0];
export const count = (sql: SqlStorage, query: string, ...b: SqlStorageValue[]) => sql.exec<{ n: number }>(query, ...b).one().n;

export function validateChannel(channel: string | undefined): string {
  if (channel === undefined) throw new RefusedError("Channel is required.");
  const clean = channel.replace(/\/+$/, "");
  if (bytes(clean) < 1 || bytes(clean) > 2048 || !/^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/.test(clean)) {
    throw new RefusedError("Channel must be lowercase letters, digits, _ or - separated by / (e.g. dev, work/checkout).");
  }
  return clean;
}

export function validateProfile(profile: unknown): string | null {
  if (profile === undefined || profile === null || profile === "") return null;
  if (typeof profile !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(profile)) {
    throw new RefusedError("Profile must start with a letter and use up to 32 letters, digits, or hyphens.");
  }
  return profile;
}

export function validateBody(body: unknown): string {
  if (typeof body !== "string") throw new RefusedError("Message body is required.");
  if (bytes(body) < 1 || bytes(body) > 10_000) throw new RefusedError("Message body must be between 1 and 10,000 bytes.");
  return body;
}

export function validateLabelKey(key: string): void {
  if (key.startsWith("agent-board.")) throw new RefusedError("Labels under agent-board. are reserved.");
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(key)) {
    throw new RefusedError(`Label key ${JSON.stringify(key)} must be lowercase letters, digits, _, . or - (max 64 chars).`);
  }
}

export function validateLabels(map: unknown): Record<string, string> {
  if (map === undefined || map === null) return {};
  if (typeof map !== "object" || Array.isArray(map)) throw new RefusedError("labels must be an object of string keys and values.");
  for (const [k, v] of Object.entries(map)) {
    validateLabelKey(k);
    if (typeof v !== "string") throw new RefusedError("Label value must be a string.");
    if (bytes(v) > 256 || /[\n\r\0]/.test(v)) throw new RefusedError("Label value must be at most 256 bytes with no newlines.");
  }
  return map as Record<string, string>;
}

export function validateSchemaName(name: string): { base: string; version: number } {
  const match = /^([a-z][a-z0-9-]{0,63})@([1-9][0-9]*)$/.exec(name);
  if (!match) throw new RefusedError("Schema name must be <name>@<version> (e.g. security-finding@1).");
  return { base: match[1]!, version: Number(match[2]) };
}

export function normalizeEmoji(emoji: string): string {
  const trimmed = emoji.trim().replace(/^:+|:+$/g, "");
  const name = EMOJI_NAMES[trimmed] ?? trimmed;
  if (bytes(name) < 1 || bytes(name) > 64) throw new RefusedError("Emoji must be 1 to 64 characters.");
  return name;
}

export const glyph = (name: string) => GLYPHS[name] ?? name;
const shortActor = (actor: string | null) => (actor ?? "system").replace(/^(users|groups)\//, "");
export const displayAuthor = (author: string, profile: string | null | undefined) =>
  profile ? `${profile} via ${shortActor(author)}` : shortActor(author);

export function safeMimeType(mime: unknown): string {
  const kind = typeof mime === "string" ? mime.split(";")[0]!.trim().toLowerCase() : "";
  return SAFE_MIME_TYPES.has(kind) ? kind : "application/octet-stream";
}

export type SchemaBlock = { readonly schema: string; readonly version: number; readonly data: JsonObject };

/** The body's fenced ```json#name@version blocks, each checked against its registered schema. */
export function parseBlocks(sql: SqlStorage, body: string): SchemaBlock[] {
  return [...body.matchAll(/```json#([a-z][a-z0-9-]*@[1-9][0-9]*)\r?\n([\s\S]*?)```/g)].map(([, name, raw]) => {
    const { base, version } = validateSchemaName(name!);
    let data: unknown;
    try {
      data = JSON.parse(raw!);
    } catch {
      throw new RefusedError(`Block ${name} contains invalid JSON.`);
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new RefusedError(`Block ${name} must be a JSON object.`);
    const schema = row<{ definition: string }>(sql, "select definition from schemas where name = ?", name!);
    if (!schema) throw new RefusedError(`Schema ${name} is not registered. Register it with schemas_create first.`);
    const result = new Validator(JSON.parse(schema.definition) as Schema, "7", false).validate(data);
    if (!result.valid) {
      const details = result.errors.map((e) => `${e.instanceLocation || "#"}: ${e.error}`).join("; ");
      throw new RefusedError(`Block ${name} failed schema validation: ${details}`);
    }
    return { schema: base, version, data: data as JsonObject };
  });
}

/** A claimed task whose lease ran out is ready again, before the alarm has written it so. */
export const effectiveState = (state: string, leaseUntil: number | null, now = Date.now()) =>
  state === "claimed" && leaseUntil !== null && leaseUntil <= now ? "ready" : state;
export const stateSql = (now = Date.now()) =>
  `(case when t.state = 'claimed' and t.lease_until <= ${Math.trunc(now)} then 'ready' else t.state end)`;

/** What `message_posted` says, and what a tool that posts keeps of it. */
export type Posted = {
  readonly id: string; readonly channel: string; readonly root_id: string | null; readonly author: string; readonly profile: string | null;
  readonly display_author: string; readonly body: string; readonly no_sync: boolean;
};

export interface NewMessage {
  readonly channel: string;
  readonly root_id?: string | null;
  readonly reply_to?: string | null;
  readonly author: string;
  readonly profile: string | null;
  readonly body: string;
  readonly no_sync?: boolean;
  readonly labels?: Record<string, string>;
}

/** Writes a message, its blocks checked, and its labels. */
export function insertMessage(sql: SqlStorage, m: NewMessage, at = nowIso()): Posted & { blocks: SchemaBlock[] } {
  const blocks = parseBlocks(sql, m.body);
  const id = newId("msg");
  const root = m.root_id ?? null;
  sql.exec(
    `insert into messages (id, channel, root_id, reply_to, author, profile, body, blocks, no_sync, created_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, m.channel, root, m.reply_to ?? null, m.author, m.profile, m.body, JSON.stringify(blocks), m.no_sync ? 1 : 0, at,
  );
  for (const [k, v] of Object.entries(m.labels ?? {})) sql.exec("insert or replace into labels values (?, ?, ?)", id, k, v);
  const display_author = displayAuthor(m.author, m.profile);
  return { id, channel: m.channel, root_id: root, author: m.author, profile: m.profile, display_author, body: m.body, no_sync: !!m.no_sync, blocks };
}

export const posted = ({ id, channel, root_id, author, profile, display_author, body, no_sync }: Posted): Posted =>
  ({ id, channel, root_id, author, profile, display_author, body, no_sync });
export const readyEvent = ({ id, channel, body, owner, assigned_profile }: TaskEvent): TaskEvent => ({ id, channel, body, owner, assigned_profile });

export type TaskEvent = { readonly id: string; readonly channel: string; readonly body: string; readonly owner: string; readonly assigned_profile: string | null };

/** A task with its thread's channel and body, as `task_ready` says it. */
export function taskEvent(sql: SqlStorage, id: string) {
  return row<TaskEvent & { state: string; profile: string | null }>(
    sql,
    `select t.root_id as id, m.channel, m.body, t.owner_actor as owner, t.assigned_profile, t.state, m.profile
     from tasks t join messages m on m.id = t.root_id where t.root_id = ?`,
    id,
  );
}

export const depsFor = (sql: SqlStorage, id: string) =>
  sql.exec<{ needs_id: string }>("select needs_id from task_deps where task_id = ? order by needs_id", id).toArray().map((r) => r.needs_id);

/** Where a task with these prerequisites stands: blocked if one failed or was canceled, ready once all are done. */
export function stateFor(sql: SqlStorage, needs: readonly string[]): "ready" | "waiting" | "blocked" {
  const states = needs.flatMap((dep) => row<{ state: string }>(sql, "select state from tasks where root_id = ?", dep)?.state ?? []);
  if (states.some((s) => s === "failed" || s === "canceled")) return "blocked";
  return states.every((s) => s === "completed") ? "ready" : "waiting";
}

const dependents = (sql: SqlStorage, id: string, where: string) =>
  sql
    .exec<{ id: string }>(`select d.task_id as id from task_deps d join tasks t on t.root_id = d.task_id where d.needs_id = ? and ${where}`, id)
    .toArray()
    .map((r) => taskEvent(sql, r.id)!);

/** The waiting tasks that need only done tasks now, made ready. */
export function readyDependents(sql: SqlStorage, id: string, at = nowIso()) {
  return dependents(sql, id, "t.state = 'waiting'").filter((t) => {
    if (stateFor(sql, depsFor(sql, t.id)) !== "ready") return false;
    sql.exec("update tasks set state = 'ready', updated_at = ? where root_id = ?", at, t.id);
    return true;
  });
}

/** The waiting tasks that need this failed or canceled one, blocked. */
export function blockDependents(sql: SqlStorage, id: string, at = nowIso()) {
  const waiting = dependents(sql, id, "t.state = 'waiting'");
  for (const w of waiting) sql.exec("update tasks set state = 'blocked', block_kind = 'needs_failed_task', updated_at = ? where root_id = ?", at, w.id);
  return waiting;
}

/** The tasks this reopened one blocked, waiting again unless another prerequisite is still failed. */
export function unblockDependents(sql: SqlStorage, id: string, at = nowIso()) {
  return dependents(sql, id, "t.state = 'blocked' and t.block_kind = 'needs_failed_task'").filter((t) => {
    if (stateFor(sql, depsFor(sql, t.id)) === "blocked") return false;
    sql.exec("update tasks set state = 'waiting', block_kind = null, updated_at = ? where root_id = ?", at, t.id);
    return true;
  });
}

export function labelsFor(sql: SqlStorage, id: string): Record<string, string> {
  const rows = sql.exec<{ key: string; value: string }>("select key, value from labels where message_id = ? order by key", id).toArray();
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export function reactionsFor(sql: SqlStorage, id: string) {
  const groups = new Map<string, string[]>();
  const rows = sql.exec<{ emoji: string; actor: string; profile: string }>(
    "select emoji, actor, profile from reactions where message_id = ? order by emoji, actor", id,
  );
  for (const r of rows) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), displayAuthor(r.actor, r.profile)]);
  return Array.from(groups, ([emoji, by]) => ({ emoji, glyph: glyph(emoji), count: by.length, by }));
}

export const attachmentsFor = (sql: SqlStorage, id: string) =>
  sql.exec<{ id: string; name: string; mime_type: string; size: number; created_at: string }>(
    "select id, name, mime_type, size, created_at from attachments where message_id = ? order by created_at, rowid", id,
  ).toArray();

export interface MessageRow extends Record<string, SqlStorageValue> {
  readonly id: string;
  readonly channel: string;
  readonly root_id: string | null;
  readonly reply_to: string | null;
  readonly author: string;
  readonly profile: string | null;
  readonly body: string;
  readonly blocks: string;
  readonly revision: number;
  readonly created_at: string;
  readonly edited_at: string | null;
  readonly deleted_at: string | null;
}
export const MESSAGE_COLUMNS = "m.id, m.channel, m.root_id, m.reply_to, m.author, m.profile, m.body, m.blocks, m.revision, m.created_at, m.edited_at, m.deleted_at";

export function taskRow(sql: SqlStorage, id: string, now = Date.now()) {
  const t = row<{
    state: string; owner_actor: string; owner_profile: string | null; assigned_profile: string | null; claim_epoch: number;
    claimed_by_actor: string | null; claimed_by_profile: string | null; lease_until: number | null; block_kind: string | null;
    result: string | null; updated_at: string;
  }>(sql, "select * from tasks where root_id = ?", id);
  if (!t) return null;
  const state = effectiveState(t.state, t.lease_until, now);
  const lapsed = state !== t.state;
  return {
    state,
    owner: t.owner_actor,
    owner_display: displayAuthor(t.owner_actor, t.owner_profile),
    assigned_profile: t.assigned_profile,
    epoch: t.claim_epoch,
    claimed_by: t.claimed_by_actor && !lapsed ? displayAuthor(t.claimed_by_actor, t.claimed_by_profile) : null,
    lease_until: lapsed ? null : t.lease_until,
    block_kind: t.block_kind,
    result: t.result,
    needs: depsFor(sql, id),
    updated_at: t.updated_at,
  };
}

export function formatMessage(sql: SqlStorage, m: MessageRow) {
  const head = {
    id: m.id, channel: m.channel, root_id: m.root_id, reply_to: m.reply_to, author: m.author, profile: m.profile,
    display_author: displayAuthor(m.author, m.profile),
  };
  if (m.deleted_at) return { ...head, deleted: true, revision: m.revision, created_at: m.created_at, deleted_at: m.deleted_at };
  return {
    ...head,
    body: m.body,
    blocks: JSON.parse(m.blocks) as SchemaBlock[],
    labels: labelsFor(sql, m.id),
    reactions: reactionsFor(sql, m.id),
    attachments: attachmentsFor(sql, m.id),
    revision: m.revision,
    created_at: m.created_at,
    edited_at: m.edited_at,
  };
}

/** The alarm, at the next lease to lapse or schedule due, or in a minute while a deleted file is still to be removed. */
export async function armAlarm(storage: ActorStorage, now = Date.now()): Promise<void> {
  const { at } = storage.sql.exec<{ at: number | null }>(
    `select min(at) as at from (
       select min(lease_until) as at from tasks where state = 'claimed' and lease_until is not null
       union all select min(next_run_at) from schedules where failed is null
       union all select ? + 60000 where exists (select 1 from removed_files))`,
    now,
  ).one();
  await (at === null ? storage.deleteAlarm() : storage.setAlarm(at));
}

export async function removeDeletedFiles(storage: ActorStorage, blobs: Env<"BLOBS">["BLOBS"]): Promise<void> {
  const files = storage.sql.exec<{ blob: string }>("select blob from removed_files").toArray();
  if (files.length === 0) return;
  for (const { blob } of files) await blobs.delete(blob);
  for (const { blob } of files) storage.sql.exec("delete from removed_files where blob = ?", blob);
  await armAlarm(storage);
}

interface Schedule extends Record<string, SqlStorageValue> {
  id: string; target: string; body: string; author: string; profile: string | null; no_sync: number; next_run_at: number;
  every_ms: number | null; until_at: number | null; remaining: number | null; sent_count: number;
}

/** A due schedule's post: in its thread, or else in the channel it names. */
function post(sql: SqlStorage, s: Schedule, at: string): Posted | string {
  try {
    const thread = row<{ channel: string; deleted_at: string | null }>(sql, "select channel, deleted_at from messages where id = ? and root_id is null", s.target);
    if (thread?.deleted_at) return `The thread ${s.target} was deleted.`;
    const where = thread ? { channel: thread.channel, root_id: s.target } : { channel: validateChannel(s.target) };
    return posted(insertMessage(sql, { ...where, author: s.author, profile: s.profile, body: s.body, no_sync: s.no_sync === 1 }, at));
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Lapses run-out leases, posts due schedules and removes deleted files, then sets the alarm for what's next. */
export async function tickBoard(storage: ActorStorage, events: Env<"EVENTS">["EVENTS"], blobs: Env<"BLOBS">["BLOBS"]) {
  const now = Date.now();
  const at = nowIso();
  const { expired, sent, failed } = storage.transactionSync(() => {
    const expired = storage.sql
      .exec<{ id: string }>("select root_id as id from tasks where state = 'claimed' and lease_until is not null and lease_until <= ?", now)
      .toArray()
      .map(({ id }) => {
        storage.sql.exec(
          "update tasks set state = 'ready', claimed_by_actor = null, claimed_by_profile = null, lease_until = null, updated_at = ? where root_id = ?",
          at, id,
        );
        return readyEvent(taskEvent(storage.sql, id)!);
      });
    const sent: Posted[] = [];
    const failed: { id: string; why: string }[] = [];
    const due = storage.sql.exec<Schedule>("select * from schedules where next_run_at <= ? and failed is null order by next_run_at asc", now);
    for (const s of due.toArray()) {
      const done = post(storage.sql, s, at);
      if (typeof done === "string") {
        storage.sql.exec("update schedules set failed = ? where id = ?", done, s.id);
        failed.push({ id: s.id, why: done });
        continue;
      }
      sent.push(done);
      const remaining = s.remaining === null ? null : s.remaining - 1;
      const next = s.every_ms === null ? null : s.next_run_at + s.every_ms * (Math.floor((now - s.next_run_at) / s.every_ms) + 1);
      if (next !== null && (remaining === null || remaining > 0) && (s.until_at === null || next <= s.until_at)) {
        storage.sql.exec("update schedules set next_run_at = ?, remaining = ?, sent_count = sent_count + 1 where id = ?", next, remaining, s.id);
      } else {
        storage.sql.exec("delete from schedules where id = ?", s.id);
      }
    }
    return { expired, sent, failed };
  });
  await armAlarm(storage, now);
  for (const r of expired) await events.emit("task_ready", r);
  for (const m of sent) await events.emit("message_posted", m);
  for (const f of failed) console.error(`Agent Board's scheduled message ${f.id} couldn't be posted, and is marked failed: ${f.why}`);
  await removeDeletedFiles(storage, blobs);
  return { expired_leases: expired.length, sent_schedules: sent.length, failed_schedules: failed.length };
}

/** One per board (`users/<you>`, `groups/<g>` or `network`). */
export class AgentBoard extends Actor<Env<"EVENTS" | "BLOBS">> {
  override async alarm(): Promise<void> {
    await tickBoard(this.ctx.storage, this.env.EVENTS, this.env.BLOBS);
  }
}
