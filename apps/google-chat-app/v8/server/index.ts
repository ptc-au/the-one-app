// Google Chat App: the network in Google Chat, as its own Chat app. Its service account, its JSON key in the server's
// environment (`GOOGLE_CHAT_APP_CREDENTIALS`), posts, edits and deletes the app's own messages and lists the spaces it's
// in (`chat.bot`); and reads the messages of a space it's a member of and watches one with Google Workspace Events, with
// app authentication (`chat.app.messages.readonly`), whose events Google publishes to a Pub/Sub topic that pushes them to
// this app's webhook.
import { Actor, defineApp, mutation, query, RefusedError, schedule, webhook, type ActorStorage, type CallContext, type Env, type JsonObject, type Subject } from "one";
import {
  createdId, FILTER_SCHEMA, formatPayload, HAPPENED_SCHEMA, maxTime, MESSAGE_RE, MESSAGES_RETURNS, nextStep, optStr,
  PAGE_SIZE_ARG, PAGE_TOKEN_ARG, parsePubSubMessage, SPACE_RE, spacesReturns, str, THREAD_RE, TOPIC_RE, webhookPath,
  type EventPayload,
} from "../../../google-chat/v8/server/workspace-events.ts";
import {
  apiDeleteMessage, apiEditMessage, apiMessages, apiMessagesSince, apiRenew, apiSendMessage, apiSpaces, apiSubscribe,
  apiSubscriptions, apiUnsubscribe,
} from "./api.ts";

const SEEN_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const SEEN_MOST = 10_000;
const RETRY_MS = 30 * 1000;

interface WatchedRow { readonly space: string; readonly subscription: string | null; readonly expire_time: string | null; readonly last_event_at: string | null }
interface Looked { readonly watched: boolean; readonly settled: number | null }

export class GoogleChatAppActor extends Actor<Env<"EVENTS">> {
  override async alarm(): Promise<void> {
    await drainPending(this.ctx.storage, this.env);
    await scheduleRetry(this.ctx.storage);
  }
}

export const app = defineApp({
  name: "google-chat-app",
  title: "Google Chat App",
  subtitle: "Your network in Google Chat, as its own Chat app",
  about:
    "Your network's own Chat app in Google Chat: it posts, edits and deletes its own messages in the spaces it's added to, and reads and watches them, as itself, never as a person, so its messages and reactions reach your AI, your agents and apps like Agent Board Google Chat Sync.",
  category: "Connectors",
  icon: "icon.png",
  own: "network",
  database: GoogleChatAppActor,
  environment: { GOOGLE_CHAT_APP_CREDENTIALS: "to act as the network's Chat app, with its service account's key" },
  events: [
    { name: "message_created", description: "A message was posted in a space the Chat app watches for you.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "message_updated", description: "A message was edited in a space the Chat app watches for you.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "message_deleted", description: "A message was deleted in a space the Chat app watches for you.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "reaction_created", description: "A reaction was added to a message in a space the Chat app watches for you.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "reaction_deleted", description: "A reaction was taken off a message in a space the Chat app watches for you.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "mentioned", description: "The Chat app was mentioned, or was sent a direct message.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
  ],
  migrations: [
    "create table config (name text primary key, value text not null)",
    "create table subscriptions (space text primary key, name text unique, expire_time text, created_at text not null, last_event_at text, caught_up_to text not null, settled integer not null default 0)",
    "create table watchers (space text not null, owner text not null, primary key (space, owner)) without rowid",
    "create table seen_events (id text primary key, seen_at integer not null)",
    "create index seen_events_by_seen_at on seen_events (seen_at)",
    "create table pending_events (id text not null, subject text not null, event text not null, payload text not null, primary key (id, subject)) without rowid",
    "create table tokens (scope text primary key, token text not null, expires_at integer not null) without rowid",
  ],
});

const spaceArg = str("The space's name, like spaces/AAAA, from google-chat-app_spaces or the space's link");
const messageArg = str("The message's name, like spaces/AAAA/messages/BBBB, from google-chat-app_messages or an event");

const configProps = {
  pubsub_topic: optStr("Where Google publishes the events of the spaces it watches"),
  display_name: optStr("The Chat app's name in Google Chat, as its Chat API configuration gives it"),
  webhook_path: optStr("Where Google sends events, after the network's address: /webhooks/network/google-chat-app/<token>"),
} as const;

const watchedSchema = {
  type: "object",
  properties: {
    space: spaceArg,
    subscription: str("Its name at Google: subscriptions/DDDD"),
    expire_time: str("When Google stops it, unless it's renewed: RFC 3339, in UTC"),
    last_event_at: optStr("When Google last sent an event for this space: RFC 3339, in UTC"),
  },
  required: ["space", "subscription", "expire_time"],
} as const;

async function requireOwnerOrApp(ctx: CallContext): Promise<void> {
  if (ctx.caller.kind === "housekeeping" || (ctx.caller.kind === "person" && (ctx.caller.app || (await ctx.owns("network"))))) return;
  throw new RefusedError("Only the owners of whoever Google Chat App is deployed for use it.");
}

const check = (value: string, re: RegExp, msg: string) => {
  if (re.test(value)) return value;
  throw new RefusedError(msg);
};
const requireSpace = (s: string) => check(s, SPACE_RE, "That isn't a space's name. A space is spaces/AAAA: google-chat-app_spaces lists the Chat app's.");
const requireMessage = (m: string) => check(m, MESSAGE_RE, "That isn't a message's name. A message is spaces/AAAA/messages/BBBB: google-chat-app_messages lists them.");
const parseThread = (t: string | undefined) => (!t ? null : check(t, THREAD_RE, "That isn't a thread's name. A thread is spaces/AAAA/threads/BBBB, from google-chat-app_messages or an event."));
const requireText = (t: string) => {
  if (t.trim() !== "") return t;
  throw new RefusedError("A message needs text: what it says, as plain text.");
};
const parseTopic = (t: string | undefined) => (!t ? null : check(t, TOPIC_RE, "A Pub/Sub topic is projects/<project>/topics/<topic>."));
const requireTopic = (config: Record<string, string>) => {
  if (config.pubsub_topic) return config.pubsub_topic;
  throw new RefusedError("Google Chat App has no Pub/Sub topic yet: configure with pubsub_topic says where Google sends a space's events.");
};
const pageLimit = (n: number | undefined) => {
  if (n === undefined) return 25;
  if (Number.isInteger(n) && n > 0) return Math.min(n, 100);
  throw new RefusedError("page_size is a whole number, 1 to 100.");
};

// --- Storage ---

function readConfig(db: ActorStorage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of db.sql.exec<{ name: string; value: string }>("select name, value from config").toArray()) out[r.name] = r.value;
  return out;
}

