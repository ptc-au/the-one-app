// This runtime's side in the isolate: the web's globals (WinterTC's Minimum Common API, from Deno's extensions), the
// `one` package's primitives as its ops give them (`one.js` builds `env` over them, and records them), and the
// functions the engine calls to start a task. Time, randomness, timers and fetch are the usual globals, but go through
// those primitives, so a call can be recorded and replayed.
import { core, primordials } from "ext:core/mod.js";
import * as one from "ext:one_runtime/one.js";
import {
  actorClass,
  blob,
  context,
  errorFrom,
  fetch,
  HostBlob,
  install,
  random,
  randomBytes,
  recording,
  sleep,
  storage,
  time,
  ToolResult,
} from "ext:one_runtime/one.js";
import {
  op_actor,
  op_binding,
  op_blob_make,
  op_blob_read,
  op_blob_size,
  op_console,
  op_environment,
  op_random,
  op_random_bytes,
  op_recorded,
  op_replied,
  op_settled,
  op_sql,
  op_alarm,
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

/**
 * The results of the host's async ops (WebCrypto's, a Blob's bytes), as the event loop hands them over, each settled
 * by the engine alone (`settleOp`): JavaScript cut off for running too long takes every microtask queued then with it
 * (`checks/assumptions`), so what's queued as one runs is only what awaited that op.
 */
let opResults = [];
let opsSettled = 0;
core.setOpResults((results) => {
  for (let i = 0; i < results.length; i++) opResults[opResults.length] = results[i];
});
// Each op's promise keeps the task that asked for it, whose JavaScript its result runs.
core.setOpOwner(() => core.getAsyncContext());

/** Each binding a task waits on, by id: the engine hands its answer by `resume`, in a turn of its own. */
const waits = new SafeMap();

function wait(t, id) {
  return new Promise((resolve, reject) => waits.set(id, { t, resolve, reject }));
}

function binding(name, args) {
  const t = task();
  return wait(t, op_binding(t, name, args));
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

/** A sync op's failure as the error it was. */
function synced(op) {
  try {
    return op();
  } catch (e) {
    throw errorFrom(e?.message ?? String(e));
  }
}

/** Each recorded call's recording (`one.js`'s `recording`), by its task: only where the engine records or replays it. */
const records = new SafeMap();

// The `one` package's primitives, as this runtime's ops give them, each for the task whose code runs now.
install(
  {
    sql: (query, params, reading) => synced(() => op_sql(task(), query, params, reading)),
    alarm: async (op, at) => synced(() => op_alarm(task(), op, at)),
    fetch: (args) => binding("fetch", args),
    // Pictures are made by this runtime itself, not the server it runs on.
    call: (what, args) => (what === "images" ? binding("images", args) : binding("platform", { what, ...args })),
    async actor(to, method, args) {
      const t = task();
      return core.deserialize(await wait(t, op_actor(t, to, method, core.serialize(args))));
    },
    sleep: (ms) => binding("sleep", ms),
    // Microseconds, so a whole millisecond stays whole.
    time: () => Number(op_time(task()) / 1000n) / 1000,
    random: () => op_random(task()),
    randomBytes(n) {
      const b = new Uint8Array(n);
      op_random_bytes(task(), b);
      return Array.from(b);
    },
    environment: (name) => op_environment(task(), name),
    blob: (parts) => op_blob_make(task(), parts),
    read: (id, at, len) => op_blob_read(id, at, len),
    size: (id) => op_blob_size(id),
  },
  () => {
    const t = core.getAsyncContext();
    return typeof t === "number" ? (records.get(t) ?? null) : null;
  },
);

const now = () => Math.floor(time());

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
Math.random = random;

// Timers: a task's own, through the sleep binding. They end with the task.
let nextTimer = 1;
const timers = new SafeMap();
function setTimeout(callback, ms = 0, ...args) {
  const id = nextTimer++;
  timers.set(id, true);
  PromisePrototypeThen(sleep(ms), () => {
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
    PromisePrototypeThen(sleep(ms), () => {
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
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(randomBytes(array.byteLength));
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
  append(k, v) {
    const name = String(k).toLowerCase();
    this.#map.set(name, this.#map.has(name) ? `${this.#map.get(name)}, ${v}` : String(v));
  }
  delete(k) { this.#map.delete(String(k).toLowerCase()); }
  entries() { return this.#map.entries(); }
  keys() { return this.#map.keys(); }
  values() { return this.#map.values(); }
  forEach(callback, thisArg) { for (const [k, v] of this.#map) callback.call(thisArg, v, k, this); }
  [Symbol.iterator]() { return this.#map.entries(); }
}

/** A Response with the parts of the Fetch standard an app reads; its body text, bytes, or a blob in the host. */
class Response {
  #body;
  constructor(body = null, init = {}) {
    this.#body = body instanceof ArrayBuffer ? new Uint8Array(body) : body;
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init.headers ?? {});
  }
  get body() {
    if (typeof this.#body?.getReader === "function") return this.#body;
    return this.#body instanceof HostBlob ? this.#body.stream() : null;
  }
  async blob() { return blob(this.#body ?? ""); }
  async bytes() {
    const b = this.#body;
    if (b instanceof HostBlob) return b.bytes();
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    if (typeof b?.getReader === "function") return (await blob(b)).bytes();
    return core.encode(b ?? "");
  }
  async text() { return typeof this.#body === "string" ? this.#body : new encoding.TextDecoder().decode(await this.bytes()); }
  async json() { return JSON.parse(await this.text()); }
  async arrayBuffer() { const b = await this.bytes(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
}

/** What a webhook is sent, as the Fetch standard's `Request`: its method, address, headers and body. */
class Request {
  constructor(input, init = {}) {
    this.url = String(input);
    this.method = init.method ?? "GET";
    this.headers = new Headers(init.headers ?? {});
    this.body = init.body ?? null;
    this.#body = new Response(this.body);
  }
  #body;
  text() { return this.#body.text(); }
  json() { return this.#body.json(); }
  bytes() { return this.#body.bytes(); }
  arrayBuffer() { return this.#body.arrayBuffer(); }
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
  // What a call says goes to whoever follows its app (`env.RUNTIME.follow`), and is printed.
  console: new console.Console((msg, level) => {
    const t = core.getAsyncContext();
    op_console(typeof t === "number" ? t : 0, level, msg);
  }),
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval: clearTimeout,
  queueMicrotask: (f) => core.queueMicrotask(f),
  crypto,
  fetch,
  Headers,
  Response,
  Request,
  CryptoKey: webCrypto.CryptoKey,
  SubtleCrypto: webCrypto.SubtleCrypto,
  performance: { now: () => time() % 1e6, timeOrigin: 0 },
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
/** The databases whose messages wait for `blockConcurrencyWhile`'s callback, by actor. */
const blocked = new SafeMap();
/** Actors whose instance is to be made, from which code, at their next message. */
const pending = new SafeMap();

/** Why a task failed, as JSON: its class's name, message and, for a `StatusError`, its code and reason. */
function failure(e) {
  const why = e instanceof Error
    ? { name: e.name, message: e.message, code: e.code, reason: e.reason, stack: e.stack }
    : { name: "Error", message: String(e) };
  return core.encode(JSON.stringify(why));
}


globalThis[Symbol.for("one.app")] = Object.freeze({
  query: one.query,
  mutation: one.mutation,
  fn: one.fn,
  defineApp: one.defineApp,
  Actor: one.Actor,
  schedule: one.schedule,
  onEvent: one.onEvent,
  onHook: one.onHook,
  webhook: one.webhook,
  RefusedError: one.RefusedError,
  StatusError: one.StatusError,
  ToolResult: one.ToolResult,
  CATEGORIES: one.CATEGORIES,
});

/** A task's answer as plain data: a `Response` (a file) as its type and bytes, in base64. */
async function plain(value) {
  if (value instanceof ToolResult) return { $result: { structuredContent: value.structuredContent, images: value.images } };
  if (!(value instanceof Response)) return value;
  const bytes = new Uint8Array(await value.arrayBuffer());
  return { $file: { mimeType: value.headers.get("content-type") ?? "application/octet-stream", size: bytes.length, base64: bytes.toBase64() } };
}

function settle(t, ok, value, op = op_settled) {
  let bytes;
  try {
    bytes = ok ? core.serialize(value) : failure(value);
  } catch (e) {
    ok = false;
    bytes = failure(new Error(`its answer isn't plain data: ${e}`));
  }
  // Its recording goes with its answer, as its task ends.
  const r = op === op_settled ? records.get(t) : undefined;
  if (r !== undefined) {
    records.delete(t);
    op_recorded(t, JSON.stringify(r.log, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  }
  op(t, ok, bytes);
}

/**
 * A call's answer goes to its caller now, and its task ends once the work it handed `ctx.waitUntil` has settled, as a
 * Worker's invocation does after it responds: until then that work's bindings answer.
 */
async function done(t, ok, value, waiting) {
  if (waiting.length === 0) return settle(t, ok, value);
  settle(t, ok, value, op_replied);
  while (waiting.length) await Promise.allSettled(waiting.splice(0));
  settle(t, true, undefined);
}

/** What the server lists of an app's version: its manifest, tools and triggers, as JSON. */
function describe(ns) {
  const exportOf = (v) => Object.entries(ns).find(([, x]) => x === v)?.[0];
  const tools = [];
  const triggers = [];
  for (const [name, v] of Object.entries(ns)) {
    if (v === null || typeof v !== "object" || typeof v.handler !== "function") continue;
    const { handler: _h, ...rest } = v;
    if (v.kind === "query" || v.kind === "mutation") tools.push({ ...rest, export: name });
    else triggers.push({ ...rest, export: name });
  }
  const { database: _d, widgets, badge, ...app } = ns.app ?? {};
  return JSON.stringify({
    app: {
      ...app,
      database: one.databaseClass(ns),
      widgets: widgets?.map((w) => ({ ...w, query: exportOf(w.query) })),
      badge: badge === undefined ? undefined : exportOf(badge),
    },
    tools: tools.sort((a, b) => a.written - b.written),
    triggers,
  });
}

/**
 * Starts a task: a call of a query or mutation (`kind` 0), or a message to an actor's method (`kind` 1), its instance
 * made first if it has none. It runs to its first `await`; its answer comes back by `op_settled`, or by `op_replied` before it ends where it handed work to `ctx.waitUntil`.
 */
function start(t, code, kind, actor, member, args, subject, caller, record) {
  const previous = core.getAsyncContext();
  core.setAsyncContext(t);
  if (record !== null) records.set(t, recording(record === "" ? null : JSON.parse(record)));
  try {
    const { ns, app } = codes.get(code);
    const a = core.deserialize(args);
    const waiting = [];
    let result;
    if (kind === 0) {
      const fn = ns[member];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${member}`);
      // A function placed where this host isn't is handed on, before any of its code runs.
      if (fn.placement !== undefined && !one.serves(fn, one.here())) throw one.elsewhere(`${member} is placed on the ${fn.placement === "device" ? "device" : "server"}, not this ${one.here()}`);
      const env = one.env(ns, app, subject, fn.kind === "query");
      const ctx = context(subject, caller === null ? null : JSON.parse(caller), waiting);
      if (fn.kind === "webhook") {
        // What it was sent, and its Response as plain data: its status, headers and body in base64.
        const request = new Request(a.url, { method: a.method, headers: a.headers, body: a.body ?? null });
        result = PromisePrototypeThen(Promise.resolve(fn.handler(request, env, ctx)), async (r) => ({
          $response: { status: r.status, headers: Object.fromEntries(r.headers), base64: (await r.bytes()).toBase64() },
        }));
      } else result = fn.kind === "schedule" ? fn.handler(env, ctx) : fn.handler(a, env, ctx);
    } else {
      let instance = instances.get(actor);
      if (instance === undefined) {
        const p = pending.get(actor);
        const made = codes.get(p.code);
        const state = Object.freeze({
          id: Object.freeze({ name: p.name }),
          storage: storage(),
          // Its messages wait until `callback` settles, as a Durable Object's input gate does.
          blockConcurrencyWhile: (callback) => {
            const done = PromisePrototypeThen(Promise.resolve(), callback);
            const open = () => blocked.get(actor) === gate && blocked.delete(actor);
            const gate = PromisePrototypeThen(done, open, open);
            blocked.set(actor, gate);
            return done;
          },
          waitUntil: (promise) => void PromisePrototypeThen(Promise.resolve(promise), undefined, () => {}),
        });
        instance = new (actorClass(made.ns, p.cls))(state, one.env(made.ns, made.app, p.name));
        instances.set(actor, instance);
      }
      if (member === "constructor" || typeof instance[member] !== "function") throw new Error(`no method ${member}`);
      const gate = blocked.get(actor);
      result = gate === undefined ? instance[member](...a) : PromisePrototypeThen(gate, () => instance[member](...a));
    }
    PromisePrototypeThen(PromisePrototypeThen(Promise.resolve(result), plain), (v) => done(t, true, v, waiting), (e) => done(t, false, e, waiting));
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
    if (kind === 2) w.reject(errorFrom(value));
    else w.resolve(value);
  },
  /** The task that asked for the next op whose result is in, -1 where none did, or null where none is in. */
  nextOp: () => {
    if (opsSettled === opResults.length) {
      opResults = [];
      opsSettled = 0;
      return null;
    }
    const owner = core.opOwner(opResults[opsSettled]);
    return typeof owner === "number" ? owner : -1;
  },
  /** Settles the next op's promise with its result. */
  settleOp: () => {
    const id = opResults[opsSettled];
    const ok = opResults[opsSettled + 1];
    const result = opResults[opsSettled + 2];
    opsSettled += 3;
    // One whose promise was never made: the JavaScript that asked for it was cut off as it did.
    if (core.hasPromise(id)) core.resolveOp(id, result, ok);
  },
  /** A task was killed: what it waited on goes, unanswered. */
  forget: (t) => {
    for (const [id, w] of waits) if (w.t === t) waits.delete(id);
    records.delete(t);
  },
  // An instance made again, or forgotten, takes its `blockConcurrencyWhile` gate with it: the callback that opens it may
  // have been stopped with the instance, and never settle.
  construct: (actor, code, cls, name) => {
    instances.delete(actor);
    blocked.delete(actor);
    pending.set(actor, { code, cls, name });
  },
  evict: (actor) => {
    instances.delete(actor);
    blocked.delete(actor);
    pending.delete(actor);
  },
  code: (id, ns, app) => codes.set(id, { ns, app }),
  /** An app version's manifest, tools and triggers, as JSON. */
  describe: (id) => describe(codes.get(id).ns),
  /** What the runtime says of where it runs: the network's address, this server's key, and the device it's on (JSON). */
  network: (said) => one.network(JSON.parse(said)),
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
  /** Structured-clone bytes, as JSON (a BigInt as its digits, and nothing, as a function that returns nothing gives, as null). */
  decode: (bytes) => JSON.stringify(core.deserialize(bytes) ?? null, (_, v) => (typeof v === "bigint" ? String(v) : v)),
};

// An app reaches the host only through its bindings.
delete globalThis.Deno;
