// What happens in an app, as MCP's extension `io.modelcontextprotocol/events` has it (SEP-3415), on Workers: what an app
// says happened (`env.EVENTS.emit`), who follows it by polling or by being sent each one at an address (a webhook,
// signed as Standard Webhooks says), and what each app that hooks into it (`onEvent`) is still to be told. Each app and
// subject has its own, in an Actor of its own (`events/<subject>` of the app), a Durable Object whose SQLite is
// the database `core/runtime/src/serve/events.rs` kept in the bucket, which `data move` copies byte for byte.
//
// What happened, who subscribed and what's still to be sent are kept in one transaction: a transactional outbox, so
// a Worker that stops after an event, or a hook that raises, loses none. The last 1,000 events of the last seven days
// are kept; a client reads them from a cursor, `ev_<n>`, which only moves forward, and is told when events since have
// gone (`truncated`). Each is told or sent once the transaction is done, by the call that emitted it but not waited
// for; what's still due, because it failed or the object stopped first, is the Actor's alarm to try again: 1, 5 and 30
// minutes on, and every 30 minutes after for a hook while its event is kept, at most four more times for a webhook.
// It's delivered at least once, with the same `webhook-id` for each try of one delivery.
//
// Everything outside this object (an app's hook, a receiver's address) is asked through `Host`, so a check runs it
// against a fake one.

export const EXTENSION = "io.modelcontextprotocol/events";

/** What's kept of what happened for each app and subject: the last of these, of those this long, in milliseconds. */
const MOST = 1_000;
export const KEPT = 7 * 24 * 3_600_000;
/** How many events a poll gives at most where it doesn't say. */
const PAGE = 100;
/** How long a client waits before it polls again (`nextPollMs`), which devices do (`core/client/src/events.rs`). */
const POLL = 30_000;
/** How long a subscription lasts where it doesn't say and at most, and how long a secret it had before is kept beside the new one, in milliseconds. */
const TTL = 3_600_000;
const TTL_MOST = 24 * 3_600_000;
const ROTATED = 300_000;
/** How long a try that failed waits before the next, in seconds, each time. */
const WAITS = [60, 300, 1_800];
/** How long what's being told or sent is left to whoever is telling or sending it, in seconds, before the alarm has it done again. */
const CLAIMED = 60;
/** How long a receiver has to answer a delivery, in milliseconds. */
const TIMEOUT = 5_000;

/** The Actor's tables, in the order they're made: how many ran is in `migrations_ran`, as `facet.dynamic.js` counts an app's. */
export const SCHEMA = [
  "create table events_log (seq integer primary key, at integer not null, name text not null, occurrence text not null, key text unique)",
  "create table events_subscriptions (id text primary key, actor text, name text not null, url text not null, secret text not null, previous_secret text, previous_until integer, arguments text not null, expires_at integer, cursor integer not null, active integer not null, last_delivery_at integer, last_error text, failed_since integer)",
  "create table events_outbox (id text primary key, subscription text not null, body text not null, tries integer not null, at integer not null)",
  "create table events_hooks (seq integer not null, app text not null, export text not null, name text not null, data text not null, caller text not null, subject text not null, tries integer not null, at integer not null, primary key (seq, app, export))",
];

/** A JSON-RPC error's code and message, as a server answers it; `NOT_FOUND` is what's asked for not being there. */
export class Failed extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
export const NOT_FOUND = -32000;
const bad = (why: string) => new Failed(-32602, why);

/** Whoever a call is for and by: `actor` (a person or link), `subject` (`users/<name>`, `groups/<name>` or `network`), and the caller's record. */
export type Who = { actor: string | null; subject: string | null; caller: unknown };

/** What the object asks of the world outside it. */
export interface Host {
  storage: DurableObjectStorage;
  /** Tells the app `app` that hooks into an event: its export `export` with `data`, for `subject`, as `caller`. Answers `false` where the app no longer hooks into `event` (it's let go), and throws why it failed. */
  invoke(call: { app: string; export: string; event: string; args: unknown; subject: string | null; caller: unknown }): Promise<boolean>;
  fetch(request: Request): Promise<Response>;
}

type Row = Record<string, SqlStorageValue>;
type Json = Record<string, any>;

const given = (value: unknown) => {
  const text = JSON.stringify(value) ?? "undefined";
  return [...text].length > 40 ? `${[...text].slice(0, 40).join("")}…` : text;
};

