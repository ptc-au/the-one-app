// Main module of an app's Dynamic Worker (`actor.ts`): runs the app's compiled server code
// (`./index.js`) inside a Durable Object facet whose SQLite is the Actor's database.
//
// Each call injects typed Workers RPC binding stubs (`bindings`, scoped to normal vs system
// app privileges) and the parent DO's `alarm` stub; bytes and streams flow directly over
// Workers RPC without a string-switch tunnel or integer blob handle table.
// Plain ESM shipped as text and loaded as a Dynamic Worker module beside the app's bundle.
import { AsyncLocalStorage } from "node:async_hooks";
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as ns from "./index.js";
import * as one from "one";
import { takeMove, dumpLines } from "move";

const Database = ns.app?.database ?? Object.values(ns).find((v) => typeof v === "function" && v.prototype instanceof one.Actor);
const STREAM_ABOVE = 2_000_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Preserves byte buffers or known sizes when a blob's `.body` stream is piped back into `put` or `FETCH`. */
const streamMeta = new WeakMap();

const failure = (e) =>
  JSON.stringify(e instanceof Error ? { name: e.name, message: e.message, code: e.code, reason: e.reason, stack: e.stack } : { name: "Error", message: String(e) });

async function plain(value) {
  if (value instanceof one.ToolResult) return { $result: { structuredContent: value.structuredContent, images: value.images } };
  if (!(value instanceof Response)) return value;
  const bytes = new Uint8Array(await value.arrayBuffer());
  return { $file: { mimeType: value.headers.get("content-type") ?? "application/octet-stream", size: bytes.length, base64: bytes.toBase64() } };
}

function answered(value) {
  if (value?.$result) return new one.ToolResult(value.$result.structuredContent, value.$result.images);
  if (value?.$file) return new Response(Uint8Array.fromBase64(value.$file.base64), { headers: { "content-type": value.$file.mimeType } });
  return value;
}

const calls = new AsyncLocalStorage();
const call = () => {
  const c = calls.getStore();
  if (c === undefined) throw new Error("bindings are only available inside a call or actor");
  return c;
};

const rpc = (promise) =>
  promise.catch((e) => {
    throw one.errorFrom(e?.message ?? String(e));
  });

function sys(key, op) {
  const binding = call().bindings[key];
  if (!binding) throw new one.RefusedError(`${ns.app?.name ?? "app"} cannot call ${op}: requires system app approval in Settings.`);
  return binding;
}

/**
 * Calls a binding whose answer may carry bytes: `send(sink, answered)` hands it a stream of ours to write them into and a
 * callback for the answer's other fields, which arrive first (`sent` in `bindings.ts`). Once the bytes have started, a
 * failure reaches whoever reads them as the stream's error, so the call's own rejection is left to that.
 */
function receive(send) {
  const { readable, writable } = new IdentityTransformStream();
  let early;
  const answered = new Promise((resolve) => (early = resolve));
  const done = rpc(send(writable, async (fields) => early({ ...fields, stream: readable })));
  done.catch(() => {});
  return Promise.race([done, answered]);
}

function bytesStream(bytes) {
  const data = bytes ?? new Uint8Array();
  const s = new ReadableStream({
    start(c) {
      if (data.byteLength > 0) c.enqueue(data);
      c.close();
    },
  });
  streamMeta.set(s, { bytes: data, size: data.byteLength });
  return s;
}

