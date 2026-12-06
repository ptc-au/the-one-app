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
  op_console,
  op_environment,
  op_random,
  op_random_bytes,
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
  /** Its bytes 64 KiB at a time. A binding handed the stream unread is handed the blob, so they never enter V8. */
  stream() {
    const id = this.#id, size = this.#size;
    let at = 0;
    const stream = new streams.ReadableStream({
      pull(c) {
        if (at >= size) return c.close();
        const part = op_blob_read(id, at, 65536);
        at += part.length;
        c.enqueue(part);
      },
    });
    hosted.set(stream, this);
    return stream;
  }
}
const hosted = new WeakMap();

/** Bytes or text as a blob in the host, from parts or a stream of them, to send as a request's body; it goes when its
 * task is answered. */
async function blob(from) {
  if (from instanceof HostBlob) return from;
  if (hosted.has(from) && !from.locked) return hosted.get(from);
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

/** A cursor over rows `ctx.storage.sql.exec` read, as a Durable Object's `SqlStorageCursor`. */
function cursor(rows, written) {
  let at = 0;
  const columnNames = rows.length ? Object.keys(rows[0]) : [];
  return {
    columnNames,
    rowsRead: rows.length,
    rowsWritten: written,
    next: () => (at < rows.length ? { done: false, value: rows[at++] } : { done: true, value: undefined }),
    toArray: () => rows.slice(at),
    one() {
      if (rows.length !== 1) throw new Error(`Expected exactly one row from the query, got ${rows.length}`);
      return rows[0];
    },
    *raw() {
      for (const r of rows) yield columnNames.map((c) => r[c]);
    },
    [Symbol.iterator]() {
      return this;
    },
  };
}

/** A Durable Object's `ctx.storage`, SQLite only: the call's database, whose writes in one turn commit together. A
 * query's only reads (`reading`), so what it answers is what's written, and can be kept and asked again. */
function storage(reading = false) {
  const exec = (query, ...bindings) => {
    try {
      const { rows, written } = op_sql(task(), query, bindings, reading);
      return cursor(rows, written);
    } catch (e) {
      throw errorFrom(e?.message ?? String(e));
    }
  };
  const alarm = (op, at) => {
    try {
      return op_alarm(task(), op, at);
    } catch (e) {
      throw errorFrom(e?.message ?? String(e));
    }
  };
  const writes = () => {
    if (reading) throw new Error("A query only reads, so its answers can be kept and asked again: set an alarm in a mutation.");
  };
  return Object.freeze({
    sql: Object.freeze({
      exec,
      get databaseSize() {
        return exec("select page_count * page_size as size from pragma_page_count(), pragma_page_size()").one().size;
      },
    }),
    transactionSync(closure) {
      exec("savepoint one_transaction");
      try {
        const value = closure();
        exec("release one_transaction");
        return value;
      } catch (e) {
        exec("rollback to one_transaction");
        exec("release one_transaction");
        throw e;
      }
    },
    getAlarm: async () => alarm(0, 0),
    setAlarm: async (at) => void (writes(), alarm(1, Number(at instanceof Date ? at.getTime() : at))),
    deleteAlarm: async () => void (writes(), alarm(2, 0)),
  });
}

/** What a binding the server gives (`env.APPS`, `env.BLOBS`, ...) answers, from the platform the server runs. */
function platform(what, args = {}) {
  return binding("platform", { what, ...args });
}

/** A blob of the network's bucket, as an R2 object's body: its bytes stay in the host until they're read. */
function blobObject(r) {
  if (r === null) return null;
  const meta = { key: r.key, size: r.size, etag: r.etag, httpMetadata: r.httpMetadata ?? {} };
  if (r.blob === undefined) return Object.freeze(meta);
  const host = new HostBlob(r.blob);
  return Object.freeze({
    ...meta,
    get body() { return host.stream(); },
    arrayBuffer: () => host.arrayBuffer(),
    text: () => host.text(),
    json: async () => JSON.parse(await host.text()),
    bytes: () => host.bytes(),
  });
}

/** An artifact's blobs, with an R2 bucket's API. */
function artifact(name, of = "blobs") {
  return Object.freeze({
    name,
    head: async (key) => blobObject(await platform(`${of}.head`, { artifact: name, key })),
    get: async (key) => blobObject(await platform(`${of}.get`, { artifact: name, key })),
    async put(key, value, options = {}) {
      const body = await blob(value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : value);
      return blobObject(await platform(`${of}.put`, { artifact: name, key, blob: body.id, onlyIf: options.onlyIf, httpMetadata: options.httpMetadata }));
    },
    delete: async (keys) => void (await platform(`${of}.delete`, { artifact: name, keys: Array.isArray(keys) ? keys : [keys] })),
    list: (options = {}) => platform(`${of}.list`, { artifact: name, ...options }),
    reencrypt: () => platform(`${of}.reencrypt`, { artifact: name }),
    link: (key, options = {}) => platform(`${of}.link`, { artifact: name, key, ...options }),
  });
}

/** `env.ARTIFACTS`: every artifact's blobs by their paths (`<artifact>/<key>`), as `env.BLOBS` gives one's. */
function artifacts() {
  const { head, get, put, delete: remove, list } = artifact("", "artifacts");
  return Object.freeze({
    head,
    get,
    put,
    delete: remove,
    list: async (options) =>
      typeof options === "string" ? (await list({ prefix: options })).objects.map((o) => o.key) : list(options),
    move: (from, to) => platform("artifacts.move", { from, to }),
    // What One Core's `Bucket.remade/0` is: the compile cache, the apps' container images, and Basin Catalog's Iceberg telemetry tables, which aren't backed up.
    remade: Object.freeze(["cache/", "containers/", "__r2_data_catalog/"]),
  });
}

/** What an app's code imports from "one". */
class Actor {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
/** A refusal for what the caller asked or may do, which isn't a server error. */
class RefusedError extends Error {
  /** `status` is how a caller is told, where it isn't a plain refusal: `permission_denied`'s `NO_ACCESS` for no access. */
  constructor(message, status) {
    super(message);
    this.name = "RefusedError";
    if (status) {
      this.code = status.code;
      this.reason = status.reason;
    }
  }
}
/** An AIP-193 error a caller may retry. */
class StatusError extends Error {
  constructor({ code, reason, message }) {
    super(message);
    this.name = "StatusError";
    this.code = code;
    this.reason = reason;
  }
}
/** A tool's answer with pictures after it, as MCP's content: `structuredContent`, then an image block for each. */
class ToolResult {
  constructor(structuredContent, images) {
    this.structuredContent = structuredContent;
    this.images = images;
  }
}
const CATEGORIES = Object.freeze(["Connectors", "Privacy & Security", "Data", "AI", "Agent tools", "Devices", "Developer tools", "Utilities", "Admin"]);
// Each tool's place in its app's code, as written: a module's namespace lists its exports by name, and an app's tools
// are listed in the order it wrote them.
let written = 0;
const query = (def) => Object.freeze({ ...def, kind: "query", written: written++ });
const mutation = (def) => Object.freeze({ ...def, kind: "mutation", written: written++ });
const defineApp = (def) => Object.freeze({ ...def });
const schedule = (def) => Object.freeze({ ...def, kind: "schedule" });
const onEvent = (def) => Object.freeze({ ...def, kind: "event" });
const onHook = (def) => Object.freeze({ ...def, kind: "hook" });
const webhook = (def) => Object.freeze({ ...def, kind: "webhook" });
globalThis[Symbol.for("one.app")] = Object.freeze({
  query, mutation, defineApp, Actor, schedule, onEvent, onHook, webhook, RefusedError, StatusError, ToolResult, CATEGORIES,
});

/** The app's database Actor class: the one `defineApp({ database })` names, or the one Actor class it exports. */
function databaseClass(ns) {
  if (ns.app?.database) return Object.entries(ns).find(([, v]) => v === ns.app.database)?.[0] ?? ns.app.database.name;
  const actors = Object.entries(ns).filter(([, v]) => typeof v === "function" && v.prototype instanceof Actor);
  return actors.length === 1 ? actors[0][0] : undefined;
}

/** The app's actor class named `name`: one it exports, or the database it declares (`defineApp({ database })`). */
const actorClass = (ns, name) => ns[name] ?? (ns.app?.database?.name === name ? ns.app.database : undefined);

/**
 * A device's own bindings (`env.INSPECTOR`, `env.CHROME`, `env.DESKTOP`, `env.ACCESSIBILITY`, `env.SHELL`,
 * `env.FILES`, `env.MCP`, `env.DEVICE`), which any function is refused where this runtime isn't a device's.
 */
function deviceBindings(app) {
  const here = (name) => {
    if (HERE.device === null) throw new RefusedError(`env.${name} is a device's, and this runs on a server`);
    return HERE.device;
  };
  const stream = (r) => new HostBlob(r.blob).stream();
  return {
    INSPECTOR: Object.freeze({
      call: (op, args = {}) => (here("INSPECTOR"), platform("inspector.call", { op, args })),
    }),
    CHROME: Object.freeze({
      version: () => (here("CHROME"), platform("chrome.version")),
      async launch(session, options = {}) {
        here("CHROME");
        const userData = options.userData === undefined ? undefined : (await blob(options.userData)).id;
        await platform("chrome.launch", { session, headed: options.headed ?? false, blob: userData });
      },
      list: () => (here("CHROME"), platform("chrome.list")),
      send: (session, method, params = {}, options = {}) => (here("CHROME"), platform("chrome.send", { session, method, params, target: options.target })),
      quit: (session) => (here("CHROME"), platform("chrome.quit", { session })),
      packed: async (session) => (here("CHROME"), stream(await platform("chrome.packed", { session }))),
      close: async (session) => void (here("CHROME"), await platform("chrome.close", { session })),
      downloads: (session) => (here("CHROME"), platform("chrome.downloads", { session })),
      download: (session, name, options = {}) => (here("CHROME"), platform("chrome.download", { session, name, remove: options.remove ?? false })),
    }),
    DESKTOP: Object.freeze({
      call: (tool, args = {}, options = {}) => (here("DESKTOP"), platform("desktop.call", { tool, args, ...options })),
      openSettings: (link) => (here("DESKTOP"), platform("desktop.openSettings", { link })),
      secureInput: () => (here("DESKTOP"), platform("desktop.secureInput")),
      stream: (request) => (here("DESKTOP"), platform("desktop.stream", { request })),
    }),
    ACCESSIBILITY: Object.freeze({
      screen: () => (here("ACCESSIBILITY"), platform("accessibility.screen")),
      perform: (action, inputs = {}) => (here("ACCESSIBILITY"), platform("accessibility.perform", { action, inputs })),
    }),
    SHELL: Object.freeze({
      run: (command, options = {}) => (here("SHELL"), platform("shell.run", { command, ...options })),
    }),
    FILES: Object.freeze({
      async read(path) {
        here("FILES");
        const { blob: id, ...file } = await platform("files.read", { path });
        const body = new HostBlob(id);
        return { ...file, get body() { return body.stream(); } };
      },
      async write(path, body, options) {
        here("FILES");
        return platform("files.write", { path, blob: (await blob(body)).id, ...options });
      },
      copy: (from, to) => (here("FILES"), platform("files.copy", { from, to })),
      append: async (path, text) => void (here("FILES"), await platform("files.append", { path, text })),
      get folder() { return `${here("FILES").folder}/${app}`; },
    }),
    MCP: Object.freeze({
      call: (server, tool, args = {}) => (here("MCP"), platform("mcp.call", { server, tool, args })),
    }),
    DEVICE: Object.freeze({
      get name() { return here("DEVICE").name; },
      get os() { return here("DEVICE").os; },
      get sealingKey() { return here("DEVICE").sealingKey; },
      open: (sealed, handle) => (here("DEVICE"), platform("device.open", { sealed, handle })),
    }),
  };
}

const IMAGE_PIPELINE = Symbol("imagePipeline");

function imageResult(r) {
  const host = new HostBlob(r.blob);
  return Object.freeze({
    width: r.width,
    height: r.height,
    contentType: () => r.contentType,
    image: () => host.stream(),
    response: () => new Response(host, { headers: { "content-type": r.contentType } }),
  });
}

async function resolveImageSteps(steps) {
  const out = [];
  for (const step of steps) {
    if (step.kind === "drawImage") {
      const over = step.overlay;
      if (over && typeof over === "object" && IMAGE_PIPELINE in over) {
        const p = over[IMAGE_PIPELINE];
        out.push({
          kind: "drawImage",
          blob: (await blob(p.source)).id,
          input: p.input,
          steps: await resolveImageSteps(p.steps),
          ...step.options,
        });
      } else {
        out.push({
          kind: "drawImage",
          blob: (await blob(over)).id,
          input: {},
          steps: [],
          ...step.options,
        });
      }
    } else {
      out.push(step);
    }
  }
  return out;
}

function imageTransformer(source, input = {}, steps = []) {
  return Object.freeze({
    [IMAGE_PIPELINE]: { source, input, steps },
    transform(options) {
      return imageTransformer(source, input, [...steps, { kind: "transform", ...options }]);
    },
    draw(overlayOrRect, options) {
      if (
        overlayOrRect &&
        typeof overlayOrRect === "object" &&
        !(overlayOrRect instanceof HostBlob) &&
        !(overlayOrRect instanceof Uint8Array) &&
        !(overlayOrRect instanceof ArrayBuffer) &&
        typeof overlayOrRect.getReader !== "function" &&
        !(IMAGE_PIPELINE in overlayOrRect)
      ) {
        return imageTransformer(source, input, [...steps, { kind: "drawRect", ...overlayOrRect }]);
      }
      return imageTransformer(source, input, [...steps, { kind: "drawImage", overlay: overlayOrRect, options: options ?? {} }]);
    },
    async output(options = {}) {
      const id = (await blob(source)).id;
      const resolved = await resolveImageSteps(steps);
      return imageResult(await binding("images", { op: "transform", blob: id, input, steps: resolved, output: options }));
    },
  });
}

const IMAGES = Object.freeze({
  async info(source) {
    return binding("images", { op: "info", blob: (await blob(source)).id });
  },
  input(source, options = {}) {
    return imageTransformer(source, options);
  },
  async pdf(pages) {
    const blobs = await Promise.all(Array.from(pages, async (p) => (await blob(p)).id));
    return imageResult(await binding("images", { op: "pdf", blobs }));
  },
});

/** The bindings in `env` for a version of an app, a call's subject, and whether its function is a query, which only reads: its database's, and the queries it calls. */
function bindingsFor(ns, app, subject, reading = false) {
  const cls = databaseClass(ns);
  const db = storage(reading);
  const env = {
    FETCH: fetch,
    IMAGES,
    ASSETS: Object.freeze({
      // The files deployed with the app, by their paths in its code's folder, as Workers' static assets.
      async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : String(input), "https://assets.invalid/");
        const r = await platform("assets.fetch", { path: decodeURIComponent(url.pathname) });
        return new Response(r.blob === undefined ? null : new HostBlob(r.blob), { status: r.status, headers: r.headers });
      },
    }),
    // An app whose data is the network's (`own: "network"`) has one database, its methods' too.
    DB: cls === undefined ? db : new Proxy(database(app, cls, ns.app?.own === "network" ? "network" : subject), { get: (rpc, k) => (k in db ? db[k] : rpc[k]) }),
    BLOBS: Object.freeze({
      ...artifact(""),
      // Its subject's own artifact of this app, or the network's for an app whose data is the network's (`own`), by the
      // name others open it with.
      name: `${ns.app?.own === "network" ? "network" : (subject ?? "network")}/own/${app}`,
      create: async (id) => artifact((await platform("blobs.create", { id })).name),
      open: async (name, relation = "viewer") => artifact((await platform("blobs.open", { name, relation })).name),
    }),
    APPS: Object.freeze({
      call: async (app, tool, args = {}, options = {}) =>
        answered(await platform("apps.call", { app, tool, args, idempotencyKey: options.idempotencyKey, subject: options.subject, reading })),
      list: (options = {}) => platform("apps.list", options),
      deployed: () => platform("apps.deployed"),
      deploy: (name, from) => platform("apps.deploy", { name, from }),
      skills: () => platform("apps.skills"),
      readSkill: (uri) => platform("apps.readSkill", { uri }),
    }),
    HOOKS: Object.freeze({
      collect: (hook, about, options = {}) => platform("hooks.collect", { hook, about, subject: options.subject }),
      validate: (hook, about) => platform("hooks.validate", { hook, about }),
      mutate: (hook, about) => platform("hooks.mutate", { hook, about }),
    }),
    DEVICES: Object.freeze({
      list: (options = {}) => platform("devices.list", options),
      owner: (device) => platform("devices.owner", { device }),
      call: (device, tool, args = {}) => platform("devices.call", { device, tool, args }),
    }),
    NETWORK: Object.freeze({
      address: NETWORK.address,
      self: NETWORK.self,
      program: () => platform("network.program"),
      servers: () => platform("network.servers"),
      active: () => platform("network.active"),
      firstOwner: () => platform("network.firstOwner"),
      setOwner: (change, owner) => platform("network.setOwner", { change, owner }),
    }),
    ...deviceBindings(app),
  };
  return Object.freeze({ ...env, ...serverBindings(ns.app) });
}

