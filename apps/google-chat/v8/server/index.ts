// Google Chat: a person's own Chat spaces, through Google Chat's API, as them. Their Google account, signed in to
// `google-account` with the scopes this app asks, reads their spaces and messages, reacts as them, and watches a space
// with Google Workspace Events, whose events Google publishes to a Pub/Sub topic that pushes them to this app's
// webhook. Posting as the network's own Chat app is Google Chat App's.
import { Actor, defineApp, mutation, onHook, query, RefusedError, webhook, type ActorStorage, type Env, type JsonObject, type Subject } from "one";
import { googleJson } from "../../../google-account/v8/server/google.ts";
import {
  createdId, emojiText, EVENT_TYPES, extractSubscription, FILTER_SCHEMA, formatMessage, formatPayload, formatSpace,
  HAPPENED, HAPPENED_SCHEMA, maxTime, MESSAGE_RE, MESSAGES_RETURNS, nextStep, optStr, PAGE_SIZE_ARG, PAGE_TOKEN_ARG,
  parsePubSubMessage, REACTION_RE, SPACE_RE, spacesReturns, str, SUBSCRIPTION_RE, TOPIC_RE, webhookPath,
  type EventPayload, type HeldSubscription,
} from "./workspace-events.ts";

const CHAT = "https://chat.googleapis.com/v1/";
const EVENTS = "https://workspaceevents.googleapis.com/v1/";
const SCOPES = [
  "https://www.googleapis.com/auth/chat.messages.readonly",
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.messages.reactions",
] as const;

const SEEN_FOR_MS = 7 * 24 * 60 * 60 * 1000;
const SEEN_MOST = 10_000;
const EVERY_MS = 1800 * 1000;
const RETRY_MS = 30 * 1000;

interface WatchedRow { readonly space: string; readonly subscription: string; readonly account: string | null; readonly expire_time: string }
interface Looked { readonly watched: boolean; readonly account: string | null; readonly subscription: string | null; readonly settled: number | null }

export class GoogleChatActor extends Actor<Env<"APPS" | "EVENTS" | "FETCH">> {
  // Every half hour: says what's waiting to be said, then brings each space to what its person wants. One that fails
  // doesn't stop the others; the next alarm is set before the first failure is raised.
  override async alarm(): Promise<void> {
    const db = this.ctx.storage;
    let failed: unknown = null;
    try {
      await drainPending(db, this.env);
      for (const space of listSpaces(db)) {
        try {
          await reconcile(db, this.env, this.ctx.id.name, space);
        } catch (error) {
          failed ??= error;
        }
      }
    } catch (error) {
      failed ??= error;
    }
    await scheduleAlarm(db);
    if (failed !== null) throw failed;
  }
}

