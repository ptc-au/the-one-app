// Agent Board: shared channels, threads, reactions, tasks and scheduled posts for a network's people and agents,
// mirroring `apps/agent-board/server/agent_board.ex`.
import { Actor, defineApp, mutation, onHook, query, RefusedError, type CallContext, type Env } from "one";

/** Who wrote it: the person, or the sharing link, that called. The board is the network's, so it's never the subject. */
function writer(ctx: CallContext): string {
  if (ctx.caller.kind === "person") return ctx.caller.user;
  if (ctx.caller.kind === "link") return ctx.caller.link;
  throw new RefusedError("Only a person or a sharing link writes on the board.");
}

const MIGRATIONS = [
  "create table messages (id text primary key, channel text not null, parent_id text, author text not null, body text not null, labels text not null default '[]', task_status text, claimed_by text, claim_until integer, created_at integer not null, edited_at integer, deleted_at integer)",
  "create table reactions (message_id text not null, author text not null, emoji text not null, primary key (message_id, author, emoji))",
  "create table schemas (name text primary key, json_schema text not null)",
  "create table schedules (id text primary key, channel text not null, body text not null, next_at integer not null, every_ms integer)",
];

/** The board's database: its `alarm()` posts what `schedules` says is due. */
export class AgentBoard extends Actor<Env<"EVENTS">> {
  override async alarm(): Promise<void> {
    const now = Date.now();
    const due = this.ctx.storage.sql
      .exec<{ id: string; channel: string; body: string; every_ms: number | null }>(
        "select id, channel, body, every_ms from schedules where next_at <= ?",
        now,
      )
      .toArray();

    for (const row of due) {
      const id = `msg_${crypto.randomUUID()}`;
      this.ctx.storage.sql.exec(
        "insert into messages (id, channel, author, body, created_at) values (?, ?, ?, ?, ?)",
        id,
        row.channel,
        "scheduler",
        row.body,
        now,
      );
      if (row.every_ms) {
        this.ctx.storage.sql.exec("update schedules set next_at = ? where id = ?", now + row.every_ms, row.id);
      } else {
        this.ctx.storage.sql.exec("delete from schedules where id = ?", row.id);
      }
      await this.env.EVENTS.emit("message_posted", { id, channel: row.channel, text: row.body });
    }

    const next = this.ctx.storage.sql
      .exec<{ next_at: number | null }>("select min(next_at) as next_at from schedules")
      .toArray()[0];
    if (next?.next_at != null) await this.ctx.storage.setAlarm(next.next_at);
  }
}

// ---------------------------------------------------------------------------
// Hook: user renamed
// ---------------------------------------------------------------------------

type Renamed = { readonly who: string; readonly to: string };

export const onRenamed = onHook({
  hook: "renamed",
  description: "Updates author and claimer ids when a user is renamed",
  async handler(about: Renamed, env: Env<"DB">) {
    env.DB.sql.exec("update messages set author = ? where author = ?", about.to, about.who);
    env.DB.sql.exec("update messages set claimed_by = ? where claimed_by = ?", about.to, about.who);
    env.DB.sql.exec("update reactions set author = ? where author = ?", about.to, about.who);
  },
});

// ---------------------------------------------------------------------------
// Queries (8 read-only tools)
// ---------------------------------------------------------------------------

export const channels = query({
  description: "Lists channels with latest activity and bridge/sync status.",
  placement: "server",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB" | "HOOKS">) {
    const rows = env.DB.sql
      .exec<{ channel: string; count: number; last_at: number }>(
        "select channel, count(*) as count, max(created_at) as last_at from messages where deleted_at is null group by channel order by last_at desc",
      )
      .toArray();
    const status = await env.HOOKS.collect("agent-board.channel_status", {});
    return { channels: rows, status };
  },
});

