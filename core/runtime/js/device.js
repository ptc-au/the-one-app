// The device's host of the `one` package, in QuickJS (`src/quick.rs`): the Web APIs an app's code has beyond LLRT's, the
// primitives `one.js` builds `env` over as a device gives them, and the functions the host calls to describe an app and
// to run a function of it. A device gives no `sql`, `alarm` or `actor` of the network's Actors, so a function that reaches
// one fails at its first ask with ELSEWHERE (`one.js`'s `reachable`), as a Worker's does for a device's.
//
// The host's own is `__host`: `ask(name, json, resolve, reject)` starts what waits (`fetch`, `call`, `sleep`) and settles
// it by its callbacks with JSON, `blob(bytes)`, `read(id, at, len)` and `size(id)` keep bytes, `log(level, text)`, and
// `done(id, ok, json)` ends a call.
import * as one from "./one.js";

const host = globalThis.__host;
delete globalThis.__host;

const ask = (name, args) =>
  new Promise((resolve, reject) =>
    host.ask(
      name,
      JSON.stringify(args ?? null),
      (answer) => resolve(answer === "" ? undefined : JSON.parse(answer)),
      (why) => reject(one.errorFrom(why)),
    ),
  );

// What QuickJS lacks of ES2026's.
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
  },
  () => null,
);

// Timers go through the sleep primitive, and end with the process.
let nextTimer = 1;
const timers = new Map();
globalThis.setTimeout = (callback, ms = 0, ...args) => {
  const id = nextTimer++;
  timers.set(id, true);
  ask("sleep", ms).then(() => {
    if (timers.delete(id)) callback(...args);
  });
  return id;
};
globalThis.clearTimeout = (id) => void timers.delete(id);
globalThis.setInterval = (callback, ms = 0, ...args) => {
  const id = nextTimer++;
  timers.set(id, true);
  const tick = () =>
    ask("sleep", ms).then(() => {
      if (!timers.has(id)) return;
      callback(...args);
      tick();
    });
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
  /** Runs `member` of `app` for `subject`, and ends call `id` with its answer or why it failed (`__host.done`). */
  call(id, app, member, args, subject, caller) {
    (async () => {
      const ns = apps.get(app);
      const fn = ns?.[member];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${member}`);
      // A function placed where this host isn't is handed on, before any of its code runs.
      if (!one.serves(fn, one.here())) throw one.elsewhere(`${member} is placed on the ${fn.placement}, not this device`);
      subject ??= null;
      const env = one.env(ns, app, subject, fn.kind === "query");
      const waiting = [];
      const answer = await one.plain(await fn.handler(JSON.parse(args), env, one.context(subject, caller === "" ? null : JSON.parse(caller), waiting)));
      host.done(id, true, JSON.stringify(answer ?? null));
      while (waiting.length) await Promise.allSettled(waiting.splice(0));
    })().catch((e) => host.done(id, false, failure(e)));
  },
};
