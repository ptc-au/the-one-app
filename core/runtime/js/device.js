// Device-side host for the `one` package in QuickJS (`src/quick.rs`).
// Wires up `one.js` bindings over device primitives (`fetch`, `call`, `sleep`, blobs, timers)
// and exposes load/call entry points on `globalThis[Symbol.for("one.device")]`.
//
// Host bridge (`__host`):
// - `ask(name, json, resolve, reject)` -> askId: starts async work (`fetch`, `call`, `sleep`).
// - `cancel(askId)`: cancels a pending ask and aborts its underlying tokio task.
// - `sql(query, bindings, reading, subject)` -> JSON `{ rows, written }`, only on a host that keeps databases (`Device::databases`).
// - `blob(bytes)`, `read(id, at, len)`, `size(id)`, `release(id)`: per-call host-managed blobs.
// - `log(level, text)`: forwards console output to stderr.
// - `done(id, ok, json, releaseNow)` / `releaseCall(id)`: finishes a call and releases its blobs.
import * as one from "./one.js";

const host = globalThis.__host;
delete globalThis.__host;

const askId = (name, args) => {
  let id;
  const promise = new Promise((resolve, reject) => {
    id = host.ask(
      name,
      JSON.stringify(args ?? null),
      (answer) => resolve(answer === "" ? undefined : JSON.parse(answer)),
      (why) => reject(one.errorFrom(why)),
    );
  });
  return { id, promise };
};
const ask = (name, args) => askId(name, args).promise;

// ES2026 base64 helpers missing in QuickJS.
Uint8Array.fromBase64 ??= (text) => {
  const binary = atob(text);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};
Uint8Array.prototype.toBase64 ??= function toBase64() {
  let binary = "";
  for (let i = 0; i < this.length; i += 0x8000) binary += String.fromCharCode(...this.subarray(i, i + 0x8000));
  return btoa(binary);
};

one.install(
  {
    fetch: (args) => ask("fetch", args),
    call: (what, args) => ask("call", { what, args }),
    sleep: (ms) => ask("sleep", ms),
    ...(host.sql && { sql: (query, bindings, reading, subject) => JSON.parse(host.sql(query, JSON.stringify(bindings), reading, subject)) }),
    time: () => Date.now(),
    random: () => Math.random(),
    randomBytes: (n) => Array.from(crypto.getRandomValues(new Uint8Array(n))),
    blob(parts) {
      let size = 0;
      for (const p of parts) size += p.length;
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const p of parts) {
        bytes.set(p, at);
        at += p.length;
      }
      return host.blob(bytes);
    },
    read: (id, at, len) => host.read(id, at, len),
    size: (id) => host.size(id),
    release: (id) => host.release(id),
  });

// Timers backed by host sleep tasks; clearing aborts the underlying tokio::time::sleep task.
let nextTimer = 1;
const timers = new Map();
globalThis.setTimeout = (callback, ms = 0, ...args) => {
  const id = nextTimer++;
  const { id: sleepId, promise } = askId("sleep", Math.max(0, Number(ms) || 0));
  timers.set(id, sleepId);
  promise.then(() => {
    if (timers.delete(id)) callback(...args);
  });
  return id;
};
globalThis.clearTimeout = (id) => {
  const sleepId = timers.get(id);
  if (sleepId === undefined) return;
  timers.delete(id);
  host.cancel(sleepId);
};
globalThis.setInterval = (callback, ms = 0, ...args) => {
  const id = nextTimer++;
  const delay = Math.max(0, Number(ms) || 0);
  const tick = () => {
    const { id: sleepId, promise } = askId("sleep", delay);
    timers.set(id, sleepId);
    promise.then(() => {
      if (!timers.has(id)) return;
      let ok = false;
      try {
        callback(...args);
        ok = true;
      } finally {
        if (ok && timers.has(id)) tick();
        else timers.delete(id);
      }
    });
  };
  tick();
  return id;
};
globalThis.clearInterval = globalThis.clearTimeout;
globalThis.queueMicrotask ??= (f) => void Promise.resolve().then(f);
globalThis.self = globalThis;
globalThis.navigator = { userAgent: "One" };
const say = (level) => (...parts) =>
  host.log(level, parts.map((p) => (typeof p === "string" ? p : p instanceof Error ? `${p}\n${p.stack}` : JSON.stringify(p) ?? String(p))).join(" "));