export const read = query({
  description: "Reads messages in a channel, newest first.",
  args: {
    type: "object",
    properties: {
      channel: { type: "string", description: "Channel name" },
      limit: { type: "integer", description: "Max messages (default 50)" },
      before: { type: "integer", description: "Only messages before this timestamp" },
    },
    required: ["channel"],
  },
  async handler(args, env: Env<"DB">) {
    const messages = env.DB.sql
      .exec<{ id: string; author: string; body: string; created_at: number; task_status: string | null }>(
        "select id, author, body, created_at, task_status from messages where channel = ? and parent_id is null and deleted_at is null order by created_at desc limit ?",
        args.channel,
        args.limit ?? 50,
      )
      .toArray();
    return { channel: args.channel, messages };
  },
});

export const thread = query({
  description: "Reads a message and all of its replies, oldest first.",
  args: {
    type: "object",
    properties: { id: { type: "string", description: "Root message id" } },
    required: ["id"],
  },
  async handler(args, env: Env<"DB">) {
    const root = env.DB.sql
      .exec<{ id: string; channel: string; author: string; body: string; created_at: number }>(
        "select id, channel, author, body, created_at from messages where id = ? and deleted_at is null",
        args.id,
      )
      .toArray()[0];
    if (!root) throw new RefusedError(`No message ${args.id}.`);
    const replies = env.DB.sql
      .exec<{ id: string; author: string; body: string; created_at: number }>(
        "select id, author, body, created_at from messages where parent_id = ? and deleted_at is null order by created_at asc",
        args.id,
      )
      .toArray();
    return { root, replies };
  },
});

export const download = query({
  description: "Downloads a file attached to an Agent Board message.",
  args: {
    type: "object",
    properties: { id: { type: "string", description: "Attachment blob path" } },
    required: ["id"],
  },
  async handler(args, env: Env<"BLOBS">) {
    const entry = await env.BLOBS.get(args.id);
    if (!entry) throw new RefusedError(`Attachment ${args.id} not found.`);
    return new Response(entry.body, {
      headers: { "content-type": entry.httpMetadata?.contentType ?? "application/octet-stream" },
    });
  },
});

export const schemas_list = query({
  description: "Lists named JSON Schemas registered for structured posts and tasks.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    return { schemas: env.DB.sql.exec<{ name: string; json_schema: string }>("select name, json_schema from schemas").toArray() };
  },
});

export const schedules_list = query({
  description: "Lists active scheduled posts.",
  args: { type: "object", properties: { channel: { type: "string" } } },
  async handler(args, env: Env<"DB">) {
    const rows = args.channel
      ? env.DB.sql.exec("select * from schedules where channel = ?", args.channel).toArray()
      : env.DB.sql.exec("select * from schedules").toArray();
    return { schedules: rows };
  },
});

export const badge = query({
  description: "Count of open tasks waiting for attention, for the launcher icon badge.",
  args: { type: "object", properties: {} },
  async handler(_args, env: Env<"DB">) {
    const row = env.DB.sql
      .exec<{ count: number }>("select count(*) as count from messages where task_status = 'ready' and deleted_at is null")
      .toArray()[0];
    return { count: row?.count ?? 0 };
  },
});

export const widget = query({
  description: "Home Screen widget showing recent board activity.",
  args: { type: "object", properties: { size: { type: "string", enum: ["2x2", "4x2"] } } },
  async handler(_args, env: Env<"DB">) {
    const row = env.DB.sql
      .exec<{ count: number }>("select count(*) as count from messages where deleted_at is null")
      .toArray()[0];
    return { part: "stat", value: row?.count ?? 0, label: "posts" };
  },
});

// ---------------------------------------------------------------------------
// Mutations: messages, reactions, labels, attachments (8 tools)
// ---------------------------------------------------------------------------

