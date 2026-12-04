// The runtime's side in the isolate: the web's globals (WinterTC's Minimum Common API, from Deno's extensions), the
// needs a step is handed, and the functions the engine calls to run a process's step. Time, randomness, timers and
// fetch are the usual globals, but go through needs, so each result is recorded and a step can be replayed.
import { core, primordials } from "ext:core/mod.js";
import {
  op_need,
  op_need_sync,
  op_random,
  op_random_bytes,
  op_send,
  op_step_done,
  op_time,
  op_wasm,
} from "ext:core/ops";

const { ObjectDefineProperty, SafeMap, Promise, PromisePrototypeThen, BigInt } = primordials;

const event = core.loadExtScript("ext:deno_web/02_event.js");
const timersWeb = core.loadExtScript("ext:deno_web/02_timers.js");
const base64 = core.loadExtScript("ext:deno_web/05_base64.js");
const encoding = core.loadExtScript("ext:deno_web/08_text_encoding.js");
const console = core.loadExtScript("ext:deno_web/01_console.js");
const url = core.loadExtScript("ext:deno_web/00_url.js");
const urlPattern = core.loadExtScript("ext:deno_web/01_urlpattern.js");
const domException = core.loadExtScript("ext:deno_web/01_dom_exception.js");
const abortSignal = core.loadExtScript("ext:deno_web/03_abort_signal.js");
const streams = core.loadExtScript("ext:deno_web/06_streams.js");
const file = core.loadExtScript("ext:deno_web/09_file.js");
const performanceWeb = core.loadExtScript("ext:deno_web/15_performance.js");
const compression = core.loadExtScript("ext:deno_web/14_compression.js");
const messagePort = core.loadExtScript("ext:deno_web/13_message_port.js");
core.loadExtScript("ext:deno_webidl/00_webidl.js");
const webCrypto = core.loadExtScript("ext:deno_crypto/00_crypto.js");

/** The step whose code runs now, which V8 carries across each `await` (its continuation-preserved data). */
function step() {
  const s = core.getAsyncContext();
  if (typeof s !== "number") throw new Error("time, randomness and needs are only for a step");
  return s;
}

const never = new Promise(() => {});

async function need(name, args) {
  const s = step();
  try {
    return await op_need(s, name, args);
  } catch (e) {
    // Its process was killed while it waited: what follows the `await` never runs.
    if (e?.message === "killed") return never;
    throw e;
  }
}

const sync = (name, args) => op_need_sync(step(), name, args);

const database = Object.freeze({ query: (sql, values = []) => sync("db.query", [sql, values]) });

/**
 * Runs `fun` with the database, in a transaction, first running each statement of `schema` the database hasn't. What
 * `fun` writes is kept all together, or none of it if it throws. `fun` doesn't await: no other step's queries come
 * between its own.
 */
async function transaction(schema, fun) {
  sync("db.begin", schema);
  let result;
  try {
    result = fun(database);
    if (typeof result?.then === "function") throw new Error("a transaction's function doesn't await: another step's queries would come between its own");
  } catch (e) {
    sync("db.rollback", null);
    throw e;
  }
  // Answered once what it wrote is logged in the bucket, where there's one, as the database app answers.
  if (sync("db.commit", null)) await need("db.log", null);
  return result;
}

/** Every effect a step has, handed to it. */
const needs = Object.freeze({
  send: (to, msg) => op_send(step(), to, core.serialize(msg)),
  self: () => sync("self", null),
  spawn: (app) => sync("spawn", app),
  /** Nanoseconds since the Unix epoch, as a BigInt: past 2^53 a number isn't exact. */
  time: () => op_time(step()),
  now: () => Number(op_time(step()) / 1_000_000n),
  random: () => op_random(step()),
  /** The app's database, as the database app gives it: SQLite, run in one transaction. */
  db: Object.freeze({ transaction }),
  /** A table every process on every thread reads, held by the host (as ETS or persistent_term are). */
  table: Object.freeze({
    get: (table, key) => sync("table.get", [table, key]),
    put: (table, key, value) => sync("table.put", [table, key, value]),
  }),
  sleep: (ms) => need("sleep", ms),
  fetch: (request) => need("fetch", request),
  wasm: (path) => op_wasm(step(), path),
});

