// The `one` package: what an app imports from "one", and the bindings it's handed in `env`, built here once for every
// host (this runtime's V8, a Worker, QuickJS on a device) over the few primitives each host gives (`install`): its
// Actor's SQLite, fetch, one call of a service, an actor's method, a timer, the time, randomness and bytes it keeps.
// Only Web APIs are used beyond them. Each primitive a call asks goes through `ask` or `wait`, which record what it got
// where the call is recorded, and hand it back where it's replayed (`recording`).

/** The host's primitives (`install`). */
let host = null;
/** The running call's recording, or null where it isn't recorded. */
let current = () => null;

/**
 * Hands this package the host's primitives, and how to find the running call's recording:
 * - `sql(query, params, reading)`, giving `{ rows, written }` at once, and `alarm(op, at)`, a promise, in the call's
 *   database;
 * - `fetch(request)`, giving `{ status, headers, blob }`, `call(what, args)` (a service: another app, the network's platform,
 *   a device), `actor(to, method, args)` and `sleep(ms)`, each a promise;
 * - `time()` (ms since the Unix epoch), `random()`, `randomBytes(n)` (an array of numbers), `environment(name)`;
 * - `blob(parts)`, giving an id, `read(id, at, len)`, `size(id)`: bytes kept in the host for the call, read in parts.
 * A primitive fails with an Error, or a `RefusedError` or `StatusError` for what another part refused.
 */
export function install(primitives, running) {
  host = primitives;
  current = running;
}

/**
 * A call's recording: what each primitive it asks got, kept in `log` (`{ call, order, name, args, got | failed }`,
 * `call` the n-th primitive it asked, `order` the n-th answer that waited to come back, `null` for one answered at
 * once). Given the `log` of a run of it, it replays that run instead: each primitive is handed what it got then, and
 * each that waited in the order it came back, one per turn.
 */
export function recording(log = null) {
  return { log: [], replay: log, calls: 0, returned: 0, next: 0, waiting: new Map(), turning: false };
}

/** Why a primitive failed, as text to keep: what `errorFrom` makes the same error from. */
function why(e) {
  return e instanceof Error ? JSON.stringify({ name: e.name, message: e.message, code: e.code, reason: e.reason }) : String(e);
}

function asked(r, call, name, args) {
  const e = r.replay[call];
  if (e?.name === name && JSON.stringify(e.args) === JSON.stringify(args ?? null)) return e;
  throw new Error(`replay: the call asked for ${name} ${JSON.stringify(args)} where it asked for ${e ? `${e.name} ${JSON.stringify(e.args)}` : "nothing"}`);
}

/** Throws where this host hasn't the primitive: the function reaches what's elsewhere, so its placement is wrong. */
function reachable(name) {
  if (typeof host[name] !== "function") throw elsewhere(`This ${here()} has no ${name}: a function that reaches it is placed where it is (its placement).`);
}

/** A primitive that answers at once. */
function ask(name, args, primitive) {
  reachable(name);
  const r = current();
  if (r === null) return primitive();
  const call = r.calls++;
  if (r.replay) {
    const e = asked(r, call, name, args);
    r.log.push(e);
    if ("failed" in e) throw errorFrom(e.failed);
    return e.got;
  }
  const entry = { call, order: null, name, args: args ?? null };
  r.log.push(entry);
  try {
    return (entry.got = primitive());
  } catch (e) {
    entry.failed = why(e);
    throw e;
  }
}

/** A primitive that waits. */
function wait(name, args, primitive) {
  try {
    reachable(name);
  } catch (e) {
    return Promise.reject(e);
  }
  const r = current();
  if (r === null) return primitive();
  const call = r.calls++;
  if (r.replay) {
    let e;
    try {
      e = asked(r, call, name, args);
    } catch (failed) {
      return Promise.reject(failed);
    }
    r.log.push(e);
    return new Promise((resolve, reject) => {
      r.waiting.set(e.order, () => ("failed" in e ? reject(errorFrom(e.failed)) : resolve(e.got)));
      turn(r);
    });
  }
  const entry = { call, order: null, name, args: args ?? null };
  r.log.push(entry);
  let answer;
  try {
    answer = primitive();
  } catch (e) {
    answer = Promise.reject(e);
  }
  return answer.then(
    (got) => ((entry.order = r.returned++), (entry.got = got)),
    (e) => {
      entry.order = r.returned++;
      entry.failed = why(e);
      throw e;
    },
  );
}