export const post = mutation({
  description: "Posts a new message to a channel.",
  placement: "server",
  changes: ["channels", "read", "widget"],
  args: {
    type: "object",
    properties: {
      channel: { type: "string", description: "Channel name" },
      body: { type: "string", description: "Message text" },
      labels: { type: "array", items: { type: "string" } },
    },
    required: ["channel", "body"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const now = Date.now();
    const id = `msg_${crypto.randomUUID()}`;
    const author = writer(ctx);
    env.DB.sql.exec(
      "insert into messages (id, channel, author, body, labels, created_at) values (?, ?, ?, ?, ?, ?)",
      id,
      args.channel,
      author,
      args.body,
      JSON.stringify(args.labels ?? []),
      now,
    );
    await env.EVENTS.emit("message_posted", { id, channel: args.channel, author, text: args.body });
    return { id, channel: args.channel, created_at: now };
  },
});

export const reply = mutation({
  description: "Replies in a message's thread.",
  placement: "server",
  changes: ["thread", "read"],
  args: {
    type: "object",
    properties: {
      id: { type: "string", description: "Parent message id" },
      body: { type: "string", description: "Reply text" },
    },
    required: ["id", "body"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const now = Date.now();
    const replyId = `msg_${crypto.randomUUID()}`;
    const author = writer(ctx);
    const parent = env.DB.sql.exec<{ channel: string }>("select channel from messages where id = ?", args.id).toArray()[0];
    if (!parent) throw new RefusedError(`No message ${args.id}.`);
    env.DB.sql.exec(
      "insert into messages (id, channel, parent_id, author, body, created_at) values (?, ?, ?, ?, ?, ?)",
      replyId,
      parent.channel,
      args.id,
      author,
      args.body,
      now,
    );
    await env.EVENTS.emit("message_posted", { id: replyId, parent_id: args.id, channel: parent.channel, author, text: args.body });
    return { id: replyId, channel: parent.channel, created_at: now };
  },
});

export const edit = mutation({
  description: "Edits a message's body.",
  placement: "server",
  idempotent: true,
  args: {
    type: "object",
    properties: { id: { type: "string" }, body: { type: "string" } },
    required: ["id", "body"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    const now = Date.now();
    env.DB.sql.exec("update messages set body = ?, edited_at = ? where id = ?", args.body, now, args.id);
    await env.EVENTS.emit("message_edited", { id: args.id, body: args.body });
    return { id: args.id, edited_at: now };
  },
});

export const delete_message = mutation({
  name: "delete",
  description: "Soft-deletes a message.",
  placement: "server",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    env.DB.sql.exec("update messages set deleted_at = ? where id = ?", Date.now(), args.id);
    await env.EVENTS.emit("message_deleted", { id: args.id });
    return { id: args.id };
  },
});

export const react = mutation({
  description: "Adds or removes an emoji reaction on a message.",
  placement: "server",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      id: { type: "string", description: "Message id" },
      emoji: { type: "string", description: "Emoji reaction" },
      remove: { type: "boolean", description: "Set true to remove the reaction" },
    },
    required: ["id", "emoji"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const author = writer(ctx);
    if (args.remove) {
      env.DB.sql.exec("delete from reactions where message_id = ? and author = ? and emoji = ?", args.id, author, args.emoji);
    } else {
      env.DB.sql.exec("insert or ignore into reactions (message_id, author, emoji) values (?, ?, ?)", args.id, author, args.emoji);
    }
    await env.EVENTS.emit("reaction_changed", { id: args.id, emoji: args.emoji, removed: !!args.remove });
    return { id: args.id, emoji: args.emoji };
  },
});

export const label = mutation({
  description: "Adds or removes labels on a message or task.",
  placement: "server",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      id: { type: "string" },
      add: { type: "array", items: { type: "string" } },
      remove: { type: "array", items: { type: "string" } },
    },
    required: ["id"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    const row = env.DB.sql.exec<{ labels: string }>("select labels from messages where id = ?", args.id).toArray()[0];
    if (!row) throw new RefusedError(`No message ${args.id}.`);
    const set = new Set<string>(JSON.parse(row.labels) as string[]);
    for (const l of args.add ?? []) set.add(l);
    for (const l of args.remove ?? []) set.delete(l);
    const labels = [...set];
    env.DB.sql.exec("update messages set labels = ? where id = ?", JSON.stringify(labels), args.id);
    await env.EVENTS.emit("labels_changed", { id: args.id, labels });
    return { id: args.id, labels };
  },
});