const formatConfig = (c: Record<string, string>) => ({ pubsub_topic: c.pubsub_topic ?? null, display_name: c.display_name ?? null, webhook_path: c.webhook_path ?? null });

function saveConfig(db: ActorStorage, values: Record<string, string | null>): void {
  for (const [k, v] of Object.entries(values)) {
    if (!v) db.sql.exec("delete from config where name = ?", k);
    else db.sql.exec("insert into config (name, value) values (?, ?) on conflict (name) do update set value = excluded.value", k, v);
  }
}

const listSubscriptions = (db: ActorStorage) =>
  db.sql
    .exec<{ space: string; name: string; expire_time: string; last_event_at: string | null }>(
      "select space, name, expire_time, last_event_at from subscriptions where name is not null order by space",
    ).toArray().map((r) => ({ space: r.space, subscription: r.name, expire_time: r.expire_time, last_event_at: r.last_event_at }));

const listSpaces = (db: ActorStorage) =>
  db.sql.exec<{ space: string }>("select space from subscriptions union select space from watchers order by space").toArray().map((r) => r.space);

function getSubscription(db: ActorStorage, space: string): WatchedRow | null {
  const r = db.sql
    .exec<{ space: string; name: string | null; expire_time: string | null; last_event_at: string | null }>(
      "select space, name, expire_time, last_event_at from subscriptions where space = ?", space,
    ).toArray()[0];
  return r ? { space: r.space, subscription: r.name, expire_time: r.expire_time, last_event_at: r.last_event_at } : null;
}

function watchRow(db: ActorStorage, space: string, owner: Subject): void {
  const now = new Date(Date.now()).toISOString();
  db.transactionSync(() => {
    db.sql.exec("insert or ignore into watchers (space, owner) values (?, ?)", space, owner);
    db.sql.exec("insert or ignore into subscriptions (space, created_at, caught_up_to) values (?, ?, ?)", space, now, now);
  });
}

const unwatchRow = (db: ActorStorage, space: string, owner: Subject) =>
  db.sql.exec("delete from watchers where space = ? and owner = ? returning 1", space, owner).toArray().length > 0;