export const app = defineApp({
  name: "google-chat",
  title: "Google Chat",
  subtitle: "Your Chat spaces",
  about:
    "Reads your Google Chat spaces and messages, reacts as you, and watches a space you're in so its messages and reactions reach your AI and your agents. Each person's own: nobody reads through anyone else's account.",
  category: "Connectors",
  icon: "icon.png",
  database: GoogleChatActor,
  requires: { "google-account": "to read your spaces and react as you" },
  events: [
    { name: "message_created", description: "A message was posted in a space you watch.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "message_updated", description: "A message was edited in a space you watch.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "message_deleted", description: "A message was deleted in a space you watch.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "reaction_created", description: "A reaction was added to a message in a space you watch.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
    { name: "reaction_deleted", description: "A reaction was taken off a message in a space you watch.", delivery: ["poll", "webhook"], filter: FILTER_SCHEMA, payload: HAPPENED_SCHEMA },
  ],
  migrations: [
    "create table config (name text primary key, value text not null)",
    "create table subscriptions (space text primary key, name text unique, account text, expire_time text, created_at text not null, watched integer not null default 1, caught_up_to text not null, settled integer not null default 0)",
    "create table routes (subscription text primary key, owner text not null)",
    "create table seen_events (id text primary key, seen_at integer not null)",
    "create index seen_events_by_seen_at on seen_events (seen_at)",
    "create table pending_events (id text primary key, event text not null, payload text not null)",
  ],
});

export const scopes = onHook({ hook: "google-account.scopes", handler: () => [...SCOPES] });

const accountArg = str("Which of your Google accounts: its address, or a part of it only it has, as google-account_accounts lists them. The first if left out");
const spaceArg = str("The space's name, like spaces/AAAA, from google-chat_spaces or the space's link");
const messageArg = str("The message's name, like spaces/AAAA/messages/BBBB, from google-chat_messages or an event");
const subscriptionNameArg = str("Its name at Google: subscriptions/DDDD");

const subscriptionSchema = {
  type: "object",
  properties: {
    space: spaceArg,
    subscription: subscriptionNameArg,
    account: optStr("The account it watches as, as it was given. The first if null"),
    expire_time: str("When Google stops it, unless it's renewed: RFC 3339, in UTC"),
  },
  required: ["space", "subscription", "account", "expire_time"],
} as const;

const check = (value: string, re: RegExp, msg: string) => {
  if (re.test(value)) return value;
  throw new RefusedError(msg);
};
const requireSpace = (s: string) => check(s, SPACE_RE, "That isn't a space's name. A space is spaces/AAAA: google-chat_spaces lists them.");
const requireMessage = (m: string) => check(m, MESSAGE_RE, "That isn't a message's name. A message is spaces/AAAA/messages/BBBB: google-chat_messages lists them.");
const requireReaction = (r: string) => check(r, REACTION_RE, "That isn't a reaction's name. A reaction is spaces/AAAA/messages/BBBB/reactions/CCCC, from an event.");
const parseTopic = (t: string | undefined) => (!t ? null : check(t, TOPIC_RE, "A Pub/Sub topic is projects/<project>/topics/<topic>."));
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

function saveConfig(db: ActorStorage, values: Record<string, string | null>): void {
  for (const [k, v] of Object.entries(values)) {
    if (!v) db.sql.exec("delete from config where name = ?", k);
    else db.sql.exec("insert into config (name, value) values (?, ?) on conflict (name) do update set value = excluded.value", k, v);
  }
}

const listSubscriptions = (db: ActorStorage): WatchedRow[] =>
  db.sql
    .exec<{ space: string; name: string; account: string | null; expire_time: string }>(
      "select space, name, account, expire_time from subscriptions where watched = 1 and name is not null order by space",
    )
    .toArray()
    .map((r) => ({ space: r.space, subscription: r.name, account: r.account, expire_time: r.expire_time }));

const listSpaces = (db: ActorStorage): string[] =>
  db.sql.exec<{ space: string }>("select space from subscriptions order by space").toArray().map((r) => r.space);

function watchRow(db: ActorStorage, space: string, acct: string | null): void {
  const at = new Date(Date.now()).toISOString();
  db.sql.exec(
    "insert into subscriptions (space, account, created_at, caught_up_to) values (?, ?, ?, ?) on conflict (space) do update set watched = 1",
    space, acct, at, at,
  );
}

const unwatchRow = (db: ActorStorage, space: string): boolean =>
  db.sql.exec("update subscriptions set watched = 0 where space = ? and watched = 1 returning 1", space).toArray().length > 0;

function lookRow(db: ActorStorage, space: string): Looked {
  const r = db.sql
    .exec<{ watched: number; account: string | null; name: string | null; settled: number }>(
      "select watched, account, name, settled from subscriptions where space = ?", space,
    ).toArray()[0];
  return r ? { watched: r.watched === 1, account: r.account, subscription: r.name, settled: r.settled } : { watched: false, account: null, subscription: null, settled: null };
}

async function settleRow(db: ActorStorage, space: string, seen: Looked, kept: { subscription: string; expire_time: string | null } | null): Promise<"settled" | "changed"> {
  const result = db.transactionSync<"settled" | "changed">(() => {
    const cur = lookRow(db, space);
    if (cur.watched !== seen.watched || cur.account !== seen.account || cur.subscription !== seen.subscription || cur.settled !== seen.settled) return "changed";
    if (seen.watched && kept) {
      db.sql.exec("update subscriptions set name = ?, expire_time = ?, settled = settled + 1 where space = ?", kept.subscription, kept.expire_time, space);
    } else {
      db.sql.exec("delete from subscriptions where space = ?", space);
    }
    return "settled";
  });
  if (result === "settled") await scheduleAlarm(db);
  return result;
}

const caughtUpTo = (db: ActorStorage, space: string): string | null =>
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
    const row = db.sql.exec<{ caught_up_to: string }>("select caught_up_to from subscriptions where space = ? and watched = 1", space).toArray()[0];
    if (!row) return false;
    let queued = false;
    for (const msg of msgs) {
      const id = createdId(msg.message);
      if (firstSeen(db, id)) {
        db.sql.exec("insert or ignore into pending_events (id, event, payload) values (?, ?, ?)", id, "message_created", JSON.stringify(msg));
        queued = true;
      }
    }
    db.sql.exec("update subscriptions set caught_up_to = ? where space = ?", maxTime(row.caught_up_to, msgs.map((m) => m.create_time)), space);
    return queued;
  });
}