const random = (bytes = 12) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const iso = (ms: number) => new Date(ms).toISOString();
const cursor = (seq: number) => `ev_${seq}`;

/** How long a try that failed waits before the next, in seconds, after `tries` of them. */
export const wait = (tries: number) => WAITS[Math.min(tries, WAITS.length - 1)]!;
/** What a webhook does after a try that failed, `tries` of which there already were: the seconds to the next, or none where its tries are over. */
export const retry = (tries: number): number | undefined => WAITS[tries];
/** When the alarm next rings, in seconds: the first due, and never sooner than what's due now is left to whoever took it. */
export const alarmAt = (next: number | null, now: number) => (next === null ? null : Math.max(next, now + CLAIMED));
/** Whether some of what happened after the cursor `from` has gone: it's older than the oldest that's kept. */
export function truncated(from: number | null, head: number, oldest: number | null) {
  if (from === null) return false;
  return oldest === null ? from < head : from < oldest - 1;
}

/** Whether what happened is what a subscription's arguments filter by: each of them, by its name, is what happened's. */
export function matches(args: Json, data: Json | null) {
  const entries = Object.entries(args);
  if (entries.length === 0) return true;
  return entries.every(([name, value]) => data !== null && JSON.stringify(data[name]) === JSON.stringify(value) && name in data);
}

function cursorOf(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === "string" ? /^ev_(\d+)$/.exec(value) : null;
  if (!text) throw bad(`A cursor is one this server gave, as ev_12, and ${given(value)} isn't one.`);
  return Number(text[1]);
}

function argumentsOf(value: unknown): Json {
  if (value === undefined || value === null) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value as Json;
  throw bad(`An event's arguments are a map of what it's filtered by, and this is ${given(value)}.`);
}

function named(value: unknown): string {
  if (typeof value === "string" && value !== "") return value;
  throw bad(`An event is named <app>.<event>, as events/list gives it, and this is ${given(value)}.`);
}

function urlOf(delivery: Json): string {
  if (typeof delivery?.url === "string") return delivery.url;
  throw bad(`A delivery says the url it's sent to, at least: %{url: "https://…"}, and this is ${given(delivery)}.`);
}

const deliveryOf = (event: Json): string[] => (Array.isArray(event.delivery) ? event.delivery.filter((m: unknown) => typeof m === "string") : ["poll", "webhook"]);

/** A subscription's id: the same for the same subscriber, address, event and filter, on any server that speaks this. */
async function id(actor: string, subject: string, url: string, name: string, args: Json) {
  const canonical = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)])) : value;
  const key = JSON.stringify([actor, subject, url, name, canonical(args)]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  return `sub_${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16)}`;
}

/**
 * What an event is as it's kept and as a client is told it: its id, which names its app and whoever it happened for,
 * so `find` finds it by its id alone, its name, when, what happened and its cursor, and in `_meta` where it happened
 * and who it was by, where its declaration names the payload's fields that say so.
 */
function occurrence(app: string, name: string, event: Json, subject: string, data: Json, seq: number) {
  const said = (key: string) => (typeof event[key] === "string" ? (data[event[key]] ?? null) : null);
  return {
    eventId: `evt_${app}_${subject}_${random(12)}`,
    name,
    timestamp: new Date().toISOString().replace("Z", "000Z"),
    data,
    cursor: cursor(seq),
    _meta: { place: said("place"), author: said("author") },
  };
}

/**
 * The ranges no stranger's server is in, which an address in the subscription must not be: this machine, private
 * networks, carrier-grade NAT, link-local, benchmarking, documentation, multicast and reserved addresses, as IANA's
 * special-purpose registries list them. Only an address written as one is checked here: a name is resolved by Cloudflare,
 * whose `fetch` reaches nothing but the public internet.
 */
const V4: [number, number][] = [
  [0x0000_0000, 8],
  [0x0a00_0000, 8],
  [0x6440_0000, 10],
  [0x7f00_0000, 8],
  [0xa9fe_0000, 16],
  [0xac10_0000, 12],
  [0xc000_0000, 24],
  [0xc000_0200, 24],
  [0xc058_6300, 24],
  [0xc0a8_0000, 16],
  [0xc612_0000, 15],
  [0xc633_6400, 24],
  [0xcb00_7100, 24],
  [0xe000_0000, 3],
];
function publicV4(parts: number[]) {
  const n = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
  return n < 0xf000_0000 && !V4.some(([net, bits]) => n >>> (32 - bits) === net >>> (32 - bits));
}
function publicHost(host: string) {
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) return publicV4(v4.slice(1).map(Number));
  // An IPv6 literal: none of the ranges Cloudflare reaches is written as one a person would subscribe with.
  return !host.startsWith("[");
}