async function readStream(stream) {
  const parts = [];
  let total = 0;
  for await (const part of stream) {
    const u8 = part instanceof Uint8Array ? part : new Uint8Array(part);
    parts.push(u8);
    total += u8.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function makeStream(r) {
  if (r.stream !== undefined) {
    if (typeof r.size === "number") streamMeta.set(r.stream, { size: r.size });
    return r.stream;
  }
  return bytesStream(r.body);
}

function blobObject(r) {
  if (r === null || r === undefined) return null;
  const meta = { key: r.key, size: r.size, etag: r.etag, httpMetadata: r.httpMetadata ?? {} };
  if (r.body === undefined && r.stream === undefined) return Object.freeze(meta);
  if (r.stream !== undefined && typeof r.size === "number") streamMeta.set(r.stream, { size: r.size });
  const getBytes = async () => (r.body !== undefined ? r.body : readStream(r.stream));
  return Object.freeze({
    ...meta,
    get body() {
      return r.stream ?? bytesStream(r.body);
    },
    arrayBuffer: async () => {
      const b = await getBytes();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    text: async () => decoder.decode(await getBytes()),
    json: async () => JSON.parse(decoder.decode(await getBytes())),
    bytes: getBytes,
  });
}

function blobLike(r) {
  if (r === null || r === undefined) return null;
  if (r.stream !== undefined && typeof r.size === "number") streamMeta.set(r.stream, { size: r.size });
  const getBytes = async () => (r.body !== undefined ? r.body : readStream(r.stream));
  return Object.freeze({
    size: r.size ?? r.body?.byteLength ?? 0,
    type: r.type ?? "",
    bytes: getBytes,
    arrayBuffer: async () => {
      const b = await getBytes();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    text: async () => decoder.decode(await getBytes()),
    stream: () => r.stream ?? bytesStream(r.body),
  });
}

async function toPayload(value) {
  if (value === null || value === undefined) return { body: undefined, stream: undefined, size: undefined };
  if (typeof value === "string") {
    const body = encoder.encode(value);
    return { body, stream: undefined, size: body.byteLength };
  }
  if (value instanceof Uint8Array) return { body: value, stream: undefined, size: value.byteLength };
  if (ArrayBuffer.isView(value)) {
    const body = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return { body, stream: undefined, size: body.byteLength };
  }
  if (value instanceof ArrayBuffer) {
    const body = new Uint8Array(value);
    return { body, stream: undefined, size: body.byteLength };
  }
  if (value instanceof Blob) {
    if (value.size > STREAM_ABOVE) return { body: undefined, stream: value.stream(), size: value.size };
    const body = new Uint8Array(await value.arrayBuffer());
    return { body, stream: undefined, size: body.byteLength };
  }
  if (typeof value.getReader === "function") {
    const meta = streamMeta.get(value);
    if (meta?.bytes && !value.locked) return { body: meta.bytes, stream: undefined, size: meta.size };
    return { body: undefined, stream: value, size: meta?.size };
  }
  if (Array.isArray(value)) {
    const parts = value.map((p) => (typeof p === "string" ? encoder.encode(p) : p instanceof ArrayBuffer ? new Uint8Array(p) : ArrayBuffer.isView(p) ? new Uint8Array(p.buffer, p.byteOffset, p.byteLength) : new Uint8Array()));
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const body = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      body.set(p, at);
      at += p.byteLength;
    }
    return { body, stream: undefined, size: total };
  }
  const body = encoder.encode(String(value));
  return { body, stream: undefined, size: body.byteLength };
}

const refusedQuery = (what) => new Error(`A query only reads, so its answers can be kept and asked again: write in a mutation. (${what})`);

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

function workerStorage(reading = false) {
  const exec = (query, ...params) => {
    const { storage } = call();
    const run = () => {
      const c = storage.sql.exec(query, ...params);
      const rows = c.toArray();
      if (reading && c.rowsWritten > 0) throw refusedQuery(query);
      return cursor(rows, c.rowsWritten);
    };
    return reading ? storage.transactionSync(run) : run();
  };
  const checkWrite = () => {
    if (reading) throw new Error("A query only reads, so its answers can be kept and asked again: set an alarm in a mutation.");
  };
  return Object.freeze({
    sql: Object.freeze({
      exec,
      get databaseSize() {
        return exec("select page_count * page_size as size from pragma_page_count(), pragma_page_size()").one().size;
      },
    }),
    transactionSync: (closure) => call().storage.transactionSync(closure),
    getAlarm: () => call().alarm.get(),
    setAlarm: async (at) => void (checkWrite(), await call().alarm.set(Number(at instanceof Date ? at.getTime() : at))),
    deleteAlarm: async () => void (checkWrite(), await call().alarm.delete()),
  });
}

function blobArtifact(name) {
  return Object.freeze({
    name,
    head: async (key) => blobObject(await rpc(call().bindings.BLOBS.head(key, name))),
    get: async (key) => blobObject(await receive((sink, answered) => call().bindings.BLOBS.get(key, name, sink, answered))),
    async put(key, value, options = {}) {
      const { body, stream, size } = await toPayload(value);
      return blobObject(await rpc(call().bindings.BLOBS.put(key, body, stream, { artifact: name, size, onlyIf: options.onlyIf, httpMetadata: options.httpMetadata })));
    },
    delete: async (keys) => void (await rpc(call().bindings.BLOBS.delete(Array.isArray(keys) ? keys : [keys], name))),
    list: (options = {}) => rpc(call().bindings.BLOBS.list({ ...options, artifact: name })),
    link: (key, options = {}) => rpc(call().bindings.BLOBS.link(key, { ...options, artifact: name })),
  });
}

function artifactsBinding() {
  return Object.freeze({
    head: async (key) => blobObject(await rpc(sys("ARTIFACTS", "artifacts.head").head(key))),
    get: async (key) => blobObject(await receive((sink, answered) => sys("ARTIFACTS", "artifacts.get").get(key, sink, answered))),
    async put(key, value, options = {}) {
      const { body, stream, size } = await toPayload(value);
      return blobObject(await rpc(sys("ARTIFACTS", "artifacts.put").put(key, body, stream, { size, onlyIf: options.onlyIf, httpMetadata: options.httpMetadata })));
    },
    delete: async (keys) => void (await rpc(sys("ARTIFACTS", "artifacts.delete").delete(Array.isArray(keys) ? keys : [keys]))),
    list: async (options) =>
      typeof options === "string"
        ? (await rpc(sys("ARTIFACTS", "artifacts.list").list({ prefix: options }))).objects.map((o) => o.key)
        : rpc(sys("ARTIFACTS", "artifacts.list").list(options ?? {})),
    move: (from, to) => rpc(sys("ARTIFACTS", "artifacts.move").move(from, to)),
    remade: Object.freeze(["cache/", "containers/", "__r2_data_catalog/"]),
  });
}

async function workerFetch(input, init = {}) {
  const request = input instanceof Request ? input : null;
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers = {};
  for (const [k, v] of new Headers(init.headers ?? request?.headers ?? {})) headers[k] = v;
  const rawBody = init.body !== undefined ? init.body : request?.body;
  let bodyInput = rawBody;
  if (bodyInput instanceof URLSearchParams) {
    headers["content-type"] ??= "application/x-www-form-urlencoded;charset=UTF-8";
    bodyInput = bodyInput.toString();
  }
  const req = { url: href, method: init.method ?? request?.method ?? "GET", headers };
  if (typeof init.vault === "string") req.vault = init.vault;
  if (typeof init.account === "string") req.account = init.account;
  if (init.query != null) req.query = init.query;
  const { body, stream } = await toPayload(bodyInput);
  const r = await receive((sink, answered) => call().bindings.FETCH.request(req, body, stream, sink, answered));
  const responseBody = [101, 204, 205, 304].includes(r.status) ? null : makeStream(r);
  return new Response(responseBody, { status: r.status, headers: r.headers });
}

function deviceOp(what, args = {}, body, stream) {
  return receive((sink, answered) => sys("DEVICES", what).op(what, args, body, stream, sink, answered));
}

function deviceBindings() {
  const onlyOnDevice = (name) => {
    throw new one.RefusedError(`env.${name} here is the device's own, and this runs on a server`);
  };
  return {
    INSPECTOR: Object.freeze({
      call: async (op, args = {}) => (await deviceOp("inspector.call", { op, args })).value,
    }),
    CHROME: Object.freeze({
      version: async () => (await deviceOp("chrome.version")).value,
      async launch(session, options = {}) {
        const { body, stream } = await toPayload(options.userData);
        await deviceOp("chrome.launch", { session, headed: options.headed ?? false }, body, stream);
      },
      list: async () => (await deviceOp("chrome.list")).value,
      send: async (session, method, params = {}, options = {}) => (await deviceOp("chrome.send", { session, method, params, target: options.target })).value,
      quit: async (session) => (await deviceOp("chrome.quit", { session })).value,
      packed: async (session) => makeStream(await deviceOp("chrome.packed", { session })),
      close: async (session) => void (await deviceOp("chrome.close", { session })),
      downloads: async (session) => (await deviceOp("chrome.downloads", { session })).value,
      download: async (session, name, options = {}) => (await deviceOp("chrome.download", { session, name, remove: options.remove ?? false })).value,
    }),
    DESKTOP: Object.freeze({
      call: async (tool, args = {}, options = {}) => (await deviceOp("desktop.call", { tool, args, ...options })).value,
      openSettings: async (link) => (await deviceOp("desktop.openSettings", { link })).value,
      secureInput: async () => (await deviceOp("desktop.secureInput")).value,
      stream: async (request) => (await deviceOp("desktop.stream", { request })).value,
    }),
    SHELL: Object.freeze({
      run: async (command, options = {}) => (await deviceOp("shell.run", { command, ...options })).value,
    }),
    FILES: Object.freeze({
      async read(path) {
        const r = await deviceOp("files.read", { path });
        return { ...(r.value ?? {}), get body() { return makeStream(r); } };
      },
      async write(path, content, options) {
        const { body, stream } = await toPayload(content);
        return (await deviceOp("files.write", { path, ...options }, body, stream)).value;
      },
      copy: async (from, to) => (await deviceOp("files.copy", { from, to })).value,
      append: async (path, text) => void (await deviceOp("files.append", { path, text })),
      agent: Object.freeze({
        stat: async (path) => (await deviceOp("files.agent.stat", { path })).value,
        readText: async (path) => (await deviceOp("files.agent.readText", { path })).value ?? null,
        writeText: async (path, text) => void (await deviceOp("files.agent.writeText", { path, text })),
        symlink: async (target, link) => void (await deviceOp("files.agent.symlink", { target, link })),
        listDir: async (path) => (await deviceOp("files.agent.listDir", { path })).value,
        readTree: async (path) => (await deviceOp("files.agent.readTree", { path })).value ?? null,
        replaceTree: async (path, files) => void (await deviceOp("files.agent.replaceTree", { path, files })),
        removeDir: async (path) => void (await deviceOp("files.agent.removeDir", { path })),
      }),
      get folder() { return onlyOnDevice("FILES"); },
    }),
    MCP: Object.freeze({
      call: async (server, tool, args = {}) => (await deviceOp("mcp.call", { server, tool, args })).value,
    }),
    DEVICE: Object.freeze({
      get name() { return onlyOnDevice("DEVICE"); },
      get os() { return onlyOnDevice("DEVICE"); },
      get sealingKey() { return onlyOnDevice("DEVICE"); },
      open: async (sealed, handle) => (await deviceOp("device.open", { sealed, handle })).value,
    }),
  };
}

const IMAGE_PIPELINE = Symbol("imagePipeline");

/** The bytes of a source `env.IMAGES` takes: a stream (a blob's body), bytes or an ArrayBuffer. */
async function imageBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  if (typeof source?.getReader === "function") {
    const kept = streamMeta.get(source)?.bytes;
    return kept && !source.locked ? kept : readStream(source);
  }
  throw new one.RefusedError("env.IMAGES takes a stream, bytes or an ArrayBuffer");
}

/** One call to the images part: its args name the blobs by their place in `blobs`. */
const imagesRun = (args, blobs) => rpc(call().bindings.IMAGES.run(args, blobs));

function imageResult({ head, bytes }) {
  return Object.freeze({
    width: head.width,
    height: head.height,
    contentType: () => head.contentType,
    image: () => bytesStream(bytes),
    response: () => new Response(bytes, { headers: { "content-type": head.contentType } }),
  });
}

/** A pipeline's steps as the crate reads them, an overlay's source added to `blobs`. */
async function imageSteps(steps, blobs) {
  const add = async (source) => blobs.push(await imageBytes(source)) - 1;
  const out = [];
  for (const step of steps) {
    if (step.kind !== "drawImage") {
      out.push(step);
      continue;
    }
    const over = step.overlay;
    if (over && typeof over === "object" && IMAGE_PIPELINE in over) {
      const { source, input, steps: inner } = over[IMAGE_PIPELINE];
      out.push({ kind: "drawImage", blob: await add(source), input, steps: await imageSteps(inner, blobs), ...step.options });
    } else {
      out.push({ kind: "drawImage", blob: await add(over), input: {}, steps: [], ...step.options });
    }
  }
  return out;
}

function imageTransformer(source, input = {}, steps = []) {
  return Object.freeze({
    [IMAGE_PIPELINE]: { source, input, steps },
    transform: (options) => imageTransformer(source, input, [...steps, { kind: "transform", ...options }]),
    draw(overlayOrRect, options) {
      const rect =
        overlayOrRect &&
        typeof overlayOrRect === "object" &&
        !(overlayOrRect instanceof Uint8Array) &&
        !(overlayOrRect instanceof ArrayBuffer) &&
        typeof overlayOrRect.getReader !== "function" &&
        !(IMAGE_PIPELINE in overlayOrRect);
      return imageTransformer(source, input, [...steps, rect ? { kind: "drawRect", ...overlayOrRect } : { kind: "drawImage", overlay: overlayOrRect, options: options ?? {} }]);
    },
    async output(options = {}) {
      const blobs = [await imageBytes(source)];
      const resolved = await imageSteps(steps, blobs);
      return imageResult(await imagesRun({ op: "transform", blob: 0, input, steps: resolved, output: options }, blobs));
    },
  });
}

const images = Object.freeze({
  async info(source) {
    return (await imagesRun({ op: "info", blob: 0 }, [await imageBytes(source)])).head;
  },
  input: (source, options = {}) => imageTransformer(source, options),
  async pdf(pages) {
    const blobs = await Promise.all(Array.from(pages, imageBytes));
    return imageResult(await imagesRun({ op: "pdf", blobs: blobs.map((_, i) => i) }, blobs));
  },
});

function workerEnv(appName, actorName, reading = false) {
  const db = workerStorage(reading);
  const declared = ns.app?.environment ?? {};
  const ownName = `${actorName}/own/${appName}`;
  return Object.freeze({
    FETCH: workerFetch,
    IMAGES: images,
    ASSETS: Object.freeze({
      async fetch(input) {
        const url = new URL(input instanceof Request ? input.url : String(input), "https://assets.invalid/");
        const r = await rpc(call().bindings.ASSETS.read(decodeURIComponent(url.pathname)));
        return new Response(r.body ?? null, { status: r.status, headers: r.headers });
      },
    }),
    DB: Database === undefined
      ? db
      : new Proxy({}, {
          get: (_, k) => {
            if (k in db) return db[k];
            if (k === "then" || typeof k !== "string") return undefined;
            return async (...args) => (await call().instance())[k](...args);
          },
        }),
    BLOBS: Object.freeze({
      ...blobArtifact(""),
      name: ownName,
      create: async (id) => blobArtifact((await rpc(call().bindings.BLOBS.create(id))).name),
      open: async (name, relation = "viewer") => blobArtifact((await rpc(call().bindings.BLOBS.open(name, relation))).name),
    }),
    APPS: Object.freeze({
      call: async (app, tool, args = {}, options = {}) =>
        answered(await rpc(call().bindings.APPS.call(app, tool, args, { idempotencyKey: options.idempotencyKey, subject: options.subject, reading }))),
      list: (options = {}) => rpc(call().bindings.APPS.list(options)),
      deployed: () => rpc(call().bindings.APPS.deployed()),
      deploy: (name, from) => rpc(call().bindings.APPS.deploy(name, from)),
      skills: () => rpc(call().bindings.APPS.skills()),
      readSkill: (uri) => rpc(call().bindings.APPS.readSkill(uri)),
    }),
    HOOKS: Object.freeze({
      collect: (hook, about, options = {}) => rpc(sys("HOOKS", "hooks.collect").collect(hook, about, options)),
      validate: (hook, about) => rpc(sys("HOOKS", "hooks.validate").validate(hook, about)),
      mutate: (hook, about) => rpc(sys("HOOKS", "hooks.mutate").mutate(hook, about)),
    }),
    DEVICES: Object.freeze({
      list: (options = {}) => rpc(sys("DEVICES", "devices.list").list(options)),
      owner: (device) => rpc(sys("DEVICES", "devices.owner").owner(device)),
      call: (device, tool, args = {}) => rpc(sys("DEVICES", "devices.call").call(device, tool, args)),
    }),
    NETWORK: Object.freeze({
      get address() { return call().address ?? null; },
      self: "workers",
      program: () => rpc(sys("NETWORK", "network.program").program()),
      servers: () => rpc(sys("NETWORK", "network.servers").servers()),
      active: () => rpc(sys("NETWORK", "network.active").active()),
      firstOwner: () => rpc(sys("NETWORK", "network.firstOwner").firstOwner()),
    }),
    EDGE: Object.freeze({
      async fetch(path, init = {}) {
        const { status, body } = await rpc(sys("EDGE", "edge.fetch").post(path, typeof init.body === "string" ? init.body : ""));
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      },
    }),
    USERS: Object.freeze({
      firstOwner: () => rpc(sys("USERS", "users.firstOwner").firstOwner()),
      rename: (from, to) => rpc(sys("USERS", "users.rename").rename(from, to)),
    }),
    ARTIFACTS: artifactsBinding(),
    GIT: Object.freeze({
      create: (name, opts) => rpc(sys("GIT", "git.create").create(name, opts)),
      list: (opts) => rpc(sys("GIT", "git.list").list(opts)),
      import: (params) => rpc(sys("GIT", "git.import").import(params)),
      delete: (name) => rpc(sys("GIT", "git.delete").delete(name)),
      get: (name) =>
        Object.freeze({
          info: () => rpc(sys("GIT", "git.info").info(name)),
          createToken: (scope, ttl) => rpc(sys("GIT", "git.createToken").createToken(name, scope, ttl)),
          listTokens: () => rpc(sys("GIT", "git.listTokens").listTokens(name)),
          revokeToken: (tokenOrId) => rpc(sys("GIT", "git.revokeToken").revokeToken(name, tokenOrId)),
          fork: (target, opts) => rpc(sys("GIT", "git.fork").fork(name, target, opts)),
          log: (opts) => rpc(sys("GIT", "git.log").log(name, opts)),
          readCommit: (hash) => rpc(sys("GIT", "git.readCommit").readCommit(name, hash)),
          readTree: (hash) => rpc(sys("GIT", "git.readTree").readTree(name, hash)),
          readBlob: async (hash) => blobLike(await receive((sink, answered) => sys("GIT", "git.readBlob").readBlob(name, hash, sink, answered))),
          readFile: async (args) => blobLike(await receive((sink, answered) => sys("GIT", "git.readFile").readFile(name, args.ref, args.path, sink, answered))),
        }),
    }),
    ENVIRONMENT: Object.freeze({
      get(name) {
        if (!Object.hasOwn(declared, name)) throw new one.RefusedError(`${name} isn't in the app's environment: its manifest lists what it reads`);
        const value = call().env?.[name];
        if (value === undefined) throw new one.RefusedError(`${name} isn't set in the network's environment.`);
        return value;
      },
    }),
    TELEMETRY: Object.freeze({
      record: async (records, attributes = {}) => void (await rpc(call().bindings.TELEMETRY.record(records, attributes))),
      query: (sql) => rpc(call().bindings.TELEMETRY.query(sql)),
    }),
    PUSH: Object.freeze({
      send: (devices, notification) => rpc(sys("PUSH", "push.send").send(devices, notification)),
      xWing: (key, signed) => rpc(sys("PUSH", "push.xWing").xWing(key, signed)),
    }),
    NOTIFY: Object.freeze({
      send: async (n) => void (await rpc(call().bindings.NOTIFY.send(n))),
    }),
    EVENTS: Object.freeze({
      emit: async (event, payload, options = {}) => void (await rpc(call().bindings.EVENTS.emit(event, payload, options))),
    }),
    WEBHOOKS: Object.freeze({
      create: (name) => rpc(call().bindings.WEBHOOKS.create(name)),
      delete: async (name) => void (await rpc(call().bindings.WEBHOOKS.delete(name))),
    }),
    ...deviceBindings(),
  });
}

function workerContext(subject, caller, track) {
  const controller = new AbortController();
  return Object.freeze({
    subject,
    caller,
    signal: controller.signal,
    progress() {},
    elicit: async () => ({ action: "cancel" }),
    changed: (queries) => void track(rpc(call().bindings.NOTIFY.changed(queries))),
    waitUntil: (promise) => void track(promise),
    owns: (of) => rpc(call().bindings.ACCESS.owns(of)),
  });
}

export class App extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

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

  #pending = new Set();
  #track(promise) {
    const p = Promise.resolve(promise).finally(() => this.#pending.delete(p));
    this.#pending.add(p);
    this.ctx.waitUntil(p);
  }

  async drain() {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  #instance;
  /** Resolves once the `blockConcurrencyWhile` work the instance's constructor started is done. */
  #ready;

  /**
   * The app's Actor, built on the first call that needs it. That call waits for the `blockConcurrencyWhile` work
   * its constructor started, as a Durable Object's first event does. Otherwise the call could return first, and that
   * work would use the call's `alarm` and bindings after they were disposed, breaking the facet's input gate and
   * failing every other call waiting on it (a snapshot's `dumpNext`, for one).
   */
  #database(name) {
    if (this.#instance === undefined) {
      const started = [];
      let building = true;
      const blockConcurrencyWhile = (callback) => {
        const done = this.ctx.blockConcurrencyWhile(callback);
        if (building) started.push(done);
        return done;
      };
      try {
        this.#instance = new Database(
          Object.freeze({ id: Object.freeze({ name }), storage: workerStorage(false), blockConcurrencyWhile, waitUntil: (promise) => this.#track(promise) }),
          workerEnv(ns.app?.name, name, false),
        );
      } finally {
        building = false;
      }
      this.#ready = Promise.all(started);
    }
    return this.#ready.then(() => this.#instance);
  }

  envKeys() {
    return Object.keys(ns.app?.environment ?? {});
  }

  async #answer({ subject, actorName, env, address }, bindings, alarm, run) {
    const name = actorName ?? (ns.app?.own === "network" ? "network" : (subject ?? "network"));
    const state = { storage: this.ctx.storage, bindings, alarm, name, env: env ?? {}, address: address ?? null, instance: () => this.#database(name) };
    return calls.run(state, async () => {
      try {
        return { value: await plain(await run()) };
      } catch (e) {
        return { error: failure(e) };
      }
    });
  }

  move(message, alarm) {
    return takeMove(
      { sql: this.ctx.storage.sql, transactionSync: (f) => this.ctx.storage.transactionSync(f), setAlarm: (t) => alarm.set(t), deleteAlarm: () => alarm.delete() },
      message,
    );
  }

  #dumps = new Map();

  /**
   * Starts reading the database as the lines of a move, with the app's own alarm it keeps (none while it's running).
   * Its lines are read by `dumpNext`: each is a call of its own, so nothing that outlives a call, like a stream, can be
   * cut off by the app's other calls running or ending beside it.
   */
  dump(own) {
    const id = crypto.randomUUID();
    this.#dumps.set(id, dumpLines({ sql: this.ctx.storage.sql }, own));
    return id;
  }

  /** The next line of the dump `id`, or null after the last. */
  dumpNext(id) {
    const lines = this.#dumps.get(id);
    if (lines === undefined) throw new Error("the dump was lost with its facet");
    const next = lines.next();
    if (next.done) {
      this.#dumps.delete(id);
      return null;
    }
    return next.value;
  }

  async call({ name, args, subject, actorName, caller, env, address }, bindings, alarm) {
    const wrote = ns[name]?.kind !== "query";
    const result = await this.#call({ name, args, subject, actorName, caller, env, address }, bindings, alarm);
    return { ...result, wrote, pending: this.#pending.size > 0 };
  }

  #call({ name, args, subject, actorName, caller, env, address }, bindings, alarm) {
    return this.#answer({ subject, actorName, env, address }, bindings, alarm, () => {
      const fn = ns[name];
      if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${name}`);
      if (fn.placement !== undefined && !one.serves(fn, "server")) throw one.elsewhere(`${name} is placed on the device, not a Worker`);
      const resolvedName = actorName ?? (ns.app?.own === "network" ? "network" : (subject ?? "network"));
      const envObj = workerEnv(ns.app?.name, resolvedName, fn.kind === "query");
      const ctx = workerContext(subject, caller, (p) => this.#track(p));
      if (fn.kind === "webhook") {
        const request = new Request(args.url, { method: args.method, headers: args.headers, body: args.body ?? null });
        return Promise.resolve(fn.handler(request, envObj, ctx)).then(async (r) => ({
          $response: { status: r.status, headers: Object.fromEntries(r.headers), base64: new Uint8Array(await r.arrayBuffer()).toBase64() },
        }));
      }
      return fn.kind === "schedule" ? fn.handler(envObj, ctx) : fn.handler(args, envObj, ctx);
    });
  }

  async runAlarm({ subject, actorName, env, address }, bindings, alarm) {
    const result = await this.#answer({ subject, actorName, env, address }, bindings, alarm, async () => (await call().instance()).alarm());
    return { ...result, pending: this.#pending.size > 0 };
  }
}

export class Describer extends WorkerEntrypoint {
  describe() {
    return JSON.parse(one.describe(ns));
  }
}

/** Runs a stateless mixed function (device bindings + BLOBS/ASSETS, no DB) outside the Actor DO. */
export class Runner extends WorkerEntrypoint {
  async run({ name, args, subject, caller, address }, bindings) {
    const actorName = subject ?? "network";
    const state = {
      storage: null,
      bindings,
      alarm: null,
      name: actorName,
      env: {},
      address: address ?? null,
      instance: () => {
        throw new Error("DB is not available in a device-bound call");
      },
    };
    return calls.run(state, async () => {
      try {
        const fn = ns[name];
        if (typeof fn?.handler !== "function") throw new Error(`no query or mutation ${name}`);
        const envObj = workerEnv(ns.app?.name, actorName, fn.kind === "query");
        const ctx = workerContext(subject, caller, (p) => this.ctx.waitUntil(p));
        const value = await plain(await fn.handler(args, envObj, ctx));
        return { value };
      } catch (e) {
        return { error: failure(e) };
      }
    });
  }
}