function queueDelivered(db: ActorStorage, subscription: string, id: string, event: string, data: JsonObject): boolean {
  return db.transactionSync(() => {
    if (db.sql.exec("select 1 from subscriptions where name = ? and watched = 1", subscription).toArray().length === 0) return false;
    if (!firstSeen(db, id)) return false;
    db.sql.exec("insert or ignore into pending_events (id, event, payload) values (?, ?, ?)", id, event, JSON.stringify(data));
    return true;
  });
}

async function drainPending(db: ActorStorage, env: Env<"EVENTS">): Promise<void> {
  for (const row of db.sql.exec<{ id: string; event: string; payload: string }>("select id, event, payload from pending_events").toArray()) {
    await env.EVENTS.emit(row.event, JSON.parse(row.payload) as JsonObject, { idempotencyKey: row.id });
    db.sql.exec("delete from pending_events where id = ?", row.id);
  }
}

async function scheduleAlarm(db: ActorStorage): Promise<void> {
  if (db.sql.exec("select 1 from pending_events limit 1").toArray().length > 0) {
    const soon = Date.now() + RETRY_MS;
    const current = await db.getAlarm();
    if (current === null || current > soon) await db.setAlarm(soon);
  } else if (db.sql.exec("select 1 from subscriptions limit 1").toArray().length > 0) {
    await db.setAlarm((Math.floor(Date.now() / EVERY_MS) + 1) * EVERY_MS);
  } else {
    await db.deleteAlarm();
  }
}

// --- Google API & routing ---

async function apiSubscriptions(env: Env<"FETCH">, acct: string | undefined, space: string, topic: string, pageToken?: string): Promise<HeldSubscription[]> {
  const filter = `event_types:"${EVENT_TYPES[0]}" AND target_resource="//chat.googleapis.com/${space}"`;
  const found = await googleJson<{ subscriptions?: Record<string, unknown>[]; nextPageToken?: string }>(
    env, "Google Chat", acct, "GET", `${EVENTS}subscriptions`, { query: { filter, pageToken } },
  );
  const held: HeldSubscription[] = [];
  for (const sub of found.subscriptions ?? []) {
    if ((sub.notificationEndpoint as { pubsubTopic?: unknown } | undefined)?.pubsubTopic === topic) {
      held.push({
        space,
        subscription: String(sub.name ?? ""),
        expire_time: typeof sub.expireTime === "string" ? sub.expireTime : null,
        state: typeof sub.state === "string" ? sub.state : null,
        topic,
      });
    }
  }
  if (found.nextPageToken) held.push(...(await apiSubscriptions(env, acct, space, topic, found.nextPageToken)));
  return held;
}