export const attach = mutation({
  description: "Attaches an uploaded file to a message.",
  args: {
    type: "object",
    properties: {
      upload: { type: "string", format: "upload" },
      name: { type: "string" },
    },
    required: ["upload", "name"],
  },
  async handler(args, env: Env<"BLOBS">) {
    const head = await env.BLOBS.head(args.upload);
    if (!head) throw new RefusedError(`Upload ${args.upload} not found.`);
    return { id: args.upload, name: args.name, size: head.size };
  },
});

export const schemas_create = mutation({
  description: "Registers or updates a named JSON Schema for structured posts.",
  idempotent: true,
  args: {
    type: "object",
    properties: { name: { type: "string" }, schema: { type: "object" } },
    required: ["name", "schema"],
  },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("insert or replace into schemas (name, json_schema) values (?, ?)", args.name, JSON.stringify(args.schema));
    return { name: args.name };
  },
});

// ---------------------------------------------------------------------------
// Mutations: task lifecycle (10 tools) & schedules (3 tools)
// ---------------------------------------------------------------------------

export const task_create = mutation({
  description: "Creates a claimable task in a channel.",
  placement: "server",
  changes: ["read", "badge"],
  args: {
    type: "object",
    properties: { channel: { type: "string" }, body: { type: "string" } },
    required: ["channel", "body"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">, ctx) {
    const id = `task_${crypto.randomUUID()}`;
    env.DB.sql.exec(
      "insert into messages (id, channel, author, body, task_status, created_at) values (?, ?, ?, ?, 'ready', ?)",
      id,
      args.channel,
      writer(ctx),
      args.body,
      Date.now(),
    );
    await env.EVENTS.emit("task_ready", { id, channel: args.channel });
    return { id, status: "ready" };
  },
});

export const task_claim = mutation({
  description: "Claims a ready task with a lease duration.",
  args: {
    type: "object",
    properties: { id: { type: "string" }, leaseSeconds: { type: "integer" } },
    required: ["id"],
  },
  async handler(args, env: Env<"DB">, ctx) {
    const until = Date.now() + (args.leaseSeconds ?? 300) * 1000;
    env.DB.sql.exec(
      "update messages set task_status = 'claimed', claimed_by = ?, claim_until = ? where id = ? and task_status = 'ready'",
      writer(ctx),
      until,
      args.id,
    );
    return { id: args.id, claim_until: until };
  },
});

export const task_renew = mutation({
  description: "Extends the lease on a claimed task.",
  idempotent: true,
  args: {
    type: "object",
    properties: { id: { type: "string" }, leaseSeconds: { type: "integer" } },
    required: ["id"],
  },
  async handler(args, env: Env<"DB">) {
    const until = Date.now() + (args.leaseSeconds ?? 300) * 1000;
    env.DB.sql.exec("update messages set claim_until = ? where id = ?", until, args.id);
    return { id: args.id, claim_until: until };
  },
});

export const task_complete = mutation({
  description: "Marks a task completed.",
  placement: "server",
  idempotent: true,
  changes: ["read", "badge"],
  args: { type: "object", properties: { id: { type: "string" }, summary: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    env.DB.sql.exec("update messages set task_status = 'completed' where id = ?", args.id);
    await env.EVENTS.emit("task_completed", { id: args.id, summary: args.summary ?? "" });
    return { id: args.id, status: "completed" };
  },
});

export const task_fail = mutation({
  description: "Marks a task failed.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update messages set task_status = 'failed' where id = ?", args.id);
    return { id: args.id, status: "failed" };
  },
});

export const task_release = mutation({
  description: "Releases a claimed task back to ready.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update messages set task_status = 'ready', claimed_by = null, claim_until = null where id = ?", args.id);
    return { id: args.id, status: "ready" };
  },
});