function lookRow(db: ActorStorage, space: string): Looked {
  const watched = db.sql.exec("select 1 from watchers where space = ? limit 1", space).toArray().length > 0;
  const settled = db.sql.exec<{ settled: number }>("select settled from subscriptions where space = ?", space).toArray()[0]?.settled ?? null;
  return { watched, settled };
}

function settleRow(db: ActorStorage, space: string, seen: Looked, kept: { subscription: string; expire_time: string | null } | null): "settled" | "changed" {
  return db.transactionSync<"settled" | "changed">(() => {
    const cur = lookRow(db, space);
    if (cur.watched !== seen.watched || cur.settled !== seen.settled) return "changed";
    if (seen.watched && kept) db.sql.exec("update subscriptions set name = ?, expire_time = ?, settled = settled + 1 where space = ?", kept.subscription, kept.expire_time, space);
    else db.sql.exec("delete from subscriptions where space = ?", space);
    return "settled";
  });
}

const caughtUpTo = (db: ActorStorage, space: string) =>
  db.sql.exec<{ caught_up_to: string }>("select caught_up_to from subscriptions where space = ?", space).toArray()[0]?.caught_up_to ?? null;

function firstSeen(db: ActorStorage, id: string): boolean {
  const now = Date.now();
  if (db.sql.exec("select id from seen_events where id = ?", id).toArray().length > 0) return false;
  db.sql.exec("insert into seen_events (id, seen_at) values (?, ?)", id, now);
  db.sql.exec("delete from seen_events where seen_at < ?", now - SEEN_FOR_MS);
  db.sql.exec("delete from seen_events where id in (select id from seen_events order by seen_at desc limit -1 offset ?)", SEEN_MOST);
  return true;
}

function queueCaughtUp(db: ActorStorage, space: string, msgs: readonly EventPayload[]): boolean {
  return db.transactionSync(() => {
    const watchers = db.sql.exec<{ owner: string }>("select owner from watchers where space = ?", space).toArray().map((r) => r.owner);
    let queued = false;
    for (const msg of msgs) {
      const id = createdId(msg.message);
      if (firstSeen(db, id)) {
        const encoded = JSON.stringify(msg);
        for (const whose of watchers) {
          db.sql.exec("insert or ignore into pending_events (id, subject, event, payload) values (?, ?, ?, ?)", id, whose, "message_created", encoded);
          queued = true;
        }
      }
    }
    const row = db.sql.exec<{ caught_up_to: string }>("select caught_up_to from subscriptions where space = ?", space).toArray()[0];
    if (row) db.sql.exec("update subscriptions set caught_up_to = ? where space = ?", maxTime(row.caught_up_to, msgs.map((m) => m.create_time)), space);
    return queued;
  });
}

function queuePublished(db: ActorStorage, subscription: string, id: string, event: string, data: JsonObject): boolean {
  return db.transactionSync(() => {
    const watchers = db.sql
      .exec<{ owner: string }>("select w.owner from watchers w join subscriptions s on s.space = w.space where s.name = ? order by w.owner", subscription)
      .toArray().map((r) => r.owner);
    if (watchers.length === 0 || !firstSeen(db, id)) return false;
    db.sql.exec("update subscriptions set last_event_at = ? where name = ?", new Date(Date.now()).toISOString(), subscription);
    const encoded = JSON.stringify(data);
    for (const whose of watchers) db.sql.exec("insert or ignore into pending_events (id, subject, event, payload) values (?, ?, ?, ?)", id, whose, event, encoded);
    return true;
  });
}

function queueMention(db: ActorStorage, id: string, data: JsonObject): boolean {
  return db.transactionSync(() => {
    if (!firstSeen(db, id)) return false;
    db.sql.exec("insert or ignore into pending_events (id, subject, event, payload) values (?, ?, ?, ?)", id, "network", "mentioned", JSON.stringify(data));
    return true;
  });
}

async function drainPending(db: ActorStorage, env: Env<"EVENTS">): Promise<void> {
  for (const row of db.sql.exec<{ id: string; subject: string; event: string; payload: string }>("select id, subject, event, payload from pending_events").toArray()) {
    await env.EVENTS.emit(row.event, JSON.parse(row.payload) as JsonObject, { subject: row.subject as Subject, idempotencyKey: `${row.id}:${row.subject}` });
    db.sql.exec("delete from pending_events where id = ? and subject = ?", row.id, row.subject);
  }
}

