// The main module of an app's Dynamic Worker (`actor.ts`): the app's server code (`./index.js`) run in a
// Durable Object facet, one per Actor, whose SQLite is that Actor's database: what its `ctx.storage.sql` and `env.DB`
// reach. Each call brings `platform`, a stub of the edge's `Platform` for whoever made it, which every binding but the
// database asks. A facet can't set an alarm (Cloudflare: "Facets currently cannot set alarms"), so each call also
// brings `alarm`, the Actor's own Durable Object's, which the app's code sets as it asks, and which calls `runAlarm` here.
// Plain ESM shipped as text: it's loaded only as a Dynamic Worker's module, beside the app's bundle.
import { DurableObject } from "cloudflare:workers";
import * as ns from "./index.js";
import { Actor, RefusedError, StatusError, ToolResult } from "one";
import { takeMove, dumpMove } from "move";

/** The app's database Actor class: the one `defineApp({ database })` names, or the one Actor class it exports. */
const Database = ns.app?.database ?? Object.values(ns).find((v) => typeof v === "function" && v.prototype instanceof Actor);

/** A binding's failure as the error it was: a refusal or a status from another app or the server stays one. */
function errorFrom(text) {
  let why;
  try {
    why = JSON.parse(text);
  } catch {
    return new Error(text);
  }
  if (why?.name === "RefusedError") return new RefusedError(why.message, why.code ? why : undefined);
  if (why?.name === "StatusError" && why.reason === "NO_ACCESS") return new RefusedError(why.message, why);
  if (why?.name === "StatusError") return new StatusError(why);
  return new Error(why?.message ?? text);
}

/** Why a call failed, as `failure` in `core/runtime/js/runtime.js` says it, which the server reads. */
const failure = (e) =>
  JSON.stringify(e instanceof Error ? { name: e.name, message: e.message, code: e.code, reason: e.reason, stack: e.stack } : { name: "Error", message: String(e) });

/** A call's answer as plain data: a `Response` (a file) as its type and bytes, in base64. */
async function plain(value) {
  if (value instanceof ToolResult) return { $result: { structuredContent: value.structuredContent, images: value.images } };
  if (!(value instanceof Response)) return value;
  const bytes = new Uint8Array(await value.arrayBuffer());
  return { $file: { mimeType: value.headers.get("content-type") ?? "application/octet-stream", size: bytes.length, base64: bytes.toBase64() } };
}

/** Another app's answer as its code gave it: a `ToolResult`, or a `Response` for a file. */
function answered(value) {
  if (value?.$result) return new ToolResult(value.$result.structuredContent, value.$result.images);
  if (value?.$file) return new Response(Uint8Array.fromBase64(value.$file.base64), { headers: { "content-type": value.$file.mimeType } });
  return value;
}

const bytesOf = async (value) =>
  value == null ? undefined
  : typeof value === "string" ? new TextEncoder().encode(value)
  : value instanceof Uint8Array ? value
  : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  : new Uint8Array(await new Response(value).arrayBuffer());

/**
 * The bindings the server gives, asked of it through `platform`: the same as `core/runtime/js/runtime.js` gives, for the
 * bindings an app on Workers uses so far. `env` in JS (all-Workers step 2) replaces this.
 */