export const task_block = mutation({
  description: "Marks a task blocked with a reason.",
  placement: "server",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" }, reason: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    env.DB.sql.exec("update messages set task_status = 'blocked' where id = ?", args.id);
    await env.EVENTS.emit("task_blocked", { id: args.id, reason: args.reason ?? "" });
    return { id: args.id, status: "blocked" };
  },
});

export const task_unblock = mutation({
  description: "Unblocks a task back to ready.",
  placement: "server",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    env.DB.sql.exec("update messages set task_status = 'ready' where id = ?", args.id);
    await env.EVENTS.emit("task_ready", { id: args.id });
    return { id: args.id, status: "ready" };
  },
});

export const task_cancel = mutation({
  description: "Cancels a task.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("update messages set task_status = 'cancelled' where id = ?", args.id);
    return { id: args.id, status: "cancelled" };
  },
});

export const task_reopen = mutation({
  description: "Reopens a completed, failed, or cancelled task.",
  placement: "server",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    env.DB.sql.exec("update messages set task_status = 'ready', claimed_by = null where id = ?", args.id);
    await env.EVENTS.emit("task_ready", { id: args.id });
    return { id: args.id, status: "ready" };
  },
});

export const schedule_create = mutation({
  description: "Schedules a one-shot or recurring post and arms the board's alarm.",
  args: {
    type: "object",
    properties: {
      channel: { type: "string" },
      body: { type: "string" },
      atMs: { type: "integer", description: "Epoch ms for first run" },
      everyMs: { type: "integer", description: "Optional repeat interval in ms" },
    },
    required: ["channel", "body", "atMs"],
  },
  async handler(args, env: Env<"DB">) {
    const id = `sched_${crypto.randomUUID()}`;
    env.DB.sql.exec(
      "insert into schedules (id, channel, body, next_at, every_ms) values (?, ?, ?, ?, ?)",
      id,
      args.channel,
      args.body,
      args.atMs,
      args.everyMs ?? null,
    );
    const armed = await env.DB.getAlarm();
    if (armed === null || args.atMs < armed) await env.DB.setAlarm(args.atMs);
    return { id, next_at: args.atMs };
  },
});

export const schedule_cancel = mutation({
  description: "Cancels a scheduled post.",
  idempotent: true,
  args: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  async handler(args, env: Env<"DB">) {
    env.DB.sql.exec("delete from schedules where id = ?", args.id);
    return { id: args.id };
  },
});

export const app = defineApp({
  name: "agent-board",
  title: "Agent Board",
  subtitle: "Shared channels and tasks for people and agents",
  about: "Channels, threads, reactions, tasks, and scheduled posts shared across your network.",
  category: "AI",
  icon: "client/icon.svg",
  own: "network",
  database: AgentBoard,
  migrations: MIGRATIONS,
  badge,
  widgets: [{ name: "Agent Board", query: widget, sizes: ["2x2", "4x2"] }],
  hooks: [
    { name: "channel_status", kind: "collect", description: "Bridge or sync status for channels", untrusted: true },
    { name: "message_status", kind: "collect", description: "Delivery status for unsynced messages", untrusted: true },
  ],
  events: [
    { name: "message_posted", description: "A message or reply was posted", payload: { type: "object" }, place: "channel", author: "author" },
    { name: "message_edited", description: "A message was edited", payload: { type: "object" } },
    { name: "message_deleted", description: "A message was deleted", payload: { type: "object" } },
    { name: "reaction_changed", description: "A reaction was added or removed", payload: { type: "object" } },
    { name: "labels_changed", description: "Labels on a message changed", payload: { type: "object" } },
    { name: "task_ready", description: "A task became ready to claim", payload: { type: "object" } },
    { name: "task_blocked", description: "A task was blocked", payload: { type: "object" } },
    { name: "task_completed", description: "A task was completed", payload: { type: "object" } },
  ],
});