// Time: Date and performance read the step's recorded clock.
const RealDate = globalThis.Date;
class StepDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(needs.now());
    else super(...args);
  }
  static now() {
    return needs.now();
  }
}
globalThis.Date = StepDate;
Math.random = () => needs.random();

// Timers: a step's own, through the sleep need. They end with the step.
let nextTimer = 1;
const timers = new SafeMap();
function setTimeout(callback, ms = 0, ...args) {
  const id = nextTimer++;
  timers.set(id, true);
  PromisePrototypeThen(need("sleep", ms), () => {
    if (timers.delete(id)) callback(...args);
  });
  return id;
}
function clearTimeout(id) {
  timers.delete(id);
}
function setInterval(callback, ms = 0, ...args) {
  const id = nextTimer++;
  timers.set(id, true);
  const tick = () =>
    PromisePrototypeThen(need("sleep", ms), () => {
      if (!timers.has(id)) return;
      callback(...args);
      tick();
    });
  tick();
  return id;
}

/** WebCrypto: `subtle` is Deno's; the random values a step reads are its recorded ones. */
const crypto = {
  get subtle() {
    // Made on first use: deno_crypto's objects can't be made while a snapshot is.
    return webCrypto.crypto.subtle;
  },
  getRandomValues(array) {
    op_random_bytes(step(), new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return array;
  },
  randomUUID() {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  },
};

/** fetch, through the fetch need, so the host makes the request (and the edge's Vault can add a secret to it). */
async function fetch(input, init = {}) {
  const href = typeof input === "string" ? input : input instanceof url.URL ? input.href : input.url;
  const headers = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
  const body = init.body === undefined ? null : typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body);
  const r = await need("fetch", { url: href, method: init.method ?? "GET", headers, body });
  return new Response(r.body, { status: r.status, headers: r.headers });
}