/** Replaying, hands the next answer that came back, in a turn of its own once it's asked for. */
function turn(r) {
  if (r.turning || !r.waiting.has(r.next)) return;
  r.turning = true;
  host.sleep(0).then(() => {
    const hand = r.waiting.get(r.next);
    r.waiting.delete(r.next);
    r.next++;
    r.turning = false;
    hand();
    turn(r);
  });
}

// Time and randomness, as the Web's globals read them.
export const time = () => ask("time", null, () => host.time());
export const random = () => ask("random", null, () => host.random());
export const randomBytes = (n) => ask("randomBytes", n, () => host.randomBytes(n));
export const sleep = (ms) => wait("sleep", ms, () => host.sleep(ms));

/** What a service the host reaches answers (`env.APPS`, `env.BLOBS` and the rest): the network's platform, a device, an app. */
function call(what, args = {}) {
  return wait("call", { what, ...args }, () => host.call(what, args));
}

/** Bytes kept in the host: read in parts, streamed, or handed to a binding, never all in the heap unless asked. */
export class HostBlob {
  #id;
  #size;
  constructor(id) {
    this.#id = id;
    this.#size = host.size(id);
  }
  get id() { return this.#id; }
  get size() { return this.#size; }
  get type() { return ""; }
  async bytes() {
    const stream = host.stream?.(this.#id);
    if (stream) {
      host.release?.(this.#id);
      const parts = [];
      let total = 0;
      for await (const part of stream) {
        parts.push(part);
        total += part.byteLength;
      }
      const out = new Uint8Array(total);
      let at = 0;
      for (const part of parts) (out.set(part, at), (at += part.byteLength));
      return out;
    }
    const out = host.read(this.#id, 0, this.#size);
    host.release?.(this.#id);
    return out;
  }
  async arrayBuffer() { return (await this.bytes()).buffer; }
  async text() { return new TextDecoder().decode(await this.bytes()); }
  /** Its bytes 64 KiB at a time, or the host's stream directly where it kept one. A binding handed the stream unread is handed the blob, so they never enter the heap. */
  stream() {
    const direct = host.stream?.(this.#id);
    if (direct) {
      hosted.set(direct, this);
      return direct;
    }
    const id = this.#id, size = this.#size;
    let at = 0;
    const stream = new ReadableStream({
      pull(c) {
        if (at >= size) {
          host.release?.(id);
          return c.close();
        }
        const part = host.read(id, at, 65536);
        at += part.length;
        c.enqueue(part);
      },
      cancel() {
        host.release?.(id);
      },
    });
    hosted.set(stream, this);
    return stream;
  }
}
const hosted = new WeakMap();

/** Bytes or text as a blob in the host, from parts or a stream of them, to send as a request's body; it goes when its
 * call is answered. */
export async function blob(from) {
  if (from instanceof HostBlob) return from;
  if (hosted.has(from) && !from.locked) return hosted.get(from);
  const parts = [];
  const add = (p) => parts.push(typeof p === "string" ? new TextEncoder().encode(p) : p instanceof ArrayBuffer ? new Uint8Array(p) : p);
  if (typeof from?.getReader === "function") {
    for await (const p of from) add(p);
  } else {
    for (const p of Array.isArray(from) ? from : [from]) add(p);
  }
  return new HostBlob(host.blob(parts));
}

/** The app's database Actor for a subject: its RPC methods, each called by message wherever it lives. */
function database(app, cls, subject) {
  const to = { app, class: cls, name: subject ?? "network" };
  return new Proxy({}, {
    get: (_, method) =>
      method === "then" || typeof method !== "string"
        ? undefined
        : (...args) => wait("actor", { to, method, args }, () => host.actor(to, method, args)),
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
export function storage(reading = false) {
  const exec = (query, ...bindings) => {
    const { rows, written } = ask("sql", { sql: query, params: bindings }, () => host.sql(query, bindings, reading));
    return cursor(rows, written);
  };
  const alarm = (op, at) => wait("alarm", { op, at }, () => host.alarm(op, at));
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
      // A host whose SQLite refuses `savepoint` (a Durable Object's) runs the closure in its own transaction.
      if (host.transactionSync) return host.transactionSync(closure);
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
    getAlarm: () => alarm(0, 0),
    setAlarm: async (at) => void (writes(), await alarm(1, Number(at instanceof Date ? at.getTime() : at))),
    deleteAlarm: async () => void (writes(), await alarm(2, 0)),
  });
}

/** A blob of the network's bucket, as an R2 object's body: its bytes stay in the host until they're read. */
function blobObject(r) {
  if (r === null) return null;
  const meta = { key: r.key, size: r.size, etag: r.etag, httpMetadata: r.httpMetadata ?? {} };
  if (r.blob === undefined) return Object.freeze(meta);
  const kept = new HostBlob(r.blob);
  return Object.freeze({
    ...meta,
    get body() { return kept.stream(); },
    arrayBuffer: () => kept.arrayBuffer(),
    text: () => kept.text(),
    json: async () => JSON.parse(await kept.text()),
    bytes: () => kept.bytes(),
  });
}

/** An artifact's blobs, with an R2 bucket's API. */
function artifact(name, of = "blobs") {
  return Object.freeze({
    name,
    head: async (key) => blobObject(await call(`${of}.head`, { artifact: name, key })),
    get: async (key) => blobObject(await call(`${of}.get`, { artifact: name, key })),
    async put(key, value, options = {}) {
      const body = await blob(value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : value);
      return blobObject(await call(`${of}.put`, { artifact: name, key, blob: body.id, onlyIf: options.onlyIf, httpMetadata: options.httpMetadata }));
    },
    delete: async (keys) => void (await call(`${of}.delete`, { artifact: name, keys: Array.isArray(keys) ? keys : [keys] })),
    list: (options = {}) => call(`${of}.list`, { artifact: name, ...options }),
    reencrypt: () => call(`${of}.reencrypt`, { artifact: name }),
    link: (key, options = {}) => call(`${of}.link`, { artifact: name, key, ...options }),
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
    move: (from, to) => call("artifacts.move", { from, to }),
    // What One Core's `Bucket.remade/0` is: the compile cache, the apps' container images, and Basin Catalog's Iceberg telemetry tables, which aren't backed up.
    remade: Object.freeze(["cache/", "containers/", "__r2_data_catalog/"]),
  });
}

export class Actor {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}
/** A refusal for what the caller asked or may do, which isn't a server error. */
export class RefusedError extends Error {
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
export class StatusError extends Error {
  constructor({ code, reason, message }) {
    super(message);
    this.name = "StatusError";
    this.code = code;
    this.reason = reason;
  }
}
/** A tool's answer with pictures after it, as MCP's content: `structuredContent`, then an image block for each. */
export class ToolResult {
  constructor(structuredContent, images) {
    this.structuredContent = structuredContent;
    this.images = images;
  }
}
export const CATEGORIES = Object.freeze(["Connectors", "Privacy & Security", "Data", "AI", "Agent tools", "Devices", "Developer tools", "Utilities", "Admin"]);
// Each tool's place in its app's code, as written: a module's namespace lists its exports by name, and an app's tools
// are listed in the order it wrote them.
let written = 0;
export const query = (def) => Object.freeze({ ...def, kind: "query", written: written++ });
export const mutation = (def) => Object.freeze({ ...def, kind: "mutation", written: written++ });
/** Where a function may run (`fn`). */
const PLACEMENTS = Object.freeze(["device", "server", "smart"]);
/**
 * A function, as an app writes one: `run(args, env, ctx)` is what it does, `readOnly` says it only reads (a query,
 * else a mutation), and `placement` is where it may run: the caller's `"device"`, where it reaches nothing of the
 * network's (no Actor data, no server binding), or the `"server"`, where its Actor and data are. `"smart"`, the
 * default, is the server, or the device whose own bindings it reaches.
 */
export function fn({ run, readOnly = false, placement = "smart", ...def }) {
  if (!PLACEMENTS.includes(placement)) throw new TypeError(`placement is ${PLACEMENTS.join(", ")}, not ${placement}`);
  return Object.freeze({ ...def, placement, handler: run, kind: readOnly ? "query" : "mutation", written: written++ });
}

/** Whether this host is a device's or the network's server. */
export const here = () => (HERE.device === null ? "server" : "device");

/** Whether a host (`here`) runs a function written with `fn`: one placed on a device runs on a device, one placed on the server on the server, and a `smart` one on either, where it fails at the first primitive its host lacks. */
export const serves = (def, at) => {
  const placement = def.placement ?? "smart";
  return placement === "smart" || (placement === "device") === (at === "device");
};

/** Why a host doesn't run what it was given: it's placed where this host isn't, and is handed on. */
export const elsewhere = (message) => new StatusError({ code: "failed_precondition", reason: "ELSEWHERE", message });
export const defineApp = (def) => Object.freeze({ ...def });
export const schedule = (def) => Object.freeze({ ...def, kind: "schedule" });
export const onEvent = (def) => Object.freeze({ ...def, kind: "event" });
export const onHook = (def) => Object.freeze({ ...def, kind: "hook" });
export const webhook = (def) => Object.freeze({ ...def, kind: "webhook" });

/** A binding's failure as the error it was: a refusal or a status from another app or the server stays one. */
export function errorFrom(text) {
  let said;
  try {
    said = JSON.parse(text);
  } catch {
    return new Error(text);
  }
  if (said?.name === "RefusedError") return new RefusedError(said.message, said.code ? said : undefined);
  // No access is a refusal, which an app catches as one, and its caller is told as One Core tells it.
  if (said?.name === "StatusError" && said.reason === "NO_ACCESS") return new RefusedError(said.message, said);
  if (said?.name === "StatusError") return new StatusError(said);
  return new Error(said?.message ?? text);
}

/** Another app's answer as its code gave it, from the plain data it came as: a `ToolResult`, or a `Response` for a file. */
function answered(value) {
  if (value?.$result) return new ToolResult(value.$result.structuredContent, value.$result.images);
  if (value?.$file) return new Response(Uint8Array.fromBase64(value.$file.base64), { headers: { "content-type": value.$file.mimeType } });
  return value;
}

/** The app's database Actor class: the one `defineApp({ database })` names, or the one Actor class it exports. */
export function databaseClass(ns) {
  if (ns.app?.database) return Object.entries(ns).find(([, v]) => v === ns.app.database)?.[0] ?? ns.app.database.name;
  const actors = Object.entries(ns).filter(([, v]) => typeof v === "function" && v.prototype instanceof Actor);
  return actors.length === 1 ? actors[0][0] : undefined;
}

/** The app's actor class named `name`: one it exports, or the database it declares (`defineApp({ database })`). */
export const actorClass = (ns, name) => ns[name] ?? (ns.app?.database?.name === name ? ns.app.database : undefined);

/** What the host says of where it runs: the network's address, this server's key (`env.NETWORK.self`), and the device
 * it's on, if it's a device's: its name, system, sealing key and the folder its apps' folders are in. */
const NETWORK = { address: null, self: null, folder: null };
const HERE = { device: null };

export function network({ address = null, key = null, folder = null, device = null }) {
  NETWORK.address = address;
  NETWORK.self = key;
  NETWORK.folder = folder;
  HERE.device = device;
}

/**
 * A device's own bindings (`env.INSPECTOR`, `env.CHROME`, `env.DESKTOP`, `env.ACCESSIBILITY`, `env.SHELL`,
 * `env.FILES`, `env.MCP`, `env.DEVICE`), which a device runs, as this host does where it's the device's, and a server
 * asks one of its person's for (`runtime_op`). What only the device itself knows, its folder, name, system and key, is
 * refused where this host isn't a device's.
 */
function deviceBindings(app) {
  const itself = (name) => {
    if (HERE.device === null) throw new RefusedError(`env.${name} here is the device's own, and this runs on a server`);
    return HERE.device;
  };
  const stream = (r) => new HostBlob(r.blob).stream();
  return {
    INSPECTOR: Object.freeze({
      call: (op, args = {}) => call("inspector.call", { op, args }),
    }),
    CHROME: Object.freeze({
      version: () => call("chrome.version"),
      async launch(session, options = {}) {
        const userData = options.userData === undefined ? undefined : (await blob(options.userData)).id;
        await call("chrome.launch", { session, headed: options.headed ?? false, blob: userData });
      },
      list: () => call("chrome.list"),
      send: (session, method, params = {}, options = {}) => call("chrome.send", { session, method, params, target: options.target }),
      quit: (session) => call("chrome.quit", { session }),
      packed: async (session) => stream(await call("chrome.packed", { session })),
      close: async (session) => void (await call("chrome.close", { session })),
      downloads: (session) => call("chrome.downloads", { session }),
      download: (session, name, options = {}) => call("chrome.download", { session, name, remove: options.remove ?? false }),
    }),
    DESKTOP: Object.freeze({
      call: (tool, args = {}, options = {}) => call("desktop.call", { tool, args, ...options }),
      openSettings: (link) => call("desktop.openSettings", { link }),
      secureInput: () => call("desktop.secureInput"),
      stream: (request) => call("desktop.stream", { request }),
    }),
    ACCESSIBILITY: Object.freeze({
      screen: () => call("accessibility.screen"),
      perform: (action, inputs = {}) => call("accessibility.perform", { action, inputs }),
    }),
    SHELL: Object.freeze({
      run: (command, options = {}) => call("shell.run", { command, ...options }),
    }),
    FILES: Object.freeze({
      async read(path) {
        const { blob: id, ...file } = await call("files.read", { path });
        const body = new HostBlob(id);
        return { ...file, get body() { return body.stream(); } };
      },
      async write(path, body, options) {
        return call("files.write", { path, blob: (await blob(body)).id, ...options });
      },
      copy: (from, to) => call("files.copy", { from, to }),
      append: async (path, text) => void (await call("files.append", { path, text })),
      get folder() { return `${itself("FILES").folder}/${app}`; },
    }),
    MCP: Object.freeze({
      call: (server, tool, args = {}) => call("mcp.call", { server, tool, args }),
    }),
    DEVICE: Object.freeze({
      get name() { return itself("DEVICE").name; },
      get os() { return itself("DEVICE").os; },
      get sealingKey() { return itself("DEVICE").sealingKey; },
      open: (sealed, handle) => call("device.open", { sealed, handle }),
    }),
  };
}

const IMAGE_PIPELINE = Symbol("imagePipeline");

function imageResult(r) {
  const kept = new HostBlob(r.blob);
  return Object.freeze({
    width: r.width,
    height: r.height,
    contentType: () => r.contentType,
    image: () => kept.stream(),
    response: () => new Response(kept.stream(), { headers: { "content-type": r.contentType } }),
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
      return imageResult(await call("images", { op: "transform", blob: id, input, steps: resolved, output: options }));
    },
  });
}

const IMAGES = Object.freeze({
  async info(source) {
    return call("images", { op: "info", blob: (await blob(source)).id });
  },
  input(source, options = {}) {
    return imageTransformer(source, options);
  },
  async pdf(pages) {
    const blobs = await Promise.all(Array.from(pages, async (p) => (await blob(p)).id));
    return imageResult(await call("images", { op: "pdf", blobs }));
  },
});

/**
 * fetch, through the host, so it makes the request (and the edge's Vault can add a secret to it). A body goes from the
 * host, and the response's body stays there until it's read.
 */
export async function fetch(input, init = {}) {
  // A Request is what it says (`aws4fetch` signs one), where `init` overrides it.
  const request = input instanceof Request ? input : null;
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers = {};
  for (const [k, v] of new Headers(init.headers ?? request?.headers ?? {})) headers[k] = v;
  init = { ...init, body: init.body ?? request?.body };
  // Form fields go as the Fetch standard sends them: their text, typed as a form where nothing says otherwise.
  if (init.body instanceof URLSearchParams) {
    headers["content-type"] ??= "application/x-www-form-urlencoded;charset=UTF-8";
    init.body = init.body.toString();
  }
  const args = { url: href, method: init.method ?? request?.method ?? "GET", headers };
  if (typeof init.vault === "string") args.vault = init.vault;
  if (typeof init.account === "string") args.account = init.account;
  if (init.query != null) args.query = init.query;
  if (typeof init.body === "string") args.body = init.body;
  else if (init.body != null) args.blob = (await blob(init.body)).id;
  const r = await wait("fetch", args, () => host.fetch(args));
  return new Response(new HostBlob(r.blob).stream(), { status: r.status, headers: r.headers });
}

/** The bindings in `env` for a version of an app, a call's subject, and whether its function is a query, which only
 * reads: its database's, and the queries it calls. */
export function env(ns, app, subject, reading = false) {
  const cls = databaseClass(ns);
  const db = storage(reading);
  const bindings = {
    FETCH: fetch,
    IMAGES,
    ASSETS: Object.freeze({
      // The files deployed with the app, by their paths in its code's folder, as Workers' static assets.
      async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : String(input), "https://assets.invalid/");
        const r = await call("assets.fetch", { path: decodeURIComponent(url.pathname) });
        return new Response(r.blob === undefined ? null : new HostBlob(r.blob).stream(), { status: r.status, headers: r.headers });
      },
    }),
    // An app whose data is the network's (`own: "network"`) has one database, its methods' too.
    DB: cls === undefined ? db : new Proxy(database(app, cls, ns.app?.own === "network" ? "network" : subject), { get: (rpc, k) => (k in db ? db[k] : rpc[k]) }),
    BLOBS: Object.freeze({
      ...artifact(""),
      // Its subject's own artifact of this app, or the network's for an app whose data is the network's (`own`), by the
      // name others open it with.
      name: `${ns.app?.own === "network" ? "network" : (subject ?? "network")}/own/${app}`,
      create: async (id) => artifact((await call("blobs.create", { id })).name),
      open: async (name, relation = "viewer") => artifact((await call("blobs.open", { name, relation })).name),
    }),
    APPS: Object.freeze({
      call: async (app, tool, args = {}, options = {}) =>
        answered(await call("apps.call", { app, tool, args, idempotencyKey: options.idempotencyKey, subject: options.subject, reading })),
      list: (options = {}) => call("apps.list", options),
      deployed: () => call("apps.deployed"),
      deploy: (name, from) => call("apps.deploy", { name, from }),
      skills: () => call("apps.skills"),
      readSkill: (uri) => call("apps.readSkill", { uri }),
    }),
    HOOKS: Object.freeze({
      collect: (hook, about, options = {}) => call("hooks.collect", { hook, about, subject: options.subject }),
      validate: (hook, about) => call("hooks.validate", { hook, about }),
      mutate: (hook, about) => call("hooks.mutate", { hook, about }),
    }),
    DEVICES: Object.freeze({
      list: (options = {}) => call("devices.list", options),
      owner: (device) => call("devices.owner", { device }),
      call: (device, tool, args = {}) => call("devices.call", { device, tool, args }),
    }),
    NETWORK: Object.freeze({
      address: NETWORK.address,
      self: NETWORK.self,
      program: () => call("network.program"),
      servers: () => call("network.servers"),
      active: () => call("network.active"),
      firstOwner: () => call("network.firstOwner"),
    }),
    ...deviceBindings(app),
  };
  return Object.freeze({ ...bindings, ...serverBindings(ns.app) });
}

/**
 * What only a server gives: its environment (`env.ENVIRONMENT`), the
 * app's container (`env.CONTAINER`), its telemetry (`env.TELEMETRY`) and the push services (`env.PUSH`).
 */
function serverBindings(app) {
  const declared = app?.environment ?? {};
  return {
    // The network's edge, asked as this server, which it believes as one of the network's own; never asked again by itself.
    EDGE: Object.freeze({
      async fetch(path, init = {}) {
        const { status, body } = await call("edge.fetch", { path, body: typeof init.body === "string" ? init.body : "" });
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      },
    }),
    USERS: Object.freeze({
      firstOwner: () => call("users.firstOwner"),
      rename: (from, to) => call("users.rename", { from, to }),
    }),
    ARTIFACTS: artifacts(),
    GIT: Object.freeze({
      create: (name, opts) => call("git.create", { name, opts }),
      list: (opts) => call("git.list", { opts }),
      import: (params) => call("git.import", { params }),
      delete: (name) => call("git.delete", { name }),
      get: (name) =>
        Object.freeze({
          info: () => call("git.info", { name }),
          createToken: (scope, ttl) => call("git.createToken", { name, scope, ttl }),
          listTokens: () => call("git.listTokens", { name }),
          revokeToken: (tokenOrId) => call("git.revokeToken", { name, tokenOrId }),
          fork: (target, opts) => call("git.fork", { name, target, opts }),
          log: (opts) => call("git.log", { name, opts }),
          readCommit: (hash) => call("git.readCommit", { name, hash }),
          readTree: (hash) => call("git.readTree", { name, hash }),
          async readBlob(hash) {
            const r = await call("git.readBlob", { name, hash });
            return r ? new HostBlob(r.blob) : null;
          },
          async readFile(args) {
            const r = await call("git.readFile", { name, ref: args.ref, path: args.path });
            if (!r) return null;
            const b = new HostBlob(r.blob);
            return Object.freeze({
              size: r.size ?? b.size,
              type: r.type ?? "",
              bytes: () => b.bytes(),
              arrayBuffer: () => b.arrayBuffer(),
              text: () => b.text(),
              stream: () => b.stream(),
            });
          },
        }),
    }),
    ENVIRONMENT: Object.freeze({
      get(name) {
        if (!Object.hasOwn(declared, name)) throw new RefusedError(`${name} isn't in the app's environment: its manifest lists what it reads`);
        return ask("environment", name, () => host.environment(name));
      },
    }),
    CONTAINER: Object.freeze({
      async start(path, options = {}) {
        await call("container.start", { path, ...options });
        return Object.freeze({
          async fetch(at, init = {}) {
            const { url } = await call("container.start", { path, ...options, used: true });
            // Its address may have a path of its own, as on the network's Cloudflare server (`/c/<name>`), which
            // `at` goes under.
            return fetch(`${url}${at.startsWith("/") ? "" : "/"}${at}`, init);
          },
        });
      },
      stop: async (path) => void (await call("container.stop", { path })),
    }),
    TELEMETRY: Object.freeze({
      record: async (records, attributes = {}) => void (await call("telemetry.record", { records, attributes })),
      query: (sql) => call("telemetry.query", { sql }),
    }),
    PUSH: Object.freeze({
      send: (devices, notification) => call("push.send", { devices, notification }),
      xWing: (key, signed) => call("push.xWing", { key, signed }),
    }),
    PROGRAM: Object.freeze({
      folder: NETWORK.folder === null ? null : `${NETWORK.folder}/${app?.name}`,
      async output(command, options = {}) {
        const stdin = options.stdin === undefined ? undefined : (await blob(options.stdin)).id;
        const { args = [], cwd = null, env = {} } = options;
        const r = await call("program.output", { command, args, cwd, env, blob: stdin });
        const err = Uint8Array.fromBase64(r.stderr);
        const stderr = new ReadableStream({ start(c) { c.enqueue(err); c.close(); } });
        return { code: r.code, stdout: new HostBlob(r.blob).stream(), stderr };
      },
      start: (name, command, { args = [], cwd = null, env = {} } = {}) => call("program.start", { name, command, args, cwd, env }),
      stop: async (name) => void (await call("program.stop", { name })),
      write: async (name, input) => void (await call("program.write", { name, blob: (await blob(input)).id })),
      async read(name) {
        const r = await call("program.read", { name });
        const stdout = r.blob === undefined ? new Uint8Array() : await new HostBlob(r.blob).bytes();
        return r.code === null ? { stdout } : { stdout, code: r.code, stderr: r.stderr };
      },
    }),
    NOTIFY: Object.freeze({
      send: async (n) => void (await call("notify.send", n)),
    }),
    EVENTS: Object.freeze({
      emit: async (event, payload, options = {}) => void (await call("events.emit", { event, payload, ...options })),
      subscribed: async (event) => void (await call("events.subscribed", { event })),
    }),
    WEBHOOKS: Object.freeze({
      create: (name) => call("webhooks.create", { name }),
      delete: async (name) => void (await call("webhooks.delete", { name })),
    }),
  };
}

/** What the server lists of an app's version: its manifest, tools and triggers, as JSON. */
export function describe(ns) {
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


/** A task's answer as plain data: a `Response` (a file) as its type and bytes, in base64. */
export async function plain(value) {
  if (value instanceof ToolResult) return { $result: { structuredContent: value.structuredContent, images: value.images } };
  if (!(value instanceof Response)) return value;
  const bytes = new Uint8Array(await value.arrayBuffer());
  return { $file: { mimeType: value.headers.get("content-type") ?? "application/octet-stream", size: bytes.length, base64: bytes.toBase64() } };
}

/** A call's context: who it's for and who asked, and the work it hands `waitUntil` (`waiting`). */
export function context(subject, caller, waiting = []) {
  const controller = new AbortController();
  return Object.freeze({
    subject,
    caller,
    signal: controller.signal,
    progress() {},
    elicit: async () => ({ action: "cancel" }),
    changed() {},
    waitUntil: (promise) => void waiting.push(promise),
    owns: (of) => call("owns", { subject: of }),
  });
}