/**
 * What only a server gives: its runtime's view of the calls (`env.RUNTIME`), its environment (`env.ENVIRONMENT`), the
 * app's container (`env.CONTAINER`), its telemetry (`env.TELEMETRY`) and the push services (`env.PUSH`).
 */
function serverBindings(app) {
  const declared = app?.environment ?? {};
  return {
    // The network's edge, asked as this server, which it believes as one of the network's own; never asked again by itself.
    EDGE: Object.freeze({
      async fetch(path, init = {}) {
        const { status, body } = await platform("edge.fetch", { path, body: typeof init.body === "string" ? init.body : "" });
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      },
    }),
    USERS: Object.freeze({
      firstOwner: () => platform("users.firstOwner"),
      rename: (from, to) => platform("users.rename", { from, to }),
    }),
    // The Vault's secrets, which only the network's edge opens: each answers what it made, never a secret.
    SECRETS: Object.freeze({
      seal: (item, fields, hosts) => platform("secrets.seal", { item, fields, hosts }),
      handOver: (secret, to) => platform("secrets.handOver", { secret, to }),
      jwt: (key, claims) => platform("secrets.jwt", { key, claims }),
      async crypt(what, key, data, aad) {
        const answer = await platform("secrets.crypt", { op: what, key, data: new Uint8Array(data).toBase64(), aad });
        return Uint8Array.fromBase64(answer).buffer;
      },
      token: (item, request) => platform("secrets.token", { item, request }),
      async fetch(item, fields, request) {
        const r = await platform("secrets.fetch", { item, fields, request });
        const response = new Response(new HostBlob(r.blob), { status: r.status, headers: r.headers ?? {} });
        return { response, unproven: r.unproven ?? null };
      },
    }),
    RUNTIME: Object.freeze({
      app: (name, subject) => platform("runtime.app", { name, subject }),
      isolates: (options) => platform("runtime.isolates", options),
      follow: (options) => platform("runtime.follow", options),
      trace: (options) => platform("runtime.trace", options),
      wall: (server) => platform("runtime.wall", { server }),
    }),
    ARTIFACTS: artifacts(),
    ENVIRONMENT: Object.freeze({
      get(name) {
        if (!Object.hasOwn(declared, name)) throw new RefusedError(`${name} isn't in the app's environment: its manifest lists what it reads`);
        return op_environment(task(), name);
      },
    }),
    CONTAINER: Object.freeze({
      async start(path, options = {}) {
        await platform("container.start", { path, ...options });
        return Object.freeze({
          async fetch(at, init = {}) {
            const { url } = await platform("container.start", { path, ...options, used: true });
            // Its address may have a path of its own, as on the network's Cloudflare server (`/c/<name>`), which
            // `at` goes under.
            return fetch(`${url}${at.startsWith("/") ? "" : "/"}${at}`, init);
          },
        });
      },
      stop: async (path) => void (await platform("container.stop", { path })),
    }),
    TELEMETRY: Object.freeze({
      record: async (records, attributes = {}) => void (await platform("telemetry.record", { records, attributes })),
      query: (sql) => platform("telemetry.query", { sql }),
    }),
    PUSH: Object.freeze({
      send: (devices, notification) => platform("push.send", { devices, notification }),
      xWing: (key, signed) => platform("push.xWing", { key, signed }),
    }),
    PROGRAM: Object.freeze({
      folder: NETWORK.folder === null ? null : `${NETWORK.folder}/${app?.name}`,
      async output(command, options = {}) {
        const stdin = options.stdin === undefined ? undefined : (await blob(options.stdin)).id;
        const { args = [], cwd = null, env = {} } = options;
        const r = await platform("program.output", { command, args, cwd, env, blob: stdin });
        const err = Uint8Array.fromBase64(r.stderr);
        const stderr = new streams.ReadableStream({ start(c) { c.enqueue(err); c.close(); } });
        return { code: r.code, stdout: new HostBlob(r.blob).stream(), stderr };
      },
      start: (name, command, { args = [], cwd = null, env = {} } = {}) => platform("program.start", { name, command, args, cwd, env }),
      stop: async (name) => void (await platform("program.stop", { name })),
      write: async (name, input) => void (await platform("program.write", { name, blob: (await blob(input)).id })),
      async read(name) {
        const r = await platform("program.read", { name });
        const stdout = r.blob === undefined ? new Uint8Array() : await new HostBlob(r.blob).bytes();
        return r.code === null ? { stdout } : { stdout, code: r.code, stderr: r.stderr };
      },
    }),
    NOTIFY: Object.freeze({
      send: async (n) => void (await platform("notify.send", n)),
    }),
    EVENTS: Object.freeze({
      emit: async (event, payload, options = {}) => void (await platform("events.emit", { event, payload, ...options })),
      subscribed: async (event) => void (await platform("events.subscribed", { event })),
    }),
    WEBHOOKS: Object.freeze({
      create: (name) => platform("webhooks.create", { name }),
      delete: async (name) => void (await platform("webhooks.delete", { name })),
    }),
  };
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

/** What the runtime says of where it runs, set as it starts (`network`): the network's address, this server's key
 * (`env.NETWORK.self`), and the device it's on, if it's a device's: its name, system, sealing key and the folder its apps' folders are in. */
const NETWORK = { address: null, self: null, folder: null };
const HERE = { device: null };

/** A call's context: who it's for and who asked, and the work it hands `waitUntil` (`waiting`). */
function contextFor(subject, caller, waiting = []) {
  const controller = new abortSignal.AbortController();
  return Object.freeze({
    subject,
    caller,
    signal: controller.signal,
    progress() {},
    elicit: async () => ({ action: "cancel" }),
    changed() {},
    waitUntil: (promise) => void waiting.push(promise),
    owns: (of) => platform("owns", { subject: of }),
  });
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
  // A Request is what it says (`aws4fetch` signs one), where `init` overrides it.
  const request = input instanceof Request ? input : null;
  const href = typeof input === "string" ? input : input instanceof url.URL ? input.href : input.url;
  const headers = {};
  for (const [k, v] of new Headers(init.headers ?? request?.headers ?? {})) headers[k] = v;
  init = { ...init, body: init.body ?? request?.body };
  // Form fields go as the Fetch standard sends them: their text, typed as a form where nothing says otherwise.
  if (init.body instanceof url.URLSearchParams) {
    headers["content-type"] ??= "application/x-www-form-urlencoded;charset=UTF-8";
    init.body = init.body.toString();
  }
  const args = { url: href, method: init.method ?? request?.method ?? "GET", headers };
  if (typeof init.vault === "string") args.vault = init.vault;
  if (typeof init.account === "string") args.account = init.account;
  if (init.query != null) args.query = init.query;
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
  get body() { return this.#body instanceof HostBlob ? this.#body.stream() : null; }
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

/** A binding's failure as the error it was: a refusal or a status from another app or the server stays one. */
function errorFrom(text) {
  let why;
  try {
    why = JSON.parse(text);
  } catch {
    return new Error(text);
  }
  if (why?.name === "RefusedError") return new RefusedError(why.message, why.code ? why : undefined);
  // No access is a refusal, which an app catches as one, and its caller is told as One Core tells it.
  if (why?.name === "StatusError" && why.reason === "NO_ACCESS") return new RefusedError(why.message, why);
  if (why?.name === "StatusError") return new StatusError(why);
  return new Error(why?.message ?? text);
}

/** Another app's answer as its code gave it, from `plain`'s: a `ToolResult`, or a `Response` for a file. */
function answered(value) {
  if (value?.$result) return new ToolResult(value.$result.structuredContent, value.$result.images);
  if (value?.$file) return new Response(Uint8Array.fromBase64(value.$file.base64), { headers: { "content-type": value.$file.mimeType } });
  return value;
}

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
      database: databaseClass(ns),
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
function start(t, code, kind, actor, member, args, subject, caller) {
  const previous = core.getAsyncContext();
  core.setAsyncContext(t);
  try {
    const { ns, app } = codes.get(code);
    const a = core.deserialize(args);
    const waiting = [];
    let result;
    if (kind === 0) {
      const fn = ns[member];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${member}`);
      const env = bindingsFor(ns, app, subject, fn.kind === "query");
      const ctx = contextFor(subject, caller === null ? null : JSON.parse(caller), waiting);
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
        instance = new (actorClass(made.ns, p.cls))(state, bindingsFor(made.ns, made.app, p.name));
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
  network: (said) => {
    const { address = null, key = null, folder = null, device = null } = JSON.parse(said);
    NETWORK.address = address;
    NETWORK.self = key;
    NETWORK.folder = folder;
    HERE.device = device;
  },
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