/** The secret is Standard Webhooks': the prefix `whsec_` and the key in base64, 24 to 64 bytes of it. */
function secretKey(secret: string): Uint8Array | null {
  if (!secret.startsWith("whsec_")) return null;
  try {
    const key = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
    return key.length >= 24 && key.length <= 64 ? key : null;
  } catch {
    return null;
  }
}

/** The signature of `body`, sent as `id` at `timestamp`: `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">` with each secret, space-delimited. */
export async function signature(secrets: string[], webhookId: string, timestamp: string, body: string) {
  const signed = new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`);
  const out: string[] = [];
  for (const secret of secrets) {
    const key = secretKey(secret);
    if (!key) continue;
    const imported = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    out.push(`v1,${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", imported, signed))))}`);
  }
  return out.join(" ");
}

/** Whether `url` is an address an event is sent to: https. */
function address(url: string) {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {}
  if (parsed?.protocol === "https:" && parsed.hostname !== "" && publicHost(parsed.hostname)) return;
  throw bad(`A subscription's delivery.url is an https address, whose receiver checks each delivery's signature, and ${given(url)} isn't one`);
}

/** One app's events for one subject. */
export class Events {
  constructor(private host: Host) {
    const { sql } = host.storage;
    sql.exec("create table if not exists migrations_ran (ran integer not null)");
    const ran = Number(sql.exec("select ran from migrations_ran").toArray()[0]?.ran ?? 0);
    if (ran < SCHEMA.length) {
      host.storage.transactionSync(() => {
        for (const statement of SCHEMA.slice(ran)) sql.exec(statement);
        sql.exec("delete from migrations_ran");
        sql.exec("insert into migrations_ran values (?)", SCHEMA.length);
      });
    }
  }