async function apiSubscribe(env: Env<"FETCH">, acct: string | undefined, space: string, topic: string) {
  const op = await googleJson<Record<string, unknown>>(env, "Google Chat", acct, "POST", `${EVENTS}subscriptions`, {
    json: { targetResource: `//chat.googleapis.com/${space}`, eventTypes: EVENT_TYPES, notificationEndpoint: { pubsubTopic: topic }, payloadOptions: { includeResource: true } },
  });
  const sub = extractSubscription(op);
  return { space, subscription: sub.name, expire_time: sub.expireTime };
}

async function apiRenew(env: Env<"FETCH">, acct: string | undefined, name: string) {
  const op = await googleJson<Record<string, unknown>>(env, "Google Chat", acct, "PATCH", `${EVENTS}${name}`, { query: { updateMask: "ttl" }, json: { ttl: "0s" } });
  const sub = extractSubscription(op);
  return { subscription: sub.name, expire_time: sub.expireTime };
}

async function readPubsubTopic(db: ActorStorage, env: Env<"APPS">, subject: Subject): Promise<string | null> {
  if (subject === "network") return readConfig(db).pubsub_topic ?? null;
  return (await env.APPS.call<{ pubsub_topic: string | null }>("google-chat", "status", {}, { subject: "network" })).pubsub_topic;
}

async function requireTopic(db: ActorStorage, env: Env<"APPS">, subject: Subject): Promise<string> {
  const topic = await readPubsubTopic(db, env, subject);
  if (!topic) throw new RefusedError("Watching a space isn't set up for the network yet: one of its owners calls google-chat_configure with pubsub_topic.");
  return topic;
}

async function saveRoute(db: ActorStorage, env: Env<"APPS">, subject: Subject, subscription: string, owner: Subject | null): Promise<void> {
  if (subject === "network") {
    if (!owner) db.sql.exec("delete from routes where subscription = ?", subscription);
    else db.sql.exec("insert into routes (subscription, owner) values (?, ?) on conflict (subscription) do update set owner = excluded.owner", subscription, owner);
    return;
  }
  await env.APPS.call("google-chat", "route", { subscription, for: owner }, { subject: "network" });
}

async function catchUp(db: ActorStorage, env: Env<"EVENTS" | "FETCH">, acct: string | undefined, space: string, since: string | null, pageToken?: string): Promise<void> {
  if (!since) return;
  const found = await googleJson<{ messages?: Record<string, unknown>[]; nextPageToken?: string }>(
    env, "Google Chat", acct, "GET", `${CHAT}${space}/messages`, { query: { filter: `createTime > "${since}"`, pageSize: 100, pageToken } },
  );
  if (queueCaughtUp(db, space, (found.messages ?? []).map((m) => formatPayload({ message: m })))) {
    await scheduleAlarm(db);
    await drainPending(db, env);
    await scheduleAlarm(db);
  }
  if (found.nextPageToken) await catchUp(db, env, acct, space, since, found.nextPageToken);
}

async function reconcile(db: ActorStorage, env: Env<"APPS" | "EVENTS" | "FETCH">, subject: Subject, space: string, fallbackAccount?: string | null): Promise<WatchedRow | null> {
  const seen = lookRow(db, space);
  if (seen.settled === null && fallbackAccount === undefined) return null;
  const acct = seen.settled !== null ? seen.account : (fallbackAccount ?? null);
  const acctOpt = acct ?? undefined;

  const topic = await requireTopic(db, env, subject);
  const step = nextStep(seen.watched, await apiSubscriptions(env, acctOpt, space, topic), topic, Date.now());
  for (const name of step.delete) {
    await googleJson(env, "Google Chat", acctOpt, "DELETE", `${EVENTS}${name}`, { query: { allowMissing: true } });
    await saveRoute(db, env, subject, name, null);
  }

  let kept: { space: string; subscription: string; expire_time: string | null } | null = null;
  if (step.then === "create") kept = await apiSubscribe(env, acctOpt, space, topic);
  else if (step.then === "renew" && step.keep) kept = { space, subscription: step.keep.subscription, expire_time: (await apiRenew(env, acctOpt, step.keep.subscription)).expire_time };
  else if (step.keep) kept = { space, subscription: step.keep.subscription, expire_time: step.keep.expire_time };

  if (kept) await saveRoute(db, env, subject, kept.subscription, subject);
  if (seen.subscription && seen.subscription !== kept?.subscription) await saveRoute(db, env, subject, seen.subscription, null);

  if ((await settleRow(db, space, seen, kept)) === "changed") return reconcile(db, env, subject, space, acct);
  if (kept) await catchUp(db, env, acctOpt, space, caughtUpTo(db, space));
  return kept ? { space, subscription: kept.subscription, account: acct, expire_time: kept.expire_time ?? "" } : null;
}

