// The main module of an app's Dynamic Worker (`actor.ts`): the app's server code (`./index.js`) run in a
// Durable Object facet, one per Actor, whose SQLite is that Actor's database: what its `ctx.storage.sql` and `env.DB`
// reach. Its `env` is the `one` package's (`core/runtime/js/one.js`), over the primitives a Worker gives here: this
// facet's SQLite, and for each call `platform`, a stub of the edge's `Platform` for whoever made it, which every other
// binding asks. A facet can't set an alarm (Cloudflare: "Facets currently cannot set alarms"), so each call also
// brings `alarm`, the Actor's own Durable Object's, which the app's code sets as it asks, and which calls `runAlarm` here.
// Plain ESM shipped as text: it's loaded only as a Dynamic Worker's module, beside the app's bundle.
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as ns from "./index.js";
import * as one from "one";
import { takeMove, dumpMove } from "move";

/** The app's database Actor class: the one `defineApp({ database })` names, or the one Actor class it exports. */
const Database = ns.app?.database ?? Object.values(ns).find((v) => typeof v === "function" && v.prototype instanceof one.Actor);

/** Why a call failed, as `failure` in `core/runtime/js/runtime.js` says it, which the server reads. */
const failure = (e) =>
  JSON.stringify(e instanceof Error ? { name: e.name, message: e.message, code: e.code, reason: e.reason, stack: e.stack } : { name: "Error", message: String(e) });

/** A call's answer as plain data: a `Response` (a file) as its type and bytes, in base64. */
async function plain(value) {
  if (value instanceof one.ToolResult) return { $result: { structuredContent: value.structuredContent, images: value.images } };
  if (!(value instanceof Response)) return value;
  const bytes = new Uint8Array(await value.arrayBuffer());
  return { $file: { mimeType: value.headers.get("content-type") ?? "application/octet-stream", size: bytes.length, base64: bytes.toBase64() } };
}

/** The call whose code runs now: its facet's storage, `platform` and `alarm`, the bytes it keeps, and its recording. */
const calls = new AsyncLocalStorage();
const call = () => {
  const c = calls.getStore();
  if (c === undefined) throw new Error("time, randomness and bindings are only for a call or an actor");
  return c;
};

/** Bytes or a stream a call keeps, by the id `one.js` hands about. */
function keep(bytes) {
  const c = call();
  const id = c.nextBlob++;
  c.blobs.set(id, bytes ?? new Uint8Array());
  return id;
}

function keepStream(stream, size) {
  const c = call();
  const id = c.nextBlob++;
  c.blobs.set(id, { stream, size });
  return id;
}

/** What the server or edge answers for a binding, a body it's sent from the bytes or stream the call keeps, and one it answers kept. */
async function platform(what, args, rawBody) {
  const { platform, blobs } = call();
  const { blob, ...rest } = args ?? {};
  const kept = blob === undefined ? undefined : blobs.get(blob);
  const body = rawBody ?? (kept instanceof Uint8Array ? kept : undefined);
  const stream = kept && !(kept instanceof Uint8Array) ? kept.stream : undefined;
  const payload = stream !== undefined && rest.size === undefined && kept.size ? { ...rest, size: kept.size } : rest;
  let r;
  try {
    r = await platform.call(what, payload, body, stream);
  } catch (e) {
    throw one.errorFrom(e?.message ?? String(e));
  } finally {
    if (blob !== undefined) blobs.delete(blob);
  }
  if (r.stream !== undefined) {
    const size = r.value?.size ?? (r.value?.kind === "file" ? r.value?.bytes : 0) ?? 0;
    return { ...(r.value ?? {}), blob: keepStream(r.stream, size) };
  }
  if (r.body !== undefined) return { ...(r.value ?? {}), blob: keep(r.body) };
  if (r.value === null) return null;
  return r.value;
}

const refused = (what) => new Error(`A query only reads, so its answers can be kept and asked again: write in a mutation. (${what})`);

one.network({ key: "workers" });