async function scheduleRetry(db: ActorStorage): Promise<void> {
  if (db.sql.exec("select 1 from pending_events limit 1").toArray().length > 0) {
    const soon = Date.now() + RETRY_MS;
    const current = await db.getAlarm();
    if (current === null || current > soon) await db.setAlarm(soon);
  } else {
    await db.deleteAlarm();
  }
}

// --- Reconciliation ---

async function catchUp(db: ActorStorage, env: Env<"EVENTS" | "FETCH" | "ENVIRONMENT" | "DB">, config: Record<string, string>, space: string, since: string | null, pageToken?: string): Promise<void> {
  if (!since) return;
  const page = await apiMessagesSince(env, config, space, since, pageToken);
  if (queueCaughtUp(db, space, page.messages)) {
    await scheduleRetry(db);
    await drainPending(db, env);
    await scheduleRetry(db);
  }
  if (page.next_page_token) await catchUp(db, env, config, space, since, page.next_page_token);
}

async function reconcile(db: ActorStorage, env: Env<"EVENTS" | "FETCH" | "ENVIRONMENT" | "DB">, config: Record<string, string>, space: string) {
  const seen = lookRow(db, space);
  const step = nextStep(seen.watched, await apiSubscriptions(env, config, space), config.pubsub_topic ?? "", Date.now());
  for (const name of step.delete) await apiUnsubscribe(env, config, name);

  let kept: { space: string; subscription: string; expire_time: string | null } | null = null;
  if (step.then === "create") kept = await apiSubscribe(env, config, space, requireTopic(config));
  else if (step.then === "renew" && step.keep) {
    const renewed = await apiRenew(env, config, step.keep.subscription);
    kept = renewed.ok ? { space, subscription: step.keep.subscription, expire_time: renewed.expire_time } : await apiSubscribe(env, config, space, requireTopic(config));
  } else if (step.keep) kept = { space, subscription: step.keep.subscription, expire_time: step.keep.expire_time };

  if (settleRow(db, space, seen, kept) === "changed") return reconcile(db, env, config, space);
  if (kept) await catchUp(db, env, config, space, caughtUpTo(db, space));
  return kept;
}

