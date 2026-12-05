// The runtime's side in the isolate: the web's globals (WinterTC's Minimum Common API, from Deno's extensions), the
// bindings a call or an actor is handed in `env`, and the functions the engine calls to start a task. Time,
// randomness, timers and fetch are the usual globals, but go through bindings, so each result is recorded and a call
// can be replayed.
import { core, primordials } from "ext:core/mod.js";
import {
  op_actor,
  op_binding,
  op_blob_make,
  op_blob_read,
  op_blob_size,
  op_random,
  op_random_bytes,
  op_settled,
  op_time,
  op_worker_cancel,
  op_worker_post,
} from "ext:core/ops";

const { ObjectDefineProperty, SafeMap, SafeSet, Promise, PromisePrototypeThen, BigInt } = primordials;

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

/** The task whose code runs now, which V8 carries across each `await` (its continuation-preserved data). */
function task() {
  const t = core.getAsyncContext();
  if (typeof t !== "number") throw new Error("time, randomness and bindings are only for a call or an actor");
  return t;
}

/** Each binding a task waits on, by id: the engine hands its answer by `resume`, in a turn of its own. */
const waits = new SafeMap();

function wait(t, id) {
  return new Promise((resolve, reject) => waits.set(id, { t, resolve, reject }));
}

function binding(name, args) {
  const t = task();
  return wait(t, op_binding(t, name, args));
}
/** Bytes kept in the host: read in parts, streamed, or handed to a binding, never all in the heap unless asked. */
class HostBlob {
  #id;
  #size;
  constructor(id) {
    this.#id = id;
    this.#size = op_blob_size(id);
  }
  get id() { return this.#id; }
  get size() { return this.#size; }
  get type() { return ""; }
  async bytes() { return op_blob_read(this.#id, 0, this.#size); }
  async arrayBuffer() { return (await this.bytes()).buffer; }
  async text() { return new encoding.TextDecoder().decode(await this.bytes()); }
  /** Its bytes 64 KiB at a time. */
  stream() {
    const id = this.#id, size = this.#size;
    let at = 0;
    return new streams.ReadableStream({
      pull(c) {
        if (at >= size) return c.close();
        const part = op_blob_read(id, at, 65536);
        at += part.length;
        c.enqueue(part);
      },
    });
  }
}

/** Bytes or text as a blob in the host, from parts or a stream of them, to send as a request's body; it goes when its
 * task is answered. */
async function blob(from) {
  if (from instanceof HostBlob) return from;
  const parts = [];
  const add = (p) => parts.push(typeof p === "string" ? core.encode(p) : p instanceof ArrayBuffer ? new Uint8Array(p) : p);
  if (typeof from?.getReader === "function") {
    for await (const p of from) add(p);
  } else {
    for (const p of Array.isArray(from) ? from : [from]) add(p);
  }
  return new HostBlob(op_blob_make(task(), parts));
}

class MessageEvent extends event.Event {
  constructor(type, init = {}) {
    super(type, init);
    this.data = init.data;
  }
}

/** Heavy pure work off the scheduler threads: the Web's `Worker` (`{ type: "module" }`), backed by the host's worker
 * pool. Killing the caller task or calling `terminate()` cancels queued work and terminates a running worker. */
class Worker extends event.EventTarget {
  #entry;
  #closed = false;
  #inflight = new SafeSet();
  onmessage = null;
  onerror = null;
  constructor(specifier, options) {
    super();
    if (options?.type !== "module") throw new TypeError('Worker requires { type: "module" }');
    const href = specifier instanceof url.URL ? specifier.href : String(specifier);
    if (!href.startsWith("app:///")) throw new TypeError(`Worker script must be an app module URL, got ${href}`);
    this.#entry = href.slice("app:///".length);
  }
  postMessage(data) {
    if (this.#closed) return;
    const t = task();
    const id = op_worker_post(t, this.#entry, core.serialize(data));
    this.#inflight.add(id);
    PromisePrototypeThen(
      wait(t, id),
      (bytes) => {
        this.#inflight.delete(id);
        if (this.#closed) return;
        const ev = new MessageEvent("message", { data: core.deserialize(bytes) });
        if (typeof this.onmessage === "function") this.onmessage(ev);
        this.dispatchEvent(ev);
      },
      (err) => {
        this.#inflight.delete(id);
        if (this.#closed) return;
        const ev = new event.ErrorEvent("error", { message: err?.message ?? String(err), error: err });
        if (typeof this.onerror === "function") this.onerror(ev);
        this.dispatchEvent(ev);
      },
    );
  }
  terminate() {
    if (this.#closed) return;
    this.#closed = true;
    for (const id of this.#inflight) {
      waits.delete(id);
      op_worker_cancel(id);
    }
    this.#inflight.clear();
  }
}

/** The app's database Actor for a subject: its RPC methods, each called by message on the thread it lives on. */
function database(app, cls, subject) {
  const to = { app, class: cls, name: subject ?? "network" };
  return new Proxy({}, {
    get: (_, method) =>
      method === "then" || typeof method !== "string"
        ? undefined
        : async (...args) => {
          const t = task();
          return core.deserialize(await wait(t, op_actor(t, to, method, core.serialize(args))));
        },
  });
}

/** What an app's code imports from "one". */
class Actor {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
const query = (def) => Object.freeze({ ...def, kind: "query" });
const mutation = (def) => Object.freeze({ ...def, kind: "mutation" });
const defineApp = (def) => Object.freeze({ ...def });
globalThis[Symbol.for("one.app")] = Object.freeze({ query, mutation, defineApp, Actor });

/** The app's database Actor class: the one `defineApp({ database })` names, or the one Actor class it exports. */
function databaseClass(ns) {
  const named = Object.entries(ns).find(([, v]) => v === ns.app?.database);
  const actors = Object.entries(ns).filter(([, v]) => typeof v === "function" && v.prototype instanceof Actor);
  return (named ?? (actors.length === 1 ? actors[0] : undefined))?.[0];
}

/** The bindings in `env` for a version of an app and a call's subject; the storage half of `DB` is `src/actor`. */
function bindingsFor(ns, app, subject) {
  const cls = databaseClass(ns);
  const env = { FETCH: fetch };
  if (cls !== undefined) env.DB = database(app, cls, subject);
  return Object.freeze(env);
}

const now = () => Number(op_time(task()) / 1_000_000n);

// Time: Date and performance read the task's recorded clock.
const RealDate = globalThis.Date;
class TaskDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(now());
    else super(...args);
  }
  static now() {
    return now();
  }
}
globalThis.Date = TaskDate;
Math.random = () => op_random(task());

// Timers: a task's own, through the sleep binding. They end with the task.
let nextTimer = 1;
const timers = new SafeMap();
function setTimeout(callback, ms = 0, ...args) {
  const id = nextTimer++;
  timers.set(id, true);
  PromisePrototypeThen(binding("sleep", ms), () => {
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
    PromisePrototypeThen(binding("sleep", ms), () => {
      if (!timers.has(id)) return;
      callback(...args);
      tick();
    });
  tick();
  return id;
}

/** WebCrypto: `subtle` is Deno's; the random values a task reads are its recorded ones. */
const crypto = {
  get subtle() {
    // Made on first use: deno_crypto's objects can't be made while a snapshot is.
    return webCrypto.crypto.subtle;
  },
  getRandomValues(array) {
    op_random_bytes(task(), new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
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

/**
 * fetch, through the fetch binding, so the host makes the request (and the edge's Vault can add a secret to it). A
 * body goes from the host, and the response's body stays there until it's read.
 */
async function fetch(input, init = {}) {
  const href = typeof input === "string" ? input : input instanceof url.URL ? input.href : input.url;
  const headers = {};
  for (const [k, v] of new Headers(init.headers ?? {})) headers[k] = v;
  const args = { url: href, method: init.method ?? "GET", headers };
  if (typeof init.vault === "string") args.vault = init.vault;
  if (typeof init.account === "string") args.account = init.account;
  if (typeof init.body === "string") args.body = init.body;
  else if (init.body != null) args.blob = (await blob(init.body)).id;
  const r = await binding("fetch", args);
  return new Response(new HostBlob(r.blob), { status: r.status, headers: r.headers });
}

/** Headers, as the Fetch standard's. */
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

/** A Response with the parts of the Fetch standard an app reads; its body text, or a blob in the host. */
class Response {
  #body;
  constructor(body = null, init = {}) {
    this.#body = body;
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init.headers ?? {});
  }
  get body() { return this.#body instanceof HostBlob ? this.#body.stream() : null; }
  async blob() { return blob(this.#body ?? ""); }
  async text() { return this.#body instanceof HostBlob ? this.#body.text() : (this.#body ?? ""); }
  async json() { return JSON.parse(await this.text()); }
  async arrayBuffer() { return this.#body instanceof HostBlob ? this.#body.arrayBuffer() : core.encode(this.#body ?? "").buffer; }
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
  MessageEvent,
  Worker,
  self: globalThis,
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
  performance: { now: () => Number(op_time(task()) % 1_000_000_000_000n) / 1e6, timeOrigin: 0 },
  navigator: { userAgent: "One" },
};
for (const [name, value] of Object.entries(globals)) {
  ObjectDefineProperty(globalThis, name, { value, writable: true, enumerable: false, configurable: true });
}
void timersWeb;
void performanceWeb;
void BigInt;

// Worker isolate side: handlers registered at module load by a Worker script, keyed by code id.
const workerHandlers = new SafeMap();
let workerListeners = [];
let workerReply = null;
let workerError = null;
globalThis.onmessage = null;
globalThis.postMessage = (value) => {
  workerReply = core.serialize(value);
};
globalThis.addEventListener = (type, fn) => {
  if (type === "message" && typeof fn === "function") workerListeners.push(fn);
};
globalThis.removeEventListener = (type, fn) => {
  if (type === "message") workerListeners = workerListeners.filter((f) => f !== fn);
};

// What the engine calls. Each version's module namespace and env by id, each actor's instance by id.
const codes = new SafeMap();
const instances = new SafeMap();
/** Actors whose instance is to be made, from which code, at their next message. */
const pending = new SafeMap();

function failure(e) {
  return core.encode(String(e?.stack ?? e));
}

function settle(t, ok, value) {
  let bytes;
  try {
    bytes = ok ? core.serialize(value) : failure(value);
  } catch (e) {
    ok = false;
    bytes = failure(`its answer isn't plain data: ${e}`);
  }
  op_settled(t, ok, bytes);
}

/**
 * Starts a task: a call of a query or mutation (`kind` 0), or a message to an actor's method (`kind` 1), its instance
 * made first if it has none. It runs to its first `await`; its answer comes back by `op_settled`.
 */
function start(t, code, kind, actor, member, args, subject) {
  const previous = core.getAsyncContext();
  core.setAsyncContext(t);
  try {
    const { ns, app } = codes.get(code);
    const a = core.deserialize(args);
    let result;
    if (kind === 0) {
      const fn = ns[member];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${member}`);
      result = fn.handler(a, bindingsFor(ns, app, subject), Object.freeze({ subject }));
    } else {
      let instance = instances.get(actor);
      if (instance === undefined) {
        const p = pending.get(actor);
        const made = codes.get(p.code);
        instance = new made.ns[p.cls](Object.freeze({ id: p.name }), bindingsFor(made.ns, made.app, p.name));
        instances.set(actor, instance);
      }
      if (member === "constructor" || typeof instance[member] !== "function") throw new Error(`no method ${member}`);
      result = instance[member](...a);
    }
    PromisePrototypeThen(Promise.resolve(result), (v) => settle(t, true, v), (e) => settle(t, false, e));
  } catch (e) {
    settle(t, false, e);
  } finally {
    core.setAsyncContext(previous);
  }
}

globalThis[Symbol.for("one.runtime")] = {
  start,
  /** A binding's answer: a value (`kind` 0), bytes (1), or why it failed (2). */
  resume: (id, kind, value) => {
    const w = waits.get(id);
    if (w === undefined) return;
    waits.delete(id);
    if (kind === 2) w.reject(new Error(value));
    else w.resolve(value);
  },
  /** A task was killed: what it waited on goes, unanswered. */
  forget: (t) => {
    for (const [id, w] of waits) if (w.t === t) waits.delete(id);
  },
  construct: (actor, code, cls, name) => {
    instances.delete(actor);
    pending.set(actor, { code, cls, name });
  },
  evict: (actor) => {
    instances.delete(actor);
    pending.delete(actor);
  },
  code: (id, ns, app) => codes.set(id, { ns, app }),
  drop: (id) => {
    codes.delete(id);
    workerHandlers.delete(id);
  },
  workerBegin: () => {
    globalThis.onmessage = null;
    workerListeners = [];
  },
  workerEnd: (id) => {
    workerHandlers.set(id, { onmessage: globalThis.onmessage, listeners: workerListeners });
  },
  workerDeliver: (id, data) => {
    const h = workerHandlers.get(id);
    if (h === undefined) throw new Error(`no worker ${id}`);
    workerReply = null;
    workerError = null;
    const ev = new MessageEvent("message", { data: core.deserialize(data) });
    const run = (fn) => {
      try {
        PromisePrototypeThen(Promise.resolve(fn(ev)), () => {}, (e) => {
          if (workerError === null) workerError = e;
        });
      } catch (e) {
        if (workerError === null) workerError = e;
      }
    };
    if (typeof h.onmessage === "function") run(h.onmessage);
    for (const fn of h.listeners) run(fn);
  },
  workerTake: () => {
    if (workerError !== null) {
      const e = workerError;
      workerError = null;
      throw e;
    }
    if (workerReply === null) throw new Error("worker did not call postMessage");
    const r = workerReply;
    workerReply = null;
    return r;
  },
  /** A JSON value, as structured-clone bytes. */
  encode: (json) => core.serialize(JSON.parse(json)),
  /** Structured-clone bytes, as JSON (a BigInt as its digits). */
  decode: (bytes) => JSON.stringify(core.deserialize(bytes), (_, v) => (typeof v === "bigint" ? String(v) : v)),
};

// An app reaches the host only through its bindings.
delete globalThis.Deno;