// The `one` package's primitives, as a Worker gives them. A query's statement that wrote is rolled back, as the server's
// runtime refuses it before it runs (`stmt.readonly()` in `database/storage.rs`).
one.install(
  {
    sql(query, params, reading) {
      const { storage } = call();
      const run = () => {
        const cursor = storage.sql.exec(query, ...params);
        const rows = cursor.toArray();
        if (reading && cursor.rowsWritten > 0) throw refused(query);
        return { rows, written: cursor.rowsWritten };
      };
      return reading ? storage.transactionSync(run) : run();
    },
    transactionSync: (closure) => call().storage.transactionSync(closure),
    alarm(op, at) {
      const { alarm } = call();
      return op === 0 ? alarm.get() : op === 1 ? alarm.set(at) : alarm.delete();
    },
    fetch: async (args) => {
      const { body, ...rest } = args;
      const bytes = typeof body === "string" ? new TextEncoder().encode(body) : undefined;
      const { status, headers, blob } = await platform("fetch", rest, bytes);
      return { status, headers, blob: blob ?? keep() };
    },
    call: platform,
    // The Actor's own methods, on its instance here; another Actor's aren't reached from Workers yet.
    async actor(to, method, args) {
      const { instance, name } = call();
      if (to.name !== name) throw new one.RefusedError(`${to.app}'s ${to.name} isn't reached from ${name} on Workers`);
      return instance()[method](...args);
    },
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    time: () => Date.now(),
    random: () => Math.random(),
    randomBytes: (n) => Array.from(crypto.getRandomValues(new Uint8Array(n))),
    environment(name) {
      const value = call().env?.[name];
      if (value === undefined) throw new one.RefusedError(`${name} isn't set in the network's environment.`);
      return value;
    },
    blob(parts) {
      const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
      let at = 0;
      for (const p of parts) {
        all.set(p, at);
        at += p.byteLength;
      }
      return keep(all);
    },
    read: (id, at, len) => {
      const kept = call().blobs.get(id);
      return kept instanceof Uint8Array ? kept.subarray(at, at + len) : new Uint8Array();
    },
    size: (id) => {
      const kept = call().blobs.get(id);
      return kept instanceof Uint8Array ? kept.byteLength : (kept?.size ?? 0);
    },
    stream: (id) => {
      const kept = call().blobs.get(id);
      return kept && !(kept instanceof Uint8Array) ? kept.stream : null;
    },
    release: (id) => void call().blobs.delete(id),
  },
  () => calls.getStore()?.record ?? null,
);

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

  /** Runs the app's migrations it hasn't, in order, as the server's runtime does by `pragma user_version`, which a
   * Durable Object's SQL doesn't take: how many ran is in `migrations_ran`. */
  #migrate() {
    const { sql } = this.ctx.storage;
    const all = ns.app?.migrations ?? [];
    sql.exec("create table if not exists migrations_ran (ran integer not null)");
    const ran = sql.exec("select ran from migrations_ran").toArray()[0]?.ran ?? 0;
    if (ran >= all.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const migration of all.slice(ran)) sql.exec(migration);
      sql.exec("delete from migrations_ran");
      sql.exec("insert into migrations_ran values (?)", all.length);
    });
  }

  /** Tracks background `ctx.waitUntil` promises so `AppActor` can drain them before aborting the facet. */
  #pending = new Set();
  #track(promise) {
    const p = Promise.resolve(promise).finally(() => this.#pending.delete(p));
    this.#pending.add(p);
    this.ctx.waitUntil(p);
  }

  async drain() {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  /** The Actor's instance of the app's database class, made at its first message, as the server's runtime makes it. */
  #instance;
  #database(name) {
    return (this.#instance ??= new Database(
      Object.freeze({
        id: Object.freeze({ name }),
        storage: one.storage(),
        blockConcurrencyWhile: (callback) => this.ctx.blockConcurrencyWhile(callback),
        waitUntil: (promise) => this.#track(promise),
      }),
      one.env(ns, ns.app?.name, name),
    ));
  }

  /** The environment variable names the app's manifest declares (`defineApp({ environment })`). */
  envKeys() {
    return Object.keys(ns.app?.environment ?? {});
  }

  /** Runs `run` as a call for `subject`: what its code answered, or why it failed. */
  async #answer({ subject, env, address }, platform, alarm, run) {
    if (address) one.network({ address });
    // An app whose data is the network's (`own: "network"`) has one Actor, whoever the call is for.
    const name = ns.app?.own === "network" ? "network" : (subject ?? "network");
    const state = { storage: this.ctx.storage, platform, alarm, name, env: env ?? {}, blobs: new Map(), nextBlob: 0, record: null, instance: () => this.#database(name) };
    return calls.run(state, async () => {
      try {
        return { value: await plain(await run()) };
      } catch (e) {
        return { error: failure(e) };
      }
    });
  }

  /** Takes in a message of a move of the Actor's database (`move.js`), whose alarm is the Durable Object's. */
  move(message, alarm) {
    return takeMove(
      { sql: this.ctx.storage.sql, transactionSync: (f) => this.ctx.storage.transactionSync(f), setAlarm: (t) => alarm.set(t), deleteAlarm: () => alarm.delete() },
      message,
    );
  }

  /** The Actor's database as the messages of a move (`move.js`), which a snapshot keeps. */
  async dump(alarm) {
    return dumpMove({ sql: this.ctx.storage.sql }, await alarm.get());
  }

  /** A call of the app's query, mutation, schedule or webhook `name`, for `subject`, by `caller`. */
  async call({ name, args, subject, caller, env, address }, platform, alarm) {
    // A query writes nothing, so a snapshot needn't follow it.
    const wrote = ns[name]?.kind !== "query";
    const result = await this.#call({ name, args, subject, caller, env, address }, platform, alarm);
    return { ...result, wrote, pending: this.#pending.size > 0 };
  }

  #call({ name, args, subject, caller, env, address }, platform, alarm) {
    return this.#answer({ subject, env, address }, platform, alarm, () => {
      const fn = ns[name];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${name}`);
      if (fn.placement !== undefined && !one.serves(fn, "server")) throw one.elsewhere(`${name} is placed on the device, not a Worker`);
      const env = one.env(ns, ns.app?.name, subject, fn.kind === "query");
      const waiting = [];
      const ctx = one.context(subject, caller, waiting);
      const done = (r) => {
        for (const p of waiting) this.#track(p);
        return r;
      };
      if (fn.kind === "webhook") {
        const request = new Request(args.url, { method: args.method, headers: args.headers, body: args.body ?? null });
        return Promise.resolve(fn.handler(request, env, ctx)).then(async (r) => done({
          $response: { status: r.status, headers: Object.fromEntries(r.headers), base64: new Uint8Array(await r.arrayBuffer()).toBase64() },
        }));
      }
      return Promise.resolve(fn.kind === "schedule" ? fn.handler(env, ctx) : fn.handler(args, env, ctx)).then(done);
    });
  }

  /** The Actor's alarm, as housekeeping: its database Actor's `alarm`. (`alarm` itself isn't called over RPC.) */
  async runAlarm({ subject, env, address }, platform, alarm) {
    const result = await this.#answer({ subject, env, address }, platform, alarm, () => call().instance().alarm());
    return { ...result, pending: this.#pending.size > 0 };
  }
}

/** What a deploy asks of the app's code before it lists it: its manifest, tools and triggers (`describe` in `core/runtime/js/one.js`), which is what a
 * server lists of an app's version. A code that doesn't load fails here. */
export class Describer extends WorkerEntrypoint {
  describe() {
    return JSON.parse(one.describe(ns));
  }
}

/** Runs a stateless mixed function (device bindings + BLOBS/ASSETS, no DB) outside the Actor DO so calling it via
 * `env.DEVICES.call` from inside the same Actor never re-enters or aborts the Actor's facet. */
export class Runner extends WorkerEntrypoint {
  async run({ name, args, subject, caller, address }, platform) {
    if (address) one.network({ address });
    const state = {
      storage: null,
      platform,
      alarm: null,
      name: subject ?? "network",
      env: {},
      blobs: new Map(),
      nextBlob: 0,
      record: null,
      instance: () => {
        throw new Error("DB is not available in a device-bound call");
      },
    };
    return calls.run(state, async () => {
      try {
        const fn = ns[name];
        if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${name}`);
        const env = one.env(ns, ns.app?.name, subject, fn.kind === "query");
        const waiting = [];
        const ctx = one.context(subject, caller, waiting);
        const value = await plain(await fn.handler(args, env, ctx));
        for (const p of waiting) this.ctx.waitUntil(p);
        return { value };
      } catch (e) {
        return { error: failure(e) };
      }
    });
  }
}