globalThis.console = { log: say("log"), info: say("info"), debug: say("debug"), warn: say("warn"), error: say("error") };

/** What a call's `ctx.signal` is: the Web's, as far as an app reads it. */
globalThis.AbortSignal ??= class AbortSignal {
  aborted = false;
  reason = undefined;
  #listeners = [];
  addEventListener(type, listener) {
    if (type === "abort") this.#listeners.push(listener);
  }
  removeEventListener(type, listener) {
    this.#listeners = this.#listeners.filter((l) => l !== listener);
  }
  throwIfAborted() {
    if (this.aborted) throw this.reason;
  }
  _abort(reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason ?? new DOMException("This operation was aborted", "AbortError");
    for (const l of this.#listeners) l({ type: "abort", target: this });
  }
};
globalThis.AbortController ??= class AbortController {
  signal = new AbortSignal();
  abort(reason) {
    this.signal._abort(reason);
  }
};

/** Headers, as the Fetch standard's. */
globalThis.Headers = class Headers {
  #map = new Map();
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
};

/** A Response with the parts of the Fetch standard an app reads; its body text, bytes, or a blob in the host. */
globalThis.Response = class Response {
  #body;
  constructor(body = null, init = {}) {
    this.#body = body instanceof ArrayBuffer ? new Uint8Array(body) : body;
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init.headers ?? {});
  }
  get body() {
    if (typeof this.#body?.getReader === "function") return this.#body;
    return this.#body instanceof one.HostBlob ? this.#body.stream() : null;
  }
  async blob() { return one.blob(this.#body ?? ""); }
  async bytes() {
    const b = this.#body;
    if (b instanceof one.HostBlob) return b.bytes();
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    if (typeof b?.getReader === "function") return (await one.blob(b)).bytes();
    return new TextEncoder().encode(b ?? "");
  }
  async text() { return typeof this.#body === "string" ? this.#body : new TextDecoder().decode(await this.bytes()); }
  async json() { return JSON.parse(await this.text()); }
  async arrayBuffer() { const b = await this.bytes(); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); }
};

/** What a webhook is sent, as the Fetch standard's `Request`: its method, address, headers and body. */
globalThis.Request = class Request {
  #body;
  constructor(input, init = {}) {
    this.url = String(input);
    this.method = init.method ?? "GET";
    this.headers = new Headers(init.headers ?? {});
    this.body = init.body ?? null;
    this.#body = new Response(this.body);
  }
  text() { return this.#body.text(); }
  json() { return this.#body.json(); }
  bytes() { return this.#body.bytes(); }
  arrayBuffer() { return this.#body.arrayBuffer(); }
};
globalThis.fetch = one.fetch;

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

/** Why a call failed, as JSON: its class's name, message and, for a `StatusError`, its code and reason. */
function failure(e) {
  return JSON.stringify(
    e instanceof Error ? { name: e.name, message: e.message, code: e.code, reason: e.reason, stack: e.stack } : { name: "Error", message: String(e) },
  );
}

/** Each loaded app's module namespace. */
const apps = new Map();

globalThis[Symbol.for("one.device")] = {
  /** What the host says of where it runs: the device (`one.network`). */
  network: (said) => one.network(JSON.parse(said)),
  /** An app's module, loaded: its manifest, tools and triggers, as JSON. */
  load(app, ns) {
    apps.set(app, ns);
    return one.describe(ns);
  },
  /** Runs `member` of `app` for `subject`, finishing call `id` and releasing its host blobs. */
  call(id, app, member, args, subject, caller) {
    (async () => {
      const ns = apps.get(app);
      const fn = ns?.[member];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${member}`);
      // Hand off functions placed elsewhere before running any app code.
      if (!one.serves(fn, one.here())) throw one.elsewhere(`${member} is placed on the ${fn.placement}, not this device`);
      subject ??= null;
      const env = one.env(ns, app, subject, fn.kind === "query");
      const waiting = [];
      const answer = await one.plain(await fn.handler(JSON.parse(args), env, one.context(subject, caller === "" ? null : JSON.parse(caller), waiting)));
      host.done(id, true, JSON.stringify(answer ?? null), waiting.length === 0);
      while (waiting.length) await Promise.allSettled(waiting.splice(0));
    })()
      .catch((e) => host.done(id, false, failure(e), true))
      .finally(() => host.releaseCall(id));
  },
};