// --- Tools ---

export const configure = mutation({
  description:
    "Sets up where Google sends the events of the spaces people watch, for the whole network: the Pub/Sub topic. The webhook_path it answers is where that topic's push subscription sends them: the network's address plus it. For the network's owners",
  args: { type: "object", properties: { pubsub_topic: str("Where Google publishes a watched space's events: projects/<project>/topics/<topic>. Empty takes it away") } },
  returns: {
    type: "object",
    properties: {
      pubsub_topic: optStr("Where Google publishes events"),
      webhook_path: str("Where Google sends events, after the network's address: /webhooks/network/google-chat/<token>"),
    },
    required: ["pubsub_topic", "webhook_path"],
  },
  async handler(args, env: Env<"DB" | "APPS" | "WEBHOOKS">, ctx) {
    if (!(await ctx.owns("network"))) throw new RefusedError("Only the network's owners set up where Google sends Google Chat's events.");
    if (ctx.subject !== "network") {
      return await env.APPS.call<{ pubsub_topic: string | null; webhook_path: string }>("google-chat", "configure", args, { subject: "network" });
    }
    const existing = readConfig(env.DB);
    const values: Record<string, string | null> = { webhook_path: existing.webhook_path ?? webhookPath((await env.WEBHOOKS.create("events")).url) };
    if ("pubsub_topic" in args) values.pubsub_topic = parseTopic(args.pubsub_topic);
    saveConfig(env.DB, values);
    const updated = readConfig(env.DB);
    return { pubsub_topic: updated.pubsub_topic ?? null, webhook_path: updated.webhook_path };
  },
});

export const status = query({
  description: "Whether watching a space is set up for the network, and the spaces you watch, each with when its subscription expires",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      pubsub_topic: optStr("Where Google publishes events. Watching a space needs it"),
      subscriptions: { type: "array", items: subscriptionSchema, description: "The spaces you watch" },
    },
    required: ["pubsub_topic", "subscriptions"],
  },
  async handler(_args, env: Env<"DB" | "APPS">, ctx) {
    return { pubsub_topic: await readPubsubTopic(env.DB, env, ctx.subject ?? "network"), subscriptions: listSubscriptions(env.DB) };
  },
});

export const spaces = query({
  description:
    "The Google Chat spaces you're a member of, as your Google account, each by the name its other tools take: spaces and direct messages too. Where there are more, next_page_token is the next page's page_token",
  args: { type: "object", properties: { account: accountArg, page_size: PAGE_SIZE_ARG, page_token: PAGE_TOKEN_ARG } },
  returns: spacesReturns(spaceArg),
  async handler(args, env: Env<"FETCH">) {
    const found = await googleJson<{ spaces?: Record<string, unknown>[]; nextPageToken?: string }>(env, "Google Chat", args.account, "GET", `${CHAT}spaces`, {
      query: { pageSize: pageLimit(args.page_size), pageToken: args.page_token },
    });
    return { spaces: (found.spaces ?? []).map(formatSpace), next_page_token: found.nextPageToken ?? null };
  },
});