async function renewAll(db: ActorStorage, env: Env<"EVENTS" | "FETCH" | "ENVIRONMENT" | "DB">) {
  const config = readConfig(db);
  const renewed: { space: string; subscription: string; expire_time: string; last_event_at: string | null }[] = [];
  let firstError: unknown = null;
  for (const space of listSpaces(db)) {
    try {
      const kept = await reconcile(db, env, config, space);
      if (kept) {
        const row = getSubscription(db, kept.space);
        if (row && row.subscription && row.expire_time) {
          renewed.push({ space: row.space, subscription: row.subscription, expire_time: row.expire_time, last_event_at: row.last_event_at });
        }
      }
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  if (firstError !== null) throw firstError;
  return renewed;
}

export const renew = schedule({
  cron: "*/30 * * * *",
  description: "Renews every watched space's Google Workspace Events subscription every half hour.",
  async handler(env: Env<"DB" | "EVENTS" | "FETCH" | "ENVIRONMENT">) {
    await drainPending(env.DB, env);
    await renewAll(env.DB, env);
  },
});

// --- Tools ---

export const configure = mutation({
  description:
    "Sets Google Chat App up: the Pub/Sub topic its events come to, and its name in Google Chat. The webhook_path it answers is where Google sends events, the network's address plus it: the Chat app's HTTP endpoint, and the Pub/Sub topic's push subscription",
  args: {
    type: "object",
    properties: {
      pubsub_topic: str("Where Google publishes a watched space's events: projects/<project>/topics/<topic>. Empty takes it away"),
      display_name: str("The Chat app's name, as people see it in Google Chat. Empty takes it away"),
    },
  },
  returns: { type: "object", properties: configProps, required: ["pubsub_topic", "display_name", "webhook_path"] },
  async handler(args, env: Env<"DB" | "WEBHOOKS">, ctx) {
    await requireOwnerOrApp(ctx);
    const existing = readConfig(env.DB);
    const values: Record<string, string | null> = { webhook_path: existing.webhook_path ?? webhookPath((await env.WEBHOOKS.create("events")).url) };
    if ("pubsub_topic" in args) values.pubsub_topic = parseTopic(args.pubsub_topic);
    if ("display_name" in args) values.display_name = args.display_name || null;
    saveConfig(env.DB, values);
    return formatConfig(readConfig(env.DB));
  },
});

export const status = query({
  description: "What Google Chat App is set up with, and the spaces it watches, each with when its subscription expires. It never says a key",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: { ...configProps, subscriptions: { type: "array", items: watchedSchema, description: "The spaces it watches" } },
    required: ["pubsub_topic", "display_name", "webhook_path", "subscriptions"],
  },
  async handler(_args, env: Env<"DB">, ctx) {
    await requireOwnerOrApp(ctx);
    return { ...formatConfig(readConfig(env.DB)), subscriptions: listSubscriptions(env.DB) };
  },
});

export const spaces = query({
  description: "The Google Chat spaces the Chat app is a member of, each by the name its other tools take. Where there are more, next_page_token is the next page's page_token",
  args: { type: "object", properties: { page_size: PAGE_SIZE_ARG, page_token: PAGE_TOKEN_ARG } },
  returns: spacesReturns(spaceArg),
  async handler(args, env: Env<"DB" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    return await apiSpaces(env, readConfig(env.DB), pageLimit(args.page_size), args.page_token);
  },
});

export const messages = query({
  description:
    "Recent messages in a space the Chat app is a member of, newest first, as the Chat app reads them: its public messages, each with who sent it and what it says. Where there are more, next_page_token is the next page's page_token",
  args: { type: "object", properties: { space: spaceArg, page_size: PAGE_SIZE_ARG, page_token: PAGE_TOKEN_ARG }, required: ["space"] },
  returns: MESSAGES_RETURNS,
  async handler(args, env: Env<"DB" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    return await apiMessages(env, readConfig(env.DB), requireSpace(args.space), pageLimit(args.page_size), args.page_token);
  },
});

export const send = mutation({
  description:
    "Posts a message in a space as the Chat app. In a thread with thread, or a new one. The app must be in the space. This posts a real message to real people: only what the person asked to send",
  args: {
    type: "object",
    properties: {
      space: spaceArg,
      text: str("What it says, as plain text"),
      thread: str("The thread to reply in, like spaces/AAAA/threads/BBBB, from google-chat-app_messages or an event. A new thread if left out"),
      request_id: str("Makes the send idempotent: a send again with the same request_id posts nothing and gives the message it made. Say one where the send may be tried again"),
    },
    required: ["space", "text"],
  },
  returns: {
    type: "object",
    properties: { name: messageArg, thread: optStr("The thread it's in"), text: str("What it says"), create_time: str("When it was sent: RFC 3339, in UTC") },
    required: ["name", "thread", "text", "create_time"],
  },
  async handler(args, env: Env<"DB" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    return await apiSendMessage(env, readConfig(env.DB), requireSpace(args.space), requireText(args.text), parseThread(args.thread), args.request_id);
  },
});

export const edit = mutation({
  description: "Changes what one of the Chat app's messages says. Only a message the app posted",
  args: { type: "object", properties: { message: messageArg, text: str("What it now says, as plain text") }, required: ["message", "text"] },
  returns: { type: "object", properties: { name: messageArg, text: str("What it now says") }, required: ["name", "text"] },
  async handler(args, env: Env<"DB" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    return await apiEditMessage(env, readConfig(env.DB), requireMessage(args.message), requireText(args.text));
  },
});

export const del = mutation({
  name: "delete",
  description: "Deletes one of the Chat app's messages for good. Only a message the app posted",
  args: { type: "object", properties: { message: messageArg }, required: ["message"] },
  returns: { type: "object", properties: { name: messageArg, deleted: { type: "boolean", description: "Whether Google deleted it" } }, required: ["name", "deleted"] },
  async handler(args, env: Env<"DB" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    const msg = requireMessage(args.message);
    await apiDeleteMessage(env, readConfig(env.DB), msg);
    return { name: msg, deleted: true };
  },
});

export const watch_space = mutation({
  description:
    "Watches a space the Chat app is in, for its messages and reactions, so what happens there comes to you as Google Chat App's events and hooks. Needs a Pub/Sub topic from configure, and its push subscription pointed at webhook_path. A space it already watches is renewed",
  args: { type: "object", properties: { space: spaceArg }, required: ["space"] },
  returns: {
    type: "object",
    properties: {
      space: spaceArg,
      subscription: optStr("Its name at Google: subscriptions/DDDD. Null where you stopped watching it"),
      expire_time: optStr("When Google stops it, unless it's renewed: RFC 3339, in UTC. Null where you stopped watching it"),
      last_event_at: optStr("When Google last sent an event for this space: RFC 3339, in UTC"),
    },
    required: ["space", "subscription", "expire_time"],
  },
  async handler(args, env: Env<"DB" | "EVENTS" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    const owner = ctx.subject ?? "network";
    const space = requireSpace(args.space);
    const config = readConfig(env.DB);
    requireTopic(config);
    watchRow(env.DB, space, owner);
    try {
      await reconcile(env.DB, env, config, space);
    } catch (err) {
      if (err instanceof RefusedError) {
        unwatchRow(env.DB, space, owner);
        const seen = lookRow(env.DB, space);
        if (!seen.watched) settleRow(env.DB, space, seen, null);
      }
      throw err;
    }
    return getSubscription(env.DB, space) ?? { space, subscription: null, expire_time: null, last_event_at: null };
  },
});

export const unwatch_space = mutation({
  description: "Stops a space's events coming to you, and stops watching it once nobody else has them. A space it isn't watching for you is nothing to stop",
  args: { type: "object", properties: { space: spaceArg }, required: ["space"] },
  returns: {
    type: "object",
    properties: { space: spaceArg, subscription: optStr("The subscription it watched with"), removed: { type: "boolean", description: "Whether it was watching it for you" } },
    required: ["space", "subscription", "removed"],
  },
  async handler(args, env: Env<"DB" | "EVENTS" | "FETCH" | "ENVIRONMENT">, ctx) {
    await requireOwnerOrApp(ctx);
    const space = requireSpace(args.space);
    const removed = unwatchRow(env.DB, space, ctx.subject ?? "network");
    const row = getSubscription(env.DB, space);
    if (row) await reconcile(env.DB, env, readConfig(env.DB), space);
    return { space, subscription: row?.subscription ?? null, removed };
  },
});

export const renew_subscriptions = mutation({
  description: "Renews every watched space whose subscription expires within two hours, as it's done every half hour: Google lets one last four hours at most",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { renewed: { type: "array", items: watchedSchema, description: "The subscriptions renewed" } }, required: ["renewed"] },
  async handler(_args, env: Env<"DB" | "EVENTS" | "FETCH" | "ENVIRONMENT">) {
    return { renewed: await renewAll(env.DB, env) };
  },
});