function bindings(platform, subject, reading) {
  const ask = async (what, args = {}, body) => {
    try {
      return await platform.call(what, args, body);
    } catch (e) {
      throw errorFrom(e?.message ?? String(e));
    }
  };
  const value = async (what, args) => (await ask(what, args)).value;
  const object = (r) => {
    if (r.value === null) return null;
    const meta = { key: r.value.key, size: r.value.size, etag: r.value.etag, httpMetadata: r.value.httpMetadata ?? {} };
    if (r.body === undefined) return Object.freeze(meta);
    const body = r.body;
    return Object.freeze({
      ...meta,
      get body() { return new Response(body).body; },
      arrayBuffer: async () => body.slice().buffer,
      bytes: async () => body,
      text: async () => new TextDecoder().decode(body),
      json: async () => JSON.parse(new TextDecoder().decode(body)),
    });
  };
  const artifact = (name, of = "blobs") => Object.freeze({
    name,
    head: async (key) => object(await ask(`${of}.head`, { artifact: name, key })),
    get: async (key) => object(await ask(`${of}.get`, { artifact: name, key })),
    put: async (key, body, options = {}) =>
      object(await ask(`${of}.put`, { artifact: name, key, onlyIf: options.onlyIf, httpMetadata: options.httpMetadata }, await bytesOf(body))),
    delete: async (keys) => void (await ask(`${of}.delete`, { artifact: name, keys: Array.isArray(keys) ? keys : [keys] })),
    list: (options = {}) => value(`${of}.list`, { artifact: name, ...options }),
    link: (key, options = {}) => value(`${of}.link`, { artifact: name, key, ...options }),
  });
  return {
    async FETCH(input, init = {}) {
      const request = input instanceof Request ? input : null;
      const headers = Object.fromEntries(new Headers(init.headers ?? request?.headers ?? {}));
      const body = init.body ?? request?.body;
      const args = { url: request?.url ?? String(input), method: init.method ?? request?.method ?? "GET", headers };
      for (const k of ["vault", "account"]) if (typeof init[k] === "string") args[k] = init[k];
      if (init.query != null) args.query = init.query;
      if (typeof body === "string") args.body = body;
      const r = await ask("fetch", args, typeof body === "string" ? undefined : await bytesOf(body));
      return new Response(r.body ?? null, { status: r.value.status, headers: r.value.headers });
    },
    BLOBS: Object.freeze({
      ...artifact(""),
      name: `${ns.app?.own === "network" ? "network" : (subject ?? "network")}/own/${ns.app?.name}`,
      create: async (id) => artifact((await value("blobs.create", { id })).name),
      open: async (name, relation = "viewer") => artifact((await value("blobs.open", { name, relation })).name),
    }),
    APPS: Object.freeze({
      call: async (app, tool, args = {}, options = {}) =>
        answered(await value("apps.call", { app, tool, args, idempotencyKey: options.idempotencyKey, subject: options.subject, reading })),
      list: (options = {}) => value("apps.list", options),
      deployed: () => value("apps.deployed"),
      skills: () => value("apps.skills"),
      readSkill: (uri) => value("apps.readSkill", { uri }),
    }),
    HOOKS: Object.freeze({
      collect: (hook, about, options = {}) => value("hooks.collect", { hook, about, subject: options.subject }),
      validate: (hook, about) => value("hooks.validate", { hook, about }),
      mutate: (hook, about) => value("hooks.mutate", { hook, about }),
    }),
    DEVICES: Object.freeze({
      list: (options = {}) => value("devices.list", options),
      owner: (device) => value("devices.owner", { device }),
      call: (device, tool, args = {}) => value("devices.call", { device, tool, args }),
    }),
    NOTIFY: Object.freeze({ send: async (n) => void (await value("notify.send", n)) }),
    EVENTS: Object.freeze({
      emit: async (event, payload, options = {}) => void (await value("events.emit", { event, payload, ...options })),
      subscribed: async (event) => void (await value("events.subscribed", { event })),
    }),
  };
}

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

  /** `ctx.storage` as a call's code has it: its SQL, and the Actor's Durable Object's alarm. A query's only reads
   * (`reading`), so what it answers is what's written, and can be kept and asked again: a statement of it that wrote
   * is rolled back, as the server's runtime refuses it before it runs (`stmt.readonly()` in `database/storage.rs`). */
  #storage(alarm, reading) {
    const { storage } = this.ctx;
    const refused = (what) => new Error(`A query only reads, so its answers can be kept and asked again: write in a mutation. (${what})`);
    const sql = reading
      ? Object.freeze({
          exec: (query, ...bindings) =>
            storage.transactionSync(() => {
              const cursor = storage.sql.exec(query, ...bindings);
              const rows = cursor.toArray();
              if (cursor.rowsWritten > 0) throw refused(query);
              return Object.freeze({
                columnNames: cursor.columnNames,
                rowsRead: cursor.rowsRead,
                rowsWritten: 0,
                toArray: () => rows,
                one() {
                  if (rows.length !== 1) throw new Error(`Expected exactly one result from SQL query, but got ${rows.length}.`);
                  return rows[0];
                },
                *raw() {
                  for (const r of rows) yield cursor.columnNames.map((c) => r[c]);
                },
                [Symbol.iterator]: () => rows[Symbol.iterator](),
              });
            }),
          get databaseSize() {
            return storage.sql.databaseSize;
          },
        })
      : storage.sql;
    return Object.freeze({
      sql,
      transactionSync: (closure) => storage.transactionSync(closure),
      getAlarm: () => alarm.get(),
      setAlarm: async (t) => {
        if (reading) throw refused("an alarm");
        await alarm.set(Number(t instanceof Date ? t.getTime() : t));
      },
      deleteAlarm: async () => {
        if (reading) throw refused("an alarm");
        await alarm.delete();
      },
    });
  }

  /** `env` for a call for `subject`, the database's methods on `env.DB` beside its storage. */
  #env(platform, alarm, subject, reading) {
    const env = bindings(platform, subject, reading);
    const storage = this.#storage(alarm, reading);
    let database;
    const methods = () => (database ??= new Database(Object.freeze({
      id: Object.freeze({ name: subject ?? "network" }),
      storage,
      blockConcurrencyWhile: (callback) => this.ctx.blockConcurrencyWhile(callback),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
    }), env));
    env.DB = Database === undefined ? storage : new Proxy(storage, { get: (s, k) => (k in s ? s[k] : (...args) => methods()[k](...args)) });
    return Object.freeze(env);
  }

  /** What the call's code answered, or why it failed. */
  async #answer(run) {
    try {
      return { value: await plain(await run()) };
    } catch (e) {
      return { error: failure(e) };
    }
  }

  /** Takes in a message of a move of the Actor's database (`move.dynamic.js`), whose alarm is the Durable Object's. */
  move(message, alarm) {
    return takeMove(
      { sql: this.ctx.storage.sql, transactionSync: (f) => this.ctx.storage.transactionSync(f), setAlarm: (t) => alarm.set(t), deleteAlarm: () => alarm.delete() },
      message,
    );
  }

  /** The Actor's database as the messages of a move (`move.dynamic.js`), which a snapshot keeps. */
  async dump(alarm) {
    return dumpMove({ sql: this.ctx.storage.sql }, await alarm.get());
  }

  /** A call of the app's query, mutation, schedule or webhook `name`, for `subject`, by `caller`. */
  async call({ name, args, subject, caller }, platform, alarm) {
    // A query writes nothing, so a snapshot needn't follow it.
    const wrote = ns[name]?.kind !== "query";
    return { ...(await this.#call({ name, args, subject, caller }, platform, alarm)), wrote };
  }

  #call({ name, args, subject, caller }, platform, alarm) {
    return this.#answer(() => {
      const fn = ns[name];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${name}`);
      const env = this.#env(platform, alarm, subject, fn.kind === "query");
      const ctx = Object.freeze({
        subject,
        caller,
        signal: new AbortController().signal,
        progress() {},
        elicit: async () => ({ action: "cancel" }),
        changed() {},
        waitUntil: (promise) => this.ctx.waitUntil(promise),
        owns: async (of) => (await platform.call("owns", { subject: of })).value,
      });
      if (fn.kind === "webhook") {
        const request = new Request(args.url, { method: args.method, headers: args.headers, body: args.body ?? null });
        return Promise.resolve(fn.handler(request, env, ctx)).then(async (r) => ({
          $response: { status: r.status, headers: Object.fromEntries(r.headers), base64: new Uint8Array(await r.arrayBuffer()).toBase64() },
        }));
      }
      return fn.kind === "schedule" ? fn.handler(env, ctx) : fn.handler(args, env, ctx);
    });
  }

  /** The Actor's alarm, as housekeeping: its database Actor's `alarm`. (`alarm` itself isn't called over RPC.) */
  runAlarm({ subject }, platform, alarm) {
    return this.#answer(() => this.#env(platform, alarm, subject, false).DB.alarm());
  }
}