export const messages = query({
  description:
    "Recent messages in a space, newest first, as your Google account: each with who sent it and what it says. Where there are more, next_page_token is the next page's page_token",
  args: { type: "object", properties: { space: spaceArg, account: accountArg, page_size: PAGE_SIZE_ARG, page_token: PAGE_TOKEN_ARG }, required: ["space"] },
  returns: MESSAGES_RETURNS,
  async handler(args, env: Env<"FETCH">) {
    const space = requireSpace(args.space);
    const found = await googleJson<{ messages?: Record<string, unknown>[]; nextPageToken?: string }>(env, "Google Chat", args.account, "GET", `${CHAT}${space}/messages`, {
      query: { pageSize: pageLimit(args.page_size), pageToken: args.page_token, orderBy: "createTime desc" },
    });
    return { messages: (found.messages ?? []).map((m) => formatMessage(m, space)), next_page_token: found.nextPageToken ?? null };
  },
});

export const react = mutation({
  description: "Reacts to a message with an emoji as your Google account, or with reaction, takes that reaction off. A reaction's name comes from a reaction event",
  args: {
    type: "object",
    properties: {
      message: messageArg,
      emoji: str("The emoji to react with, like 👍"),
      reaction: str("The reaction to take off, like spaces/AAAA/messages/BBBB/reactions/CCCC. Give this, not emoji, to take one off"),
      account: accountArg,
    },
    required: ["message"],
  },
  returns: {
    type: "object",
    properties: {
      name: optStr("The reaction's name: the one taken off, or the one made"),
      emoji: optStr("The emoji it is"),
      removed: { type: "boolean", description: "Whether it was taken off, rather than made" },
    },
    required: ["name", "emoji", "removed"],
  },
  async handler(args, env: Env<"FETCH">) {
    if (!args.reaction) {
      if (!args.emoji) throw new RefusedError("Give emoji to react with, or reaction to take one off.");
      const added = await googleJson<{ name?: string; emoji?: unknown }>(env, "Google Chat", args.account, "POST", `${CHAT}${requireMessage(args.message)}/reactions`, {
        json: { emoji: { unicode: args.emoji } },
      });
      return { name: added.name ?? null, emoji: emojiText(added.emoji), removed: false };
    }
    const reaction = requireReaction(args.reaction);
    await googleJson(env, "Google Chat", args.account, "DELETE", `${CHAT}${reaction}`);
    return { name: reaction, emoji: args.emoji ?? null, removed: true };
  },
});

export const watch_space = mutation({
  description:
    "Watches a space as your Google account, for its messages and reactions, so what happens there comes to you as Google Chat's events. A space you already watch keeps the account it's watched as, and is renewed, or watched again where Google ended it",
  args: { type: "object", properties: { space: spaceArg, account: accountArg }, required: ["space"] },
  returns: {
    type: "object",
    properties: {
      space: spaceArg,
      subscription: optStr("Its name at Google: subscriptions/DDDD. Null where you stopped watching it as this watched it"),
      account: optStr("The account it watches as, as it was given. The first if null"),
      expire_time: optStr("When Google stops it, unless it's renewed: RFC 3339, in UTC. Null where you stopped watching it"),
    },
    required: ["space", "subscription", "account", "expire_time"],
  },
  async handler(args, env: Env<"DB" | "APPS" | "EVENTS" | "FETCH">, ctx) {
    const subject = ctx.subject ?? "network";
    const space = requireSpace(args.space);
    await requireTopic(env.DB, env, subject);
    watchRow(env.DB, space, args.account ?? null);
    await scheduleAlarm(env.DB);
    try {
      return (await reconcile(env.DB, env, subject, space)) ?? { space, subscription: null, account: args.account ?? null, expire_time: null };
    } catch (err) {
      if (err instanceof RefusedError) {
        unwatchRow(env.DB, space);
        const seen = lookRow(env.DB, space);
        if (seen.settled !== null && !seen.watched) await settleRow(env.DB, space, seen, null);
      }
      throw err;
    }
  },
});