// --- Webhook ---

const jsonResponse = (status: number) => new Response("{}", { status, headers: { "content-type": "application/json" } });

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleChatEvent(db: ActorStorage, env: Env<"EVENTS">, event: Record<string, unknown>): Promise<Response> {
  const rawMessage = event.message as Record<string, unknown>;
  const message = rawMessage.space ? rawMessage : { ...rawMessage, space: event.space };
  const id = typeof message.name === "string" && message.name ? message.name : await sha256Hex(JSON.stringify(event));
  if (queueMention(db, `chat:${id}`, formatPayload({ message }) as unknown as JsonObject)) {
    await scheduleRetry(db);
    await drainPending(db, env);
    await scheduleRetry(db);
  }
  return jsonResponse(200);
}

export const events = webhook({
  name: "events",
  async handler(request, env: Env<"DB" | "EVENTS">) {
    if (request.method !== "POST") return jsonResponse(405);
    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonResponse(400);
    }
    if (!body || typeof body !== "object") return jsonResponse(400);
    const obj = body as Record<string, unknown>;

    const pubsub = obj.message as { data?: unknown; messageId?: unknown; attributes?: Record<string, unknown> } | undefined;
    if (pubsub && typeof pubsub === "object" && typeof pubsub.data === "string") {
      const parsed = parsePubSubMessage(pubsub);
      if (parsed.kind === "bad") return jsonResponse(400);
      if (parsed.kind === "ok" && parsed.subscription && queuePublished(env.DB, parsed.subscription, parsed.id, parsed.event, parsed.data)) {
        await scheduleRetry(env.DB);
        await drainPending(env.DB, env);
        await scheduleRetry(env.DB);
      }
      return jsonResponse(200);
    }
    if (obj.chat && typeof obj.chat === "object") {
      const payload = (obj.chat as { messagePayload?: { message?: unknown; space?: unknown } }).messagePayload;
      if (payload?.message && typeof payload.message === "object") return await handleChatEvent(env.DB, env, { message: payload.message, space: payload.space });
      return jsonResponse(200);
    }
    if (typeof obj.type === "string") {
      if (obj.type === "MESSAGE" && obj.message && typeof obj.message === "object") return await handleChatEvent(env.DB, env, obj);
      return jsonResponse(200);
    }
    return jsonResponse(400);
  },
});
