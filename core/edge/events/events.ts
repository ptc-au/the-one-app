// What happens in an app, as MCP's extension `io.modelcontextprotocol/events` has it (SEP-3415), on Workers: what an app
// says happened (`env.EVENTS.emit`), who follows it by polling, and what each app that hooks into it (`onEvent`) is
// still to be told. Each app and
// subject has its own, in an Actor of its own (`events/<subject>` of the app), a Durable Object whose SQLite is
// the database `core/runtime/src/serve/events.rs` kept in the bucket, which `data move` copies byte for byte.
//
// What happened and what's still to be told are kept in one transaction: a transactional outbox, so a Worker that
// stops after an event, or a hook that raises, loses none. The last 1,000 events of the last seven days are kept; a
// client reads them from a cursor, `ev_<n>`, which only moves forward, and is told when events since have gone
// (`truncated`). Each hook is told once the transaction is done, by the call that emitted it but not waited for;
// what's still due, because it failed or the object stopped first, is the Actor's alarm to try again: 1, 5 and 30
// minutes on, and every 30 minutes after while its event is kept.
//
// Everything outside this object (an app's hook) is asked through `Host`, so a check runs it against a fake one.

export const EXTENSION = "io.modelcontextprotocol/events";

/** What's kept of what happened for each app and subject: the last of these, of those this long, in milliseconds. */
const MOST = 1_000;
export const KEPT = 7 * 24 * 3_600_000;
/** How many events a poll gives at most where it doesn't say. */
const PAGE = 100;
/** How long a client waits before it polls again (`nextPollMs`), which devices do (`core/client/src/events.rs`). */
const POLL = 30_000;
/** How long a try that failed waits before the next, in seconds, each time. */
const WAITS = [60, 300, 1_800];
/** How long what's being told is left to whoever is telling it, in seconds, before the alarm has it done again. */
const CLAIMED = 60;

/** The Actor's tables, in the order they're made (the two dropped last were outgoing webhooks', deleted for none being used): how many ran is in `migrations_ran`, as `facet.dynamic.js` counts an app's. */
export const SCHEMA = [
  "create table events_log (seq integer primary key, at integer not null, name text not null, occurrence text not null, key text unique)",
  "create table events_subscriptions (id text primary key, actor text, name text not null, url text not null, secret text not null, previous_secret text, previous_until integer, arguments text not null, expires_at integer, cursor integer not null, active integer not null, last_delivery_at integer, last_error text, failed_since integer)",
  "create table events_outbox (id text primary key, subscription text not null, body text not null, tries integer not null, at integer not null)",
  "create table events_hooks (seq integer not null, app text not null, export text not null, name text not null, data text not null, caller text not null, subject text not null, tries integer not null, at integer not null, primary key (seq, app, export))",
  "drop table events_subscriptions",
  "drop table events_outbox",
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
}

type Row = Record<string, SqlStorageValue>;
type Json = Record<string, any>;

const given = (value: unknown) => {
  const text = JSON.stringify(value) ?? "undefined";
  return [...text].length > 40 ? `${[...text].slice(0, 40).join("")}…` : text;
};

const random = (bytes = 12) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const cursor = (seq: number) => `ev_${seq}`;

/** How long a try that failed waits before the next, in seconds, after `tries` of them. */
export const wait = (tries: number) => WAITS[Math.min(tries, WAITS.length - 1)]!;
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

  /** Sets the alarm for the first hook that's due, or takes it away where there's none (`alarmAt`). */
  async #alarmed() {
    const next = this.#exec("select min(at) as next from events_hooks")[0]!.next;
    const due = alarmAt(next === null ? null : Number(next), Math.floor(Date.now() / 1000));
    if (due === null) await this.host.storage.deleteAlarm();
    else await this.host.storage.setAlarm(due * 1000);
  }

  /**
   * `env.EVENTS.emit`: says `event` happened in `app` with `data`, as the declaration `declared` says it, for `who`: kept,
   * and told to each app in `hooks` (`[app, export]`) once it's kept, with nobody waiting. An event said again with the `key` it was said with is the one already kept, which a retry of its app's own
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
      for (const [to, exported] of hooks) {
        this.#exec("insert into events_hooks (seq, app, export, name, data, caller, subject, tries, at) values (?, ?, ?, ?, ?, ?, ?, 0, ?)", seq, to, exported, name, JSON.stringify(data), caller, subject, Math.floor(at / 1000));
      }
      return true;
    });
    await this.#alarmed();
    return kept ? { kept, delivering: this.redeliver() } : { kept };
  }

  /**
   * Tells each app that hooks into them the events kept for it that are due, and sets the alarm for the next. What's
   * told goes once it's answered; what's due is first left to this for a while, so another try doesn't take it
   * meanwhile, and is done again then where this stops first. A hook whose event is no longer kept is let go.
   */
  async redeliver(): Promise<void> {
    const at = Math.floor(Date.now() / 1000);
    const [gone, hooks] = this.host.storage.transactionSync(() => {
      const gone = this.#exec("delete from events_hooks where tries > 0 and seq not in (select seq from events_log) returning app, name, seq");
      const hooks = this.#exec("select * from events_hooks where at <= ? order by seq", at);
      this.#exec("update events_hooks set at = ? where at <= ?", at + CLAIMED, at);
      return [gone, hooks] as const;
    });
    await this.#alarmed();
    for (const hook of gone) console.log(`${hook.app} was never told ${hook.name} (ev_${hook.seq}), which is no longer kept: its hook raised each time`);
    const told = await Promise.all(hooks.map(async (hook) => [hook, await this.#told(hook)] as const));
    if (told.length === 0) return;
    for (const [hook, outcome] of told) {
      if (outcome !== null) console.log(`${hook.app} raised at ${hook.name} (ev_${hook.seq}), and is told it again in ${wait(Number(hook.tries))} s: ${outcome}`);
    }
    this.host.storage.transactionSync(() => {
      for (const [hook, outcome] of told) {
        if (outcome === null) this.#exec("delete from events_hooks where seq = ? and app = ? and export = ?", hook.seq!, hook.app!, hook.export!);
        else this.#exec("update events_hooks set tries = tries + 1, at = ? where seq = ? and app = ? and export = ?", at + wait(Number(hook.tries)), hook.seq!, hook.app!, hook.export!);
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

  /** The event whose id is `eventId`, as it was kept, or none. */
  find(eventId: string): Json | null {
    const row = this.#exec("select occurrence from events_log where json_extract(occurrence, '$.eventId') = ?", eventId)[0];
    return row ? JSON.parse(String(row.occurrence)) : null;
  }
}