export const unwatch_space = mutation({
  description: "Stops watching a space, and its events. A space you aren't watching is nothing to stop",
  args: { type: "object", properties: { space: spaceArg }, required: ["space"] },
  returns: {
    type: "object",
    properties: {
      space: spaceArg,
      subscription: optStr("The subscription it stopped"),
      removed: { type: "boolean", description: "Whether you were watching it" },
    },
    required: ["space", "subscription", "removed"],
  },
  async handler(args, env: Env<"DB" | "APPS" | "EVENTS" | "FETCH">, ctx) {
    const space = requireSpace(args.space);
    const removed = unwatchRow(env.DB, space);
    const seen = lookRow(env.DB, space);
    if (seen.settled !== null) await reconcile(env.DB, env, ctx.subject ?? "network", space);
    return { space, subscription: seen.subscription, removed };
  },
});

export const renew_subscriptions = mutation({
  description:
    "Renews each space you watch whose subscription expires within two hours, or makes it again where Google ended it and says the messages posted meanwhile, as it's done every half hour: Google lets one last four hours at most",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: { renewed: { type: "array", items: subscriptionSchema, description: "The subscriptions renewed" } },
    required: ["renewed"],
  },
  async handler(_args, env: Env<"DB" | "APPS" | "EVENTS" | "FETCH">, ctx) {
    const subject = ctx.subject ?? "network";
    const renewed: WatchedRow[] = [];
    let firstError: unknown = null;
    for (const space of listSpaces(env.DB)) {
      try {
        const kept = await reconcile(env.DB, env, subject, space);
        if (kept) renewed.push(kept);
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
    if (firstError !== null) throw firstError;
    return { renewed };
  },
});

export const route = mutation({
  internal: true,
  description: "Google Chat's own, which only it calls: keeps whose a Workspace Events subscription is, or forgets it",
  args: { type: "object", properties: { subscription: subscriptionNameArg, for: optStr("Whose it is: users/<name>. Null forgets it") }, required: ["subscription", "for"] },
  handler(args, env: Env<"DB">) {
    check(args.subscription, SUBSCRIPTION_RE, "That isn't a subscription's name.");
    if (!args.for) env.DB.sql.exec("delete from routes where subscription = ?", args.subscription);
    else env.DB.sql.exec("insert into routes (subscription, owner) values (?, ?) on conflict (subscription) do update set owner = excluded.owner", args.subscription, args.for);
    return {};
  },
});

export const deliver = mutation({
  internal: true,
  description: "Google Chat's own, which only it calls: says what happened in a watched space, for the person who watches it",
  args: {
    type: "object",
    properties: {
      event: str("The event: message_created, reaction_deleted and the others"),
      data: HAPPENED_SCHEMA,
      id: str("What it's known by, to say it once"),
      subscription: subscriptionNameArg,
    },
    required: ["event", "data", "id", "subscription"],
  },
  async handler(args, env: Env<"DB" | "EVENTS">) {
    if (!Object.values(HAPPENED).includes(args.event)) throw new RefusedError(`Google Chat has no event ${args.event}.`);
    if (queueDelivered(env.DB, args.subscription, args.id, args.event, args.data)) {
      await scheduleAlarm(env.DB);
      await drainPending(env.DB, env);
      await scheduleAlarm(env.DB);
    }
    return {};
  },
});

const jsonResponse = (status: number) => new Response("{}", { status, headers: { "content-type": "application/json" } });

export const events = webhook({
  name: "events",
  async handler(request, env: Env<"DB" | "APPS">) {
    if (request.method !== "POST") return jsonResponse(405);
    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      return jsonResponse(400);
    }
    const msg = (body as { message?: { data?: unknown; messageId?: unknown; attributes?: Record<string, unknown> } })?.message;
    if (!msg) return jsonResponse(400);
    const parsed = parsePubSubMessage(msg);
    if (parsed.kind === "bad") return jsonResponse(400);
    if (parsed.kind === "ok" && parsed.subscription) {
      const owner = env.DB.sql.exec<{ owner: string }>("select owner from routes where subscription = ?", parsed.subscription).toArray()[0]?.owner;
      if (owner) {
        await env.APPS.call("google-chat", "deliver", { event: parsed.event, data: parsed.data, id: parsed.id, subscription: parsed.subscription }, { subject: owner as Subject });
      }
    }
    return jsonResponse(200);
  },
});