/** A Response with the parts of the Fetch standard an app reads. */
class Headers {
  #map = new SafeMap();
  constructor(init = {}) {
    const entries = init instanceof Headers ? init.entries() : Array.isArray(init) ? init : Object.entries(init);
    for (const [k, v] of entries) this.#map.set(String(k).toLowerCase(), String(v));
  }
  get(k) { return this.#map.get(String(k).toLowerCase()) ?? null; }
  has(k) { return this.#map.has(String(k).toLowerCase()); }
  set(k, v) { this.#map.set(String(k).toLowerCase(), String(v)); }
  delete(k) { this.#map.delete(String(k).toLowerCase()); }
  entries() { return this.#map.entries(); }
  [Symbol.iterator]() { return this.#map.entries(); }
}
class Response {
  #body;
  constructor(body = null, init = {}) {
    this.#body = body;
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init.headers ?? {});
  }
  async text() { return this.#body ?? ""; }
  async json() { return JSON.parse(this.#body ?? "null"); }
  async arrayBuffer() { return new TextEncoder().encode(this.#body ?? "").buffer; }
}

const globals = {
  URL: url.URL,
  URLSearchParams: url.URLSearchParams,
  URLPattern: urlPattern.URLPattern,
  TextEncoder: encoding.TextEncoder,
  TextDecoder: encoding.TextDecoder,
  TextEncoderStream: encoding.TextEncoderStream,
  TextDecoderStream: encoding.TextDecoderStream,
  Event: event.Event,
  EventTarget: event.EventTarget,
  CustomEvent: event.CustomEvent,
  ErrorEvent: event.ErrorEvent,
  AbortController: abortSignal.AbortController,
  AbortSignal: abortSignal.AbortSignal,
  DOMException: domException.DOMException,
  Blob: file.Blob,
  File: file.File,
  ReadableStream: streams.ReadableStream,
  WritableStream: streams.WritableStream,
  TransformStream: streams.TransformStream,
  ByteLengthQueuingStrategy: streams.ByteLengthQueuingStrategy,
  CountQueuingStrategy: streams.CountQueuingStrategy,
  CompressionStream: compression.CompressionStream,
  DecompressionStream: compression.DecompressionStream,
  MessageChannel: messagePort.MessageChannel,
  MessagePort: messagePort.MessagePort,
  structuredClone: messagePort.structuredClone,
  atob: base64.atob,
  btoa: base64.btoa,
  console: new console.Console((msg, level) => core.print(msg, level > 1)),
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval: clearTimeout,
  queueMicrotask: (f) => core.queueMicrotask(f),
  crypto,
  fetch,
  Headers,
  Response,
  CryptoKey: webCrypto.CryptoKey,
  SubtleCrypto: webCrypto.SubtleCrypto,
  performance: { now: () => Number(op_time(step()) % 1_000_000_000_000n) / 1e6, timeOrigin: 0 },
  navigator: { userAgent: "One" },
};
for (const [name, value] of Object.entries(globals)) {
  ObjectDefineProperty(globalThis, name, { value, writable: true, enumerable: false, configurable: true });
}
void timersWeb;
void performanceWeb;
void BigInt;

// What the engine calls. Each process's state is here, by pid; each code's module namespace by id.
const states = new SafeMap();
const codes = new SafeMap();

function failure(e) {
  return String(e?.stack ?? e);
}

/** A process's next message: true when its step returned, false while it waits, or why it failed. */
function run(pid, s, code, msg) {
  const ns = codes.get(code);
  const previous = core.getAsyncContext();
  core.setAsyncContext(s);
  try {
    const result = ns.step(states.get(pid), core.deserialize(msg), needs);
    if (result !== null && typeof result === "object" && typeof result.then === "function") {
      PromisePrototypeThen(
        result,
        (next) => {
          states.set(pid, next);
          op_step_done(s, "");
        },
        (e) => op_step_done(s, failure(e)),
      );
      return false;
    }
    states.set(pid, result);
    return true;
  } catch (e) {
    return failure(e);
  } finally {
    core.setAsyncContext(previous);
  }
}

/** Moves a process to new code, by its `upgrade` if it has one; if that throws, it starts again from `init`. */
function upgrade(pid, code) {
  const ns = codes.get(code);
  if (typeof ns.upgrade !== "function") return true;
  try {
    states.set(pid, ns.upgrade(states.get(pid)));
    return true;
  } catch {
    return init(pid, code);
  }
}

function init(pid, code) {
  const ns = codes.get(code);
  try {
    states.set(pid, typeof ns.init === "function" ? ns.init() : undefined);
    return true;
  } catch (e) {
    return failure(e);
  }
}

globalThis[Symbol.for("one.runtime")] = {
  run,
  upgrade,
  init,
  forget: (pid) => states.delete(pid),
  code: (id, ns) => codes.set(id, ns),
  drop: (id) => codes.delete(id),
  /** A process's state as structured-clone bytes, to record it or move it to another isolate. */
  save: (pid) => core.serialize(states.get(pid)),
  load: (pid, bytes) => states.set(pid, core.deserialize(bytes)),
  size: () => states.size,
  /** A JSON message, as structured-clone bytes. */
  encode: (json) => core.serialize(JSON.parse(json)),
  /** Structured-clone bytes, as JSON (a BigInt as its digits). */
  decode: (bytes) => JSON.stringify(core.deserialize(bytes), (_, v) => (typeof v === "bigint" ? String(v) : v)),
};

// An app reaches the host only through its needs.
delete globalThis.Deno;