  #exec(query: string, ...params: SqlStorageValue[]): Row[] {
    return this.host.storage.sql.exec(query, ...params).toArray();
  }

  /** Sets the alarm for the first hook or delivery that's due, or takes it away where there's none (`alarmAt`). */
  async #alarmed() {
    const next = this.#exec("select min(at) as next from (select min(at) as at from events_outbox union all select min(at) from events_hooks)")[0]!.next;
    const due = alarmAt(next === null ? null : Number(next), Math.floor(Date.now() / 1000));
    if (due === null) await this.host.storage.deleteAlarm();
    else await this.host.storage.setAlarm(due * 1000);
  }

  /**
   * `env.EVENTS.emit`: says `event` happened in `app` with `data`, as the declaration `declared` says it, for `who`: kept,
   * and told to each app in `hooks` (`[app, export]`) and sent to each webhook subscribed, once it's kept, with nobody
   * waiting. An event said again with the `key` it was said with is the one already kept, which a retry of its app's own
   * outbox (Google Chat's) relies on. Answers whether it was kept, and what's to be told: `delivering` runs it.
   */
  async emit(call: { app: string; event: string; data: Json; key?: string | null; declared: Json; hooks: [string, string][]; who: Who }): Promise<{ kept: boolean; delivering?: Promise<void> }> {
    const { app, event, data, key, declared, hooks, who } = call;
    const name = `${app}.${event}`;
    const subject = who.subject ?? "network";
    const caller = JSON.stringify(who.caller ?? null);
    const kept = this.host.storage.transactionSync(() => {
      const at = Date.now();
      if (key && this.#exec("select 1 from events_log where key = ?", key).length > 0) return false;
      const seq = Number(this.#exec("select coalesce(max(seq), 0) + 1 as seq from events_log")[0]!.seq);
      const body = JSON.stringify(occurrence(app, name, declared, subject, data, seq));
      this.#exec("insert into events_log (seq, at, name, occurrence, key) values (?, ?, ?, ?, ?)", seq, at, name, body, key ?? null);
      this.#exec("delete from events_log where seq <= ? or at < ?", seq - MOST, at - KEPT);
      this.#exec("delete from events_subscriptions where expires_at <= ?", at);
      for (const sub of this.#exec("select * from events_subscriptions where name = ?", name)) {
        if (matches(JSON.parse(String(sub.arguments ?? "{}")), data)) {
          this.#exec("insert into events_outbox (id, subscription, body, tries, at) values (?, ?, ?, 0, ?)", `msg_${random(12)}`, String(sub.id), body, Math.floor(at / 1000));
        }
      }
      for (const [to, exported] of hooks) {
        this.#exec("insert into events_hooks (seq, app, export, name, data, caller, subject, tries, at) values (?, ?, ?, ?, ?, ?, ?, 0, ?)", seq, to, exported, name, JSON.stringify(data), caller, subject, Math.floor(at / 1000));
      }
      return true;
    });
    await this.#alarmed();
    return kept ? { kept, delivering: this.redeliver() } : { kept };
  }

  /**
   * Tells each app that hooks into them the events kept for it that are due, and sends each webhook delivery that's due,
   * and sets the alarm for the next. What's told or sent goes once it's answered; what's due is first left to this for a
   * while, so another try doesn't take it meanwhile, and is done again then where this stops first. A hook whose event
   * is no longer kept is let go.
   */
  async redeliver(): Promise<void> {
    const at = Math.floor(Date.now() / 1000);
    const [gone, hooks, due] = this.host.storage.transactionSync(() => {
      const gone = this.#exec("delete from events_hooks where tries > 0 and seq not in (select seq from events_log) returning app, name, seq");
      const hooks = this.#exec("select * from events_hooks where at <= ? order by seq", at);
      this.#exec("update events_hooks set at = ? where at <= ?", at + CLAIMED, at);
      this.#exec("delete from events_outbox where subscription not in (select id from events_subscriptions)");
      const due = this.#exec("select o.id as delivery, o.body, o.tries, s.* from events_outbox o join events_subscriptions s on s.id = o.subscription where o.at <= ?", at);
      this.#exec("update events_outbox set at = ? where at <= ?", at + CLAIMED, at);
      return [gone, hooks, due] as const;
    });
    await this.#alarmed();
    for (const hook of gone) console.log(`${hook.app} was never told ${hook.name} (ev_${hook.seq}), which is no longer kept: its hook raised each time`);
    const told = await Promise.all(hooks.map(async (hook) => [hook, await this.#told(hook)] as const));
    const sent = await Promise.all(due.map(async (delivery) => [delivery, await this.#send(delivery)] as const));
    if (told.length === 0 && sent.length === 0) return;
    for (const [hook, outcome] of told) {
      if (outcome !== null) console.log(`${hook.app} raised at ${hook.name} (ev_${hook.seq}), and is told it again in ${wait(Number(hook.tries))} s: ${outcome}`);
    }
    this.host.storage.transactionSync(() => {
      for (const [hook, outcome] of told) {
        if (outcome === null) this.#exec("delete from events_hooks where seq = ? and app = ? and export = ?", hook.seq!, hook.app!, hook.export!);
        else this.#exec("update events_hooks set tries = tries + 1, at = ? where seq = ? and app = ? and export = ?", at + wait(Number(hook.tries)), hook.seq!, hook.app!, hook.export!);
      }
      for (const [delivery, outcome] of sent) {
        if (outcome === null) {
          this.#exec("delete from events_outbox where id = ?", delivery.delivery!);
          this.#exec("update events_subscriptions set active = 1, last_delivery_at = ?, last_error = null, failed_since = null where id = ? and (active = 0 or last_error is not null or last_delivery_at is null)", Date.now(), delivery.id!);
        } else {
          const next = retry(Number(delivery.tries));
          if (next === undefined) this.#exec("delete from events_outbox where id = ?", delivery.delivery!);
          else this.#exec("update events_outbox set tries = tries + 1, at = ? where id = ?", at + next, delivery.delivery!);
          this.#exec("update events_subscriptions set last_error = ?, failed_since = coalesce(failed_since, ?) where id = ? and (last_error is null or last_error != ?)", outcome, Date.now(), delivery.id!, outcome);
        }
      }
    });
    await this.#alarmed();
  }

  /** Tells an app that hooks into an event: `null` where it answered, or is no longer hooking into it, and otherwise why not. */
  async #told(hook: Row): Promise<string | null> {
    try {
      await this.host.invoke({ app: String(hook.app), export: String(hook.export), event: String(hook.name), args: JSON.parse(String(hook.data)), subject: String(hook.subject), caller: JSON.parse(String(hook.caller)) });
      return null;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      try {
        const said = JSON.parse(text);
        return typeof said?.message === "string" ? said.message : text;
      } catch {
        return text;
      }
    }
  }

  /** Sends `body` as the message `delivery` to the subscription's address, once: `null` where the receiver answered 2xx. Redirects aren't followed, so an answer can't lead one out of it. */
  async #send(delivery: Row): Promise<string | null> {
    try {
      const url = String(delivery.url);
      address(url);
      const webhookId = String(delivery.delivery);
      const body = String(delivery.body);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const secrets = [String(delivery.secret)];
      if (delivery.previous_secret !== null && delivery.previous_until !== null && Number(delivery.previous_until) > Date.now()) secrets.push(String(delivery.previous_secret));
      const answered = await this.host.fetch(
        new Request(url, {
          method: "POST",
          redirect: "manual",
          signal: AbortSignal.timeout(TIMEOUT),
          headers: {
            "content-type": "application/json",
            "webhook-id": webhookId,
            "webhook-timestamp": timestamp,
            "webhook-signature": await signature(secrets, webhookId, timestamp, body),
            "x-mcp-subscription-id": String(delivery.id),
          },
          body,
        }),
      );
      return answered.status >= 200 && answered.status <= 299 ? null : `it answered ${answered.status}`;
    } catch (error) {
      return error instanceof Failed ? error.message : error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * `events/poll`: what happened since a client's cursor. With no cursor, nothing is given and the cursor is now, so a
   * client begins at what happened next. `maxAgeMs` leaves out what's older, `maxEvents` is how many at most are given
   * (100, and 1,000 at most), and `arguments` filters them, as a subscription's do.
   */
  poll(params: Json): Json {
    const name = named(params.name);
    const args = argumentsOf(params.arguments);
    const from = cursorOf(params.cursor);
    const max = params.maxAgeMs;
    if (max !== undefined && max !== null && !(Number.isInteger(max) && max >= 0 && max <= KEPT)) throw bad(`maxAgeMs is how long ago events may be, up to ${KEPT}, and this is ${given(max)}.`);
    const age = max ?? KEPT;
    const events = params.maxEvents;
    if (events !== undefined && events !== null && !(Number.isInteger(events) && events >= 1 && events <= MOST)) throw bad(`maxEvents is how many events at most, at most ${MOST}, and this is ${given(events)}.`);
    const most = events ?? PAGE;
    const since = Date.now() - age;
    const ends = this.#exec("select coalesce(max(seq), 0) as head, min(seq) as oldest from events_log")[0]!;
    const head = Number(ends.head);
    const oldest = ends.oldest === null ? null : Number(ends.oldest);
    const rows = from === null ? [] : this.#exec("select seq, occurrence from events_log where seq > ? and at >= ? and name = ? order by seq", from, since, name);
    const matched = rows.map((r) => ({ seq: Number(r.seq), occurrence: JSON.parse(String(r.occurrence)) as Json })).filter((o) => matches(args, o.occurrence.data));
    // The cursor is after what's given, or after everything that's there where nothing more matches.
    const more = matched.length > most;
    const given_ = matched.slice(0, most);
    const last = more ? (given_.at(-1)?.seq ?? head) : head;
    return { resultType: "complete", events: given_.map((o) => o.occurrence), cursor: cursor(last), truncated: truncated(from, head, oldest), hasMore: more, nextPollMs: more ? 0 : POLL };
  }

  /**
   * `events/subscribe`: has each event sent to an address, a webhook (`delivery: { mode: "webhook", url, secret }`),
   * for `ttlMs`: an hour, and 24 hours at most, or null for until it's unsubscribed. The same subscription asked
   * again is the same one, keeping its place and what its deliveries have been like.
   */
  async subscribe(params: Json, declared: Json, who: Who): Promise<Json> {
    const name = named(params.name);
    const delivery = params.delivery;
    if (delivery?.mode !== "webhook") {
      const mode = delivery !== null && typeof delivery === "object" ? delivery.mode : delivery;
      throw bad(`An event is subscribed to with delivery: %{mode: "webhook", url: "https://…", secret: "whsec_…"}, and this says ${given(mode)}. Polling needs no subscription: events/poll reads what happened.`);
    }
    const url = urlOf(delivery);
    address(url);
    const secret = typeof delivery.secret === "string" ? delivery.secret : "";
    if (!secretKey(secret)) throw bad("A delivery's secret is whsec_ and the key in base64, as Standard Webhooks has it, 24 to 64 bytes of it: a receiver checks each delivery's signature with it.");
    if (!deliveryOf(declared).includes("webhook")) throw bad('That event is polled only: its declaration says delivery: ["poll"].');
    let ttl: number | null;
    if (!("ttlMs" in params)) ttl = TTL;
    else if (params.ttlMs === null) ttl = null;
    else if (Number.isInteger(params.ttlMs) && params.ttlMs > 0 && params.ttlMs <= TTL_MOST) ttl = params.ttlMs;
    else throw bad(`A subscription lasts ttlMs milliseconds, at most ${TTL_MOST}, or null for until it's unsubscribed, and this is ${given(params.ttlMs)}.`);
    const args = argumentsOf(params.arguments);
    const from = cursorOf(params.cursor);
    const actor = who.actor ?? "";
    const subject = who.subject ?? "network";
    const sub = await id(actor, subject, url, name, args);
    const kept = this.host.storage.transactionSync(() => {
      const at = Date.now();
      const expires = ttl === null ? null : at + ttl;
      const ends = this.#exec("select coalesce(max(seq), 0) as head, min(seq) as oldest from events_log")[0]!;
      const head = Number(ends.head);
      const oldest = ends.oldest === null ? null : Number(ends.oldest);
      const live = this.#exec("select * from events_subscriptions where id = ? and (expires_at is null or expires_at > ?)", sub, at)[0];
      // A secret that changed is kept beside the one before for five minutes, so what's sent while the receiver moves to
      // the new one is taken with either.
      const [previous, until] = !live ? [null, null] : live.secret === secret ? [live.previous_secret ?? null, live.previous_until ?? null] : [live.secret!, at + ROTATED];
      const was = (key: string) => live?.[key] ?? null;
      const place = from ?? (live ? Number(live.cursor) : head);
      const active = live ? live.active! : 1;
      this.#exec(
        "insert or replace into events_subscriptions (id, actor, name, url, secret, previous_secret, previous_until, arguments, expires_at, cursor, active, last_delivery_at, last_error, failed_since) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        sub, actor, name, url, secret, previous, until, JSON.stringify(args), expires, place, active, was("last_delivery_at"), was("last_error"), was("failed_since"),
      );
      return { expires, place, head, oldest, active, last_delivery_at: was("last_delivery_at"), last_error: was("last_error"), failed_since: was("failed_since") };
    });
    const at = (ms: SqlStorageValue) => (ms === null ? null : iso(Number(ms)));
    return {
      resultType: "complete",
      id: sub,
      refreshBefore: at(kept.expires),
      cursor: cursor(kept.place),
      truncated: truncated(kept.place, kept.head, kept.oldest),
      deliveryStatus: { active: kept.active === 1, lastDeliveryAt: at(kept.last_delivery_at), lastError: kept.last_error, failedSince: at(kept.failed_since) },
    };
  }

  /** `events/unsubscribe`: stops sending the address a client gave what `name` says happened. */
  async unsubscribe(params: Json, who: Who): Promise<Json> {
    const name = named(params.name);
    const url = urlOf(params.delivery);
    const args = argumentsOf(params.arguments);
    const sub = await id(who.actor ?? "", who.subject ?? "network", url, name, args);
    this.host.storage.transactionSync(() => {
      this.#exec("delete from events_subscriptions where id = ?", sub);
      this.#exec("delete from events_outbox where subscription = ?", sub);
    });
    return { resultType: "complete" };
  }

  /** The event whose id is `eventId`, as it was kept, or none. */
  find(eventId: string): Json | null {
    const row = this.#exec("select occurrence from events_log where json_extract(occurrence, '$.eventId') = ?", eventId)[0];
    return row ? JSON.parse(String(row.occurrence)) : null;
  }

  /** The webhooks subscribed to `names` that are active and haven't ended, which the edge is told for the network's alerts. */
  subscribers(names: string[]): Json[] {
    const marks = names.map(() => "?").join(", ");
    return this.#exec(`select id, url, secret, name, arguments, expires_at from events_subscriptions where name in (${marks}) and active = 1 and (expires_at is null or expires_at > ?)`, ...names, Date.now()).map((row) => ({
      id: row.id,
      url: row.url,
      secret: row.secret,
      name: row.name,
      arguments: JSON.parse(String(row.arguments ?? "{}")),
      expires: row.expires_at,
    }));
  }
}
