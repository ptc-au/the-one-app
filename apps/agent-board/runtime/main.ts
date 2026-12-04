// Agent Board's core (post, reply, read, thread, react) as a process for the apps' runtime on V8 (`core/runtime`): a
// prototype of the Elixir app beside it (`server/`), over the same tables and the same queries, in its database. One
// board process answers each call it's sent with the result, to whoever asked.
import type { Database, Needs, Pid, Plain } from "../../../core/runtime/types/needs.d.ts";
import * as board from "./board.ts";
import { search } from "./search.ts";

/** The Elixir app's tables (`server/agent_board/store.ex`) that these calls use, and a text index for search. */
const SCHEMA: readonly string[] = Object.freeze([
  `create table messages (
    id text primary key, channel text not null, root_id text, reply_to text, author text not null, profile text,
    body text not null, blocks text not null default '[]', revision integer not null default 1,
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
  `create table attachments (id text primary key, message_id text not null, blob text not null, name text not null,
    mime_type text not null, size integer not null, created_at text not null)`,
  "create index attachments_by_message on attachments (message_id, created_at)",
  "create virtual table messages_text using fts5 (body, content = 'messages', content_rowid = 'rowid')",
]);

const COLUMNS = "id, channel, root_id, reply_to, author, profile, body, blocks, revision, no_sync, created_at, edited_at, deleted_at";

type Row = { [column: string]: Plain };

type Call =
  | { call: "post"; channel: string; body: string; author: string; profile?: string }
  | { call: "reply"; id: string; body: string; author: string; profile?: string }
  | { call: "read"; channel: string; limit?: number }
  | { call: "thread"; id: string }
  | { call: "react"; id: string; emoji: string; actor: string; profile?: string; remove?: boolean }
  | { call: "search"; query: string; how: "fts" | "like" | "js" | "wasm" };

export type Ask = Call & { from: Pid; ref: number };
export type State = { posts: number };

export function init(): State {
  return { posts: 0 };
}

export async function step(state: State, ask: Ask, needs: Needs): Promise<State> {
  try {
    const { result, next } = await answer(state, ask, needs);
    needs.send(ask.from, { ref: ask.ref, ok: result });
    return next;
  } catch (e) {
    needs.send(ask.from, { ref: ask.ref, error: e instanceof Error ? e.message : String(e) });
    return state;
  }
}

/** An id as the Elixir app makes one: a prefix and 9 random bytes, base64url. */
function newId(prefix: string): string {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return `${prefix}_${btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_")}`;
}

function displayAuthor(author: Plain, profile: Plain): string {
  const short = typeof author === "string" ? author.replace(/^(users|groups)\//, "") : "system";
  return profile ? `${profile} via ${short}` : short;
}

function reactionsFor(db: Database, id: string): Plain {
  const by: Record<string, string[]> = {};
  for (const r of db.query("select emoji, actor, profile from reactions where message_id = ? order by emoji, actor", [id])) {
    (by[r.emoji as string] ??= []).push(displayAuthor(r.actor, r.profile));
  }
  return Object.entries(by).map(([emoji, actors]) => ({ emoji, glyph: board.GLYPHS[emoji] ?? emoji, count: actors.length, by: actors }));
}

/** A message as the Elixir app's `format_message` gives it: with its labels, reactions and attachments. */
function format(db: Database, row: Row): Plain {
  const id = row.id as string;
  if (row.deleted_at) return { id, channel: row.channel, root_id: row.root_id, deleted: true, revision: row.revision, created_at: row.created_at };
  const labels = Object.fromEntries(db.query("select key, value from labels where message_id = ? order by key", [id]).map((l) => [l.key, l.value]));
  return {
    ...row,
    display_author: displayAuthor(row.author, row.profile),
    blocks: JSON.parse(row.blocks as string),
    labels,
    reactions: reactionsFor(db, id),
    attachments: db.query("select id, name, mime_type, size, created_at from attachments where message_id = ? order by created_at asc", [id]),
  };
}

function taskRow(db: Database, id: string): Plain {
  const [t] = db.query(
    "select state, owner_actor, owner_profile, assigned_profile, claim_epoch, claimed_by_actor, claimed_by_profile, lease_until, block_kind, result, updated_at from tasks where root_id = ?",
    [id],
  );
  return t ?? null;
}

function insert(db: Database, msg: { id: string; channel: string; root_id: string | null; author: string; profile: string | null; body: string; created_at: string }) {
  db.query(
    "insert into messages (id, channel, root_id, reply_to, author, profile, body, blocks, revision, no_sync, created_at) values (?, ?, ?, null, ?, ?, ?, '[]', 1, 0, ?)",
    [msg.id, msg.channel, msg.root_id, msg.author, msg.profile, msg.body, msg.created_at],
  );
  db.query("insert into messages_text (rowid, body) values (last_insert_rowid(), ?)", [msg.body]);
}

async function answer(state: State, ask: Ask, needs: Needs): Promise<{ result: Plain; next: State }> {
  const tx = <T>(fun: (db: Database) => T) => needs.db.transaction(SCHEMA, fun);
  switch (ask.call) {
    case "post": {
      const channel = board.channel(ask.channel);
      const body = board.body(ask.body);
      const profile = board.profile(ask.profile);
      const msg = { id: newId("msg"), channel, root_id: null, author: ask.author, profile, body, created_at: new Date().toISOString() };
      const result = await tx((db) => {
        insert(db, msg);
        return { ...msg, display_author: displayAuthor(msg.author, profile), blocks: [], labels: {}, attachments: [], revision: 1, no_sync: false };
      });
      return { result, next: { posts: state.posts + 1 } };
    }
    case "reply": {
      const body = board.body(ask.body);
      const profile = board.profile(ask.profile);
      const result = await tx((db) => {
        const [root] = db.query("select channel, deleted_at from messages where id = ? and root_id is null", [ask.id]);
        if (!root) throw new Error(`Thread ${ask.id} not found.`);
        if (root.deleted_at) throw new Error(`Thread ${ask.id} was deleted.`);
        const msg = { id: newId("msg"), channel: root.channel as string, root_id: ask.id, author: ask.author, profile, body, created_at: new Date().toISOString() };
        insert(db, msg);
        return { ...msg, display_author: displayAuthor(msg.author, profile), blocks: [], attachments: [], revision: 1, no_sync: false };
      });
      return { result, next: { posts: state.posts + 1 } };
    }
    case "read": {
      const channel = board.channel(ask.channel);
      const limit = Math.min(Math.max(ask.limit ?? 50, 1), 200);
      const result = await tx((db) => {
        const roots = db.query(
          `select ${COLUMNS} from messages m where m.root_id is null and m.deleted_at is null and m.channel = ? order by m.created_at desc, m.id desc limit ?`,
          [channel, limit + 1],
        );
        const page = roots.slice(0, limit);
        const threads = page.map((row) => {
          const [{ n }] = db.query("select count(*) as n from messages where root_id = ? and deleted_at is null", [row.id as string]);
          return { ...(format(db, row) as object), reply_count: n, task: taskRow(db, row.id as string) };
        });
        return { threads, next: roots.length > limit ? (page[page.length - 1].id as string) : null };
      });
      return { result, next: state };
    }
    case "thread": {
      const result = await tx((db) => {
        const [root] = db.query(`select ${COLUMNS} from messages where id = ?`, [ask.id]);
        if (!root) throw new Error(`Thread ${ask.id} not found.`);
        const replies = db.query(`select ${COLUMNS} from messages where root_id = ? order by created_at asc`, [ask.id]).map((r) => format(db, r));
        return { thread: { ...(format(db, root) as object), task: taskRow(db, ask.id) }, replies };
      });
      return { result, next: state };
    }
    case "react": {
      const emoji = board.emoji(ask.emoji);
      const profile = board.profile(ask.profile) ?? "";
      const result = await tx((db) => {
        const [msg] = db.query("select channel, deleted_at from messages where id = ?", [ask.id]);
        if (!msg || msg.deleted_at) throw new Error(`Message ${ask.id} not found.`);
        if (ask.remove) db.query("delete from reactions where message_id = ? and actor = ? and profile = ? and emoji = ?", [ask.id, ask.actor, profile, emoji]);
        else db.query("insert or ignore into reactions (message_id, actor, profile, emoji) values (?, ?, ?, ?)", [ask.id, ask.actor, profile, emoji]);
        return { id: ask.id, channel: msg.channel, reactions: reactionsFor(db, ask.id) };
      });
      return { result, next: state };
    }
    case "search": {
      // Not in the Elixir app: posts with every word of the query, by SQLite's text index, a LIKE scan, or a scan of
      // every body in JavaScript or in WebAssembly.
      const words = ask.query.toLowerCase().split(" ").filter((w) => w.length > 0);
      const start = needs.time();
      const ids = await tx((db) => {
        if (ask.how === "fts") {
          const match = words.map((w) => `"${w.replaceAll('"', '""')}"`).join(" ");
          return db.query("select m.id from messages_text t join messages m on m.rowid = t.rowid where messages_text match ? and m.deleted_at is null", [match]).map((r) => r.id as string);
        }
        if (ask.how === "like") {
          return db.query(`select id from messages where deleted_at is null ${words.map(() => "and body like ?").join(" ")}`, words.map((w) => `%${w}%`)).map((r) => r.id as string);
        }
        const rows = db.query("select id, body from messages where deleted_at is null");
        const found = search(rows.map((r) => r.body as string), words, ask.how === "wasm" ? needs.wasm("search.wasm") : undefined);
        return found.map((i) => rows[i].id as string);
      });
      return { result: { ids, ns: Number(needs.time() - start) }, next: state };
    }
  }
}
