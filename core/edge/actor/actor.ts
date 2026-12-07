// An app's Actors on Workers (all-Workers step 4): each Actor, an app's database for one subject (`<app>/<name>`), is a
// Durable Object of its own, `AppActor`, which runs the app's server code as a Dynamic Worker (the Worker Loader,
// `env.LOADER`) in a facet (`ctx.facets`), whose own SQLite is the Actor's data (`facet.dynamic.js`). The network's
// servers still decide who may call what, and pass each call of an app they run here (`/network/actor`); what the
// app's code asks of the platform (`env.EVENTS`, `env.BLOBS`, ...) goes back to them, as their person's or as
// housekeeping (`Platform`, `one/platform`), until those services are ported here.
//
// Its one alarm is the sooner of the app's own (what its code sets) and the next snapshot (`Timers`). A snapshot is the
// database as the messages of a move (`move.js`), compressed, kept in the network's bucket in the Actor's own
// folder (`<subject>/own/<app>/workers/snapshot`), where Backups finds it with everything else; `restore` puts it back.
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { unzipSync } from "fflate";
import mime from "mime";
import { durable } from "../durable.ts";
import { forward } from "../origin.ts";
import * as bucket from "../bucket.ts";
import { dumpMove } from "./move.js";
import { moved, restore, keep, Snapshots, type Folder } from "../snapshots.ts";
import { build, kept, listing, modules as moduled, ownerOf } from "../deploy/code.ts";
import type { Built } from "../deploy/deploy.ts";
import { callDeviceFunction, callDeviceOp, callDeviceTool, deviceOwner, devicesList, isDeviceOp, onDevice } from "./devices.ts";
import FACET from "./facet.dynamic.js";

import MOVE from "./move.js" with { type: "text" };
import { Events, Failed, type Who } from "../events/events.ts";
// The `one` package, the same as the server's runtime gives an app (`one.js`).
import ONE from "../../runtime/js/one.js" with { type: "text" };

/** Who a call is by, as the server says it (`one.d.ts`'s `Caller`): a person's, a sharing link's, or housekeeping. */
export type Caller = {
  kind: string;
  user?: string;
  link?: string;
  device?: string;
  agent?: boolean;
  client?: { name?: string | null; web?: boolean; signed?: unknown };
} | null;

/** A call of an app's function a server passes on: of `app` at its build `code`, for `subject`, its Actor's `name`. */
export type ActorCall = {
  app: string;
  code: string;
  name: string;
  prefix: string;
  export: string;
  args: unknown;
  subject: string | null;
  caller: Caller;
  device?: string;
};

/** What the app's code answered, or why it failed, as `failure` in `core/runtime/js/runtime.js` says it. */
export type Answer = { value: unknown } | { error: string };

/** A message of a move of an Actor's database from a server (`apps_move_data`), or of its snapshot (`snapshot`, `restore`). */
export type Move = Kept & { message: { op: string } & Record<string, unknown> };

/** Whose Actor it is and the build that last ran it, kept for its alarm and snapshots. */
type Kept = { app: string; code: string; name: string; prefix: string; subject: string | null };

/** Whose call a platform call is: the person or link the server knows as the call's actor, or none for housekeeping. */
export type Whose = { app: string; subject: string | null; actor: string | null; prefix?: string; caller?: Caller; device?: string };

/** Where a Dynamic Worker's compatibility is: the edge's own date (`wrangler.jsonc`). */
const COMPATIBILITY = "2026-11-01";

/** The facet each Actor's code runs in, whose SQLite is its data: one name, so a new build keeps it. */
const FACET_NAME = "app";

/** The Dynamic Worker an app's code, its `modules` (`deploy/code.ts`), runs as: `facet.dynamic.js` beside it. */
const dynamic = (modules: Record<string, string | { wasm: ArrayBuffer }>): WorkerLoaderWorkerCode => ({
  compatibilityDate: COMPATIBILITY,
  // `AsyncLocalStorage`, by which `one.js` finds the call whose code runs (`facet.dynamic.js`).
  compatibilityFlags: ["nodejs_als"],
  mainModule: "facet.js",
  modules: { "facet.js": FACET, one: { js: ONE }, move: { js: MOVE }, ...modules },
  // It reaches the internet only through `env.FETCH`, the server's, which adds a Vault item's secret.
  globalOutbound: null,
});

/** What the app `app`'s build `code` lists of itself, its manifest, tools and triggers, or why its code doesn't load. */
export async function describe(env: Env, app: string, code: string, files: Record<string, Uint8Array>): Promise<{ app: Record<string, any>; tools: unknown[]; triggers: unknown[] }> {
  const worker = env.LOADER.get(`${app}@${code}@${env.VERSION}`, async () => dynamic(moduled(files)));
  return (worker.getEntrypoint("Describer") as unknown as { describe(): Promise<any> }).describe();
}

/** The answer to a JSON-RPC request passed to one of the network's servers, or its error as an `Error`. */
export async function asked(env: Env, method: string, params: Record<string, unknown>, whose: Whose) {
  const meta: Record<string, unknown> = { actor: whose.actor, subject: whose.subject };
  if (whose.caller?.device) meta.device = whose.caller.device;
  if (whose.caller?.client?.signed) meta["one/signed"] = whose.caller.client.signed;
  const forwarded = await forward(env, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, app: whose.app, _meta: meta } }));
  if ("why" in forwarded) throw new Error(JSON.stringify({ name: "StatusError", code: "UNAVAILABLE", reason: "NO_SERVER", message: forwarded.why }));
  const answer = JSON.parse(forwarded.answer) as { result?: Record<string, unknown>; error?: { message: string } };
  if (answer.error) throw new Error(answer.error.message);
  return answer.result!;
}

const actorOf = (caller: Caller) => caller?.user ?? caller?.link ?? null;

/** The telemetry edge Worker (`network-greptimedb`), bound via `PARTS.telemetry`. */
function telemetryService(env: Env): Fetcher | null {
  const part = env.PARTS?.["telemetry"];
  if (!part) return null;
  const service = env[part as keyof Env] as unknown as Fetcher | undefined;
  return typeof service?.fetch === "function" ? service : null;
}

/** Converts `env.TELEMETRY.record` entries into Basin Pipelines rows and sends them to `network-greptimedb`. */
async function recordTelemetry(env: Env, records: Record<string, unknown>[], over: Record<string, unknown>, owner: string) {
  const service = telemetryService(env);
  if (!service || !records.length) return;
  const nowUs = Date.now() * 1000;
  const traces: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const metrics: Record<string, unknown>[] = [];
  for (const r of records) {
    if (typeof r?.name !== "string") continue;
    const attrs: Record<string, unknown> = {
      ...over,
      ...(typeof r.attributes === "object" && r.attributes !== null ? (r.attributes as Record<string, unknown>) : {}),
      "one.for": owner,
    };
    const timeUs = typeof r.time === "number" ? Math.round(r.time * 1000) : nowUs;
    const error = typeof r.error === "string" ? r.error.slice(0, 1000) : null;
    const serviceName = typeof attrs["service.name"] === "string" ? (attrs["service.name"] as string) : "one-edge";
    const device = typeof attrs["one.device"] === "string" ? (attrs["one.device"] as string) : null;
    if (typeof r.value === "number") {
      metrics.push({
        timestamp: timeUs,
        metric_name: r.name.replaceAll(/[^a-zA-Z0-9_]/g, "_").slice(0, 1000),
        value: r.value,
        le: null,
        service_name: serviceName,
        host_name: "edge",
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_tool: typeof attrs["one.tool"] === "string" ? attrs["one.tool"] : null,
        one_outcome: typeof attrs["one.outcome"] === "string" ? attrs["one.outcome"] : null,
        one_for: owner,
        one_device: device,
        attributes: attrs,
      });
    } else if (typeof r.took === "number") {
      traces.push({
        timestamp: Math.max(0, timeUs - Math.round(r.took * 1000)),
        timestamp_end: timeUs,
        duration_nano: Math.round(r.took * 1e6),
        trace_id: typeof r.traceId === "string" ? r.traceId : "",
        span_id: "",
        parent_span_id: typeof r.spanId === "string" ? r.spanId : "",
        span_kind: r.kind === "client" ? "SPAN_KIND_CLIENT" : r.kind === "server" ? "SPAN_KIND_SERVER" : "SPAN_KIND_INTERNAL",
        span_name: r.name.slice(0, 1000),
        span_status_code: error ? "STATUS_CODE_ERROR" : "STATUS_CODE_UNSET",
        span_status_message: error ?? "",
        service_name: serviceName,
        host_name: "edge",
        service_version: null,
        os_type: null,
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_tool: typeof attrs["one.tool"] === "string" ? attrs["one.tool"] : null,
        one_outcome: typeof attrs["one.outcome"] === "string" ? attrs["one.outcome"] : null,
        one_for: owner,
        one_device: device,
        one_server: null,
        http_status_code: typeof attrs["http.response.status_code"] === "number" ? Math.trunc(attrs["http.response.status_code"] as number) : null,
        span_attributes: attrs,
        resource_attributes: { "service.name": serviceName, "host.name": "edge", "one.for": owner, ...(device && { "one.device": device }) },
        span_events: [],
      });
    } else {
      logs.push({
        timestamp: timeUs,
        observed_timestamp: nowUs,
        trace_id: typeof r.traceId === "string" ? r.traceId : "",
        span_id: typeof r.spanId === "string" ? r.spanId : "",
        severity_number: error ? 17 : 9,
        severity_text: error ? "ERROR" : "INFO",
        body: error ?? r.name.slice(0, 1000),
        event_name: r.name.slice(0, 1000),
        service_name: serviceName,
        host_name: "edge",
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_for: owner,
        one_device: device,
        log_attributes: { ...attrs, "event.name": r.name.slice(0, 1000) },
        resource_attributes: { "service.name": serviceName, "host.name": "edge", "one.for": owner, ...(device && { "one.device": device }) },
      });
    }
  }
  if (!traces.length && !logs.length && !metrics.length) return;
  await service.fetch("https://internal/telemetry/client", {
    method: "POST",
    headers: { "content-type": "application/json", "one-internal-telemetry": "1" },
    body: JSON.stringify({ traces, logs, metrics }),
  });
}

/** Blobs bigger than this stream over RPC rather than buffering in Worker memory. */
const STREAM_ABOVE = 2_000_000;

/** What an app's code asks of the platform: Cloudflare Artifacts (`git.*`), plain fetches, `artifacts.*`, telemetry, and alert events run directly on the edge, and the rest go to a server (`one/platform`) until ported. */
export class Platform extends WorkerEntrypoint<Env, Whose> {
  async call(
    what: string,
    args: unknown,
    body?: Uint8Array,
    stream?: ReadableStream<Uint8Array>,
  ): Promise<{ value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }> {
    const a = (args ?? {}) as Record<string, any>;
    if (what.startsWith("git.")) return this.#git(what.slice("git.".length), a);
    if (what === "fetch" && !a.vault && !a.account) return this.#fetch(a, body, stream);
    if (what === "devices.list") return { value: await devicesList(this.env, this.ctx.props, typeof a.user === "string" ? a.user : undefined) };
    if (what === "devices.owner") return { value: await deviceOwner(this.env, String(a.device ?? "")) };
    if (what === "devices.call") return { value: await this.#deviceCall(String(a.device ?? ""), String(a.tool ?? ""), a.args) };
    if (isDeviceOp(what)) return callDeviceOp(this.env, what, args, body, stream, this.ctx.props);
    if (what === "assets.fetch") return this.#assets(String(a.path ?? ""));
    if (what.startsWith("artifacts.")) return this.#artifacts(what.slice("artifacts.".length), a, body, stream);
    if (what === "telemetry.query") {
      const service = telemetryService(this.env);
      if (!service) throw new Error(JSON.stringify({ name: "RefusedError", message: "Telemetry SQL isn't bound on this network's edge" }));
      let account: string | undefined;
      let bucketName: string | undefined;
      try {
        const u = new URL(this.env.BUCKET);
        account = u.hostname.split(".")[0];
        bucketName = u.pathname.slice(1);
      } catch {}
      const response = await service.fetch("https://internal/telemetry/query", {
        method: "POST",
        headers: { "content-type": "application/json", "one-internal-telemetry": "1" },
        body: JSON.stringify({ sql: a.sql, account, bucket: bucketName }),
      });
      const said = (await response.json().catch(() => ({ error: `Telemetry SQL answered ${response.status}` }))) as Record<string, unknown>;
      if (!response.ok) {
        const name = response.status === 400 ? "RefusedError" : "Error";
        throw new Error(JSON.stringify({ name, message: typeof said.error === "string" ? said.error : `Telemetry SQL answered ${response.status}` }));
      }
      return { value: said };
    }
    if (what === "telemetry.record") {
      const records = Array.isArray(a.records) ? (a.records as Record<string, unknown>[]) : [];
      const over = typeof a.attributes === "object" && a.attributes !== null ? (a.attributes as Record<string, unknown>) : {};
      const owner = this.ctx.props.actor ?? this.ctx.props.subject ?? "network";
      await recordTelemetry(this.env, records, over, owner);
      return { value: null };
    }
    if (what === "events.subscribed" && a.event === "alert_firing") {
      const app = this.ctx.props.app;
      const names = [`${app}.alert_firing`, `${app}.alert_resolved`];
      const found = (await durable(this.env.ACTORS, `${app}/events/network`, (actor) =>
        actor.run({ app, code: "", name: "events/network", prefix: "", export: "subscribers", args: { names }, subject: "network", caller: null }),
      )) as Answer;
      if ("error" in found) throw new Error(found.error);
      const address = this.env.ADDRESS ?? (await durable(this.env.PRESENCE, "network", (p) => p.networkAddress())) ?? "";
      await durable(this.env.PRESENCE, "network", (p) => p.subscribed((found.value as any) ?? [], address));
      return { value: null };
    }
    if (what === "events.emit" && this.ctx.props.app === "greptimedb") {
      const event = String(a.event ?? "");
      const payload = (a.payload ?? {}) as Record<string, unknown>;
      const subject = "network";
      const emitted = (await durable(this.env.ACTORS, `greptimedb/events/${subject}`, (actor) =>
        actor.run({
          app: "greptimedb",
          code: "",
          name: `events/${subject}`,
          prefix: "",
          export: "emit",
          args: {
            app: "greptimedb",
            event,
            data: payload,
            key: typeof a.idempotencyKey === "string" ? a.idempotencyKey : null,
            declared: { place: "rule" },
            hooks: [],
          },
          subject,
          caller: null,
        }),
      )) as Answer;
      if ("error" in emitted) throw new Error(emitted.error);
      return { value: null };
    }
    let raw = body;
    if (!raw && stream) raw = new Uint8Array(await new Response(stream).arrayBuffer());
    const result = await asked(this.env, "one/platform", { what, args, body: raw?.toBase64() }, this.ctx.props);
    return { value: result.value, ...(typeof result.body === "string" && { body: Uint8Array.fromBase64(result.body) }) };
  }

  async #deviceCall(device: string, named: string, args: unknown): Promise<unknown> {
    const built = await durable(this.env.DEPLOY, "network", (d) =>
      (d as unknown as { app(name: string): Promise<Built | null> }).app(this.ctx.props.app),
    );
    const def = built?.described?.tools.find((t) => t.export === named);
    if (built && def) {
      if (onDevice(built, def)) {
        return callDeviceFunction(this.env, built, def.export, args ?? {}, device, this.ctx.props);
      }
      // Mixed function (uses both device bindings and BLOBS/ASSETS): run in AppActor on Workers with `device` bound.
      const actor = built.described?.app.own === "network" ? "network" : (this.ctx.props.subject ?? "network");
      const call: ActorCall = {
        app: built.name,
        code: built.code,
        name: actor,
        prefix: this.ctx.props.prefix ?? "",
        export: def.export,
        args: args ?? {},
        subject: this.ctx.props.subject,
        caller: this.ctx.props.caller ?? null,
        device,
      };
      const answer = (await durable(
        this.env.ACTORS,
        `${built.name}/${actor}`,
        (a) => a.run(call) as unknown as Promise<Answer>,
        { repeat: false },
      )) as Answer;
      if ("error" in answer) throw new Error(answer.error);
      return answer.value;
    }
    return callDeviceTool(this.env, named, args ?? {}, device, this.ctx.props);
  }

  async #assets(rawPath: string): Promise<{ value: unknown; body?: Uint8Array }> {
    const path = rawPath.replace(/^\/+/, "");
    if (!path || path.split("/").some((p) => p === ".." || p === "")) {
      return { value: { status: 404, headers: {} } };
    }
    const built = await durable(this.env.DEPLOY, "network", (d) =>
      (d as unknown as { app(name: string): Promise<Built | null> }).app(this.ctx.props.app),
    );
    if (built) {
      const zip = await bucket.read(this.env, `${kept(built.owner, built.name, built.code)}source.zip`);
      if (zip) {
        const files = unzipSync(zip, { filter: (f) => f.name === path });
        const bytes = files[path];
        if (!bytes) return { value: { status: 404, headers: {} } };
        return { value: { status: 200, headers: { "content-type": mime.getType(path) ?? "application/octet-stream" } }, body: bytes };
      }
    }
    const result = await asked(this.env, "one/platform", { what: "assets.fetch", args: { path: rawPath } }, this.ctx.props);
    return { value: result.value, ...(typeof result.body === "string" && { body: Uint8Array.fromBase64(result.body) }) };
  }

  async #fetch(
    a: Record<string, any>,
    body?: Uint8Array,
    stream?: ReadableStream<Uint8Array>,
  ): Promise<{ value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }> {
    let url = String(a.url ?? "");
    if (a.query && typeof a.query === "object") {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(a.query as Record<string, unknown>)) {
        for (const one of Array.isArray(v) ? v : [v]) {
          if (one !== null && one !== undefined && one !== "") params.append(k, String(one));
        }
      }
      const extra = params.toString();
      if (extra) url += (url.includes("?") ? "&" : "?") + extra;
    }
    const method = String(a.method ?? "GET").toUpperCase();
    const answer = await fetch(url, {
      method,
      headers: a.headers as HeadersInit | undefined,
      body: method === "GET" || method === "HEAD" ? undefined : (stream ?? body),
    });
    const headers = Object.fromEntries(answer.headers);
    const length = Number(answer.headers.get("content-length") ?? 0);
    if (length > STREAM_ABOVE && answer.body) {
      return { value: { status: answer.status, headers, size: length }, stream: answer.body };
    }
    const bytes = new Uint8Array(await answer.arrayBuffer());
    return { value: { status: answer.status, headers }, body: bytes };
  }

  async #artifacts(
    op: string,
    a: Record<string, any>,
    body?: Uint8Array,
    stream?: ReadableStream<Uint8Array>,
  ): Promise<{ value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }> {
    const keyOf = (key: string) => {
      if (key.includes("..") || key.startsWith("/")) throw new Error(JSON.stringify({ name: "RefusedError", message: `${key} isn't a blob's name` }));
      return key;
    };
    switch (op) {
      case "list": {
        const listed = await bucket.page(this.env, {
          prefix: keyOf(String(a.prefix ?? "")),
          startAfter: a.startAfter ? keyOf(String(a.startAfter)) : undefined,
          cursor: a.cursor ? String(a.cursor) : undefined,
          limit: typeof a.limit === "number" ? a.limit : 1000,
          delimiter: a.delimiter ? String(a.delimiter) : undefined,
        });
        return {
          value: {
            objects: listed.objects,
            truncated: listed.truncated,
            delimitedPrefixes: listed.delimitedPrefixes,
            ...(listed.cursor ? { cursor: listed.cursor } : {}),
          },
        };
      }
      case "head": {
        const got = await bucket.head(this.env, keyOf(String(a.key ?? "")));
        return { value: got };
      }
      case "get": {
        const got = await bucket.open(this.env, keyOf(String(a.key ?? "")));
        if (!got) return { value: null };
        if (got.size > STREAM_ABOVE && got.response.body) {
          return { value: { key: got.key, size: got.size, etag: got.etag }, stream: got.response.body };
        }
        const bytes = new Uint8Array(await got.response.arrayBuffer());
        return { value: { key: got.key, size: bytes.byteLength, etag: got.etag }, body: bytes };
      }
      case "put": {
        const wrote = await bucket.putIf(this.env, keyOf(String(a.key ?? "")), stream ?? body ?? new Uint8Array(), {
          onlyIf: a.onlyIf,
          httpMetadata: a.httpMetadata,
          size: typeof a.size === "number" ? a.size : undefined,
        });
        return { value: wrote };
      }
      case "delete": {
        for (const key of (Array.isArray(a.keys) ? a.keys : []) as string[]) await bucket.remove(this.env, keyOf(key));
        return { value: null };
      }
      case "move": {
        const toPath = (p: string) => `${p.replace(/\/+$/, "")}/`;
        await bucket.moved(this.env, keyOf(toPath(String(a.from ?? ""))), keyOf(toPath(String(a.to ?? ""))));
        return { value: null };
      }
      default:
        throw new Error(`artifacts has no ${op}`);
    }
  }

  async #git(op: string, a: Record<string, any>): Promise<{ value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }> {
    const artifacts = this.env.ARTIFACTS;
    if (!artifacts) {
      throw new Error(JSON.stringify({ name: "RefusedError", message: "Cloudflare Artifacts isn't bound on this network's edge" }));
    }
    try {
      switch (op) {
        case "create":
          return { value: await artifacts.create(String(a.name), a.opts) };
        case "list":
          return { value: await artifacts.list(a.opts) };
        case "import":
          return { value: await artifacts.import(a.params) };
        case "delete":
          return { value: await artifacts.delete(String(a.name)) };
        case "info": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.info() };
        }
        case "createToken": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.createToken(a.scope, a.ttl) };
        }
        case "listTokens": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.listTokens() };
        }
        case "revokeToken": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.revokeToken(String(a.tokenOrId)) };
        }
        case "fork": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.fork(String(a.target), a.opts) };
        }
        case "log": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.log(a.opts) };
        }
        case "readCommit": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.readCommit(String(a.hash)) };
        }
        case "readTree": {
          using repo = await artifacts.get(String(a.name));
          return { value: await repo.readTree(String(a.hash)) };
        }
        case "readBlob": {
          using repo = await artifacts.get(String(a.name));
          const blob = await repo.readBlob(String(a.hash));
          if (blob === null) return { value: null };
          if (blob.size > STREAM_ABOVE) return { value: { size: blob.size, type: blob.type }, stream: blob.stream() };
          return { value: { size: blob.size, type: blob.type }, body: new Uint8Array(await blob.arrayBuffer()) };
        }
        case "readFile": {
          using repo = await artifacts.get(String(a.name));
          const blob = await repo.readFile({ ref: String(a.ref), path: String(a.path) });
          if (blob === null) return { value: null };
          if (blob.size > STREAM_ABOVE) return { value: { size: blob.size, type: blob.type }, stream: blob.stream() };
          return { value: { size: blob.size, type: blob.type }, body: new Uint8Array(await blob.arrayBuffer()) };
        }
        default:
          throw new Error(`git has no ${op}`);
      }
    } catch (error: any) {
      if (error && typeof error.code === "string") {
        throw new Error(JSON.stringify({ name: "StatusError", code: error.code, reason: error.code, message: error.message ?? String(error) }));
      }
      throw error;
    }
  }
}

/** An app's own alarm, which its code sets (`ctx.storage.setAlarm`), beside the next snapshot's in the object's one (`Snapshots`). */
class Timers {
  readonly snapshots: Snapshots;
  constructor(private storage: DurableObjectStorage) {
    this.snapshots = new Snapshots(storage, () => this.app());
  }

  /** The app's own alarm, or null. */
  async app(): Promise<number | null> {
    return (await this.storage.get<number>("alarm")) ?? null;
  }

  async setApp(at: number | null): Promise<void> {
    if (at === null) await this.storage.delete("alarm");
    else await this.storage.put("alarm", at);
    await this.snapshots.arm();
  }
}

/** An Actor's alarm, which its facet's code sets as it asks: the app's own, in a Durable Object's `ctx.storage` alarm's place. */
class Alarm extends RpcTarget {
  constructor(private timers: Timers) {
    super();
  }
  get() {
    return this.timers.app();
  }
  set(at: number) {
    return this.timers.setApp(at);
  }
  delete() {
    return this.timers.setApp(null);
  }
}

/** What an Actor named `events/<subject>` is asked (`events/events.ts`): one of its operations and what it's given. */
const EVENTS_OPS = ["emit", "poll", "subscribe", "unsubscribe", "find", "subscribers", "redeliver"];

/** The facet's RPC, as `facet.dynamic.js` gives it. */
type Facet = {
  /** `wrote`: the call wasn't a query, so what the database holds may have changed. */
  call(call: { name: string; args: unknown; subject: string | null; caller: Caller; env?: Record<string, string>; address?: string | null }, platform: Fetcher, alarm: Alarm): Promise<Answer & { wrote: boolean }>;
  move(message: unknown, alarm: Alarm): Promise<Record<string, unknown>>;
  dump(alarm: Alarm): Promise<{ manifest: unknown; messages: unknown[] }>;
  runAlarm(call: { subject: string | null; env?: Record<string, string>; address?: string | null }, platform: Fetcher, alarm: Alarm): Promise<Answer>;
  envKeys(): Promise<string[]>;
};

/** Whether an error is Cloudflare Workers' per-invocation/facet subrequest limit. */
const isSubrequestLimit = (error: unknown) => /too many subrequests/i.test(String(error ?? ""));

/** One app's Actor: its build, run in a facet, and the alarm its code asks for. */
export class AppActor extends DurableObject<Env> {
  /** The Dynamic Worker its facet runs now, by its id. */
  #running?: string;
  /** The environment keys the app's manifest declares, cached per `#running` build. */
  #envKeys?: string[];
  /** Number of `run()` calls currently executing in the facet, so we never abort the facet mid-call. */
  #inFlight = 0;
  /** The app and subject of an `events/<subject>` Actor, kept for its alarm. */
  #kept?: { app: string; subject: string };
  /** Whose Actor it is and the build it last ran, kept for its alarm. */
  #actor?: Kept;
  #timers = new Timers(this.ctx.storage);
  /** An events Actor's snapshots: its own work's alarm is its Durable Object's. */
  #snapshots = new Snapshots(this.ctx.storage);

  /** A call of the app's function `call.export`, or, for the Actor `events/<subject>`, one of its events' operations. */
  async run(call: ActorCall): Promise<Answer> {
    if (call.name.startsWith("events/")) return this.#events(call);
    await this.#remember(call);
    const whose: Whose = {
      app: call.app,
      subject: call.subject,
      actor: actorOf(call.caller),
      prefix: call.prefix,
      caller: call.caller,
      ...(call.device && { device: call.device }),
    };
    const invoke = async () => {
      const facet = this.#facet(call.app, call.code, whose);
      const [env, address] = await Promise.all([
        this.#env(facet),
        this.env.ADDRESS ? Promise.resolve(this.env.ADDRESS) : durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null),
      ]);
      return facet.call(
        { name: call.export, args: call.args, subject: call.subject, caller: call.caller, env, address },
        this.#platform(whose),
        new Alarm(this.#timers),
      );
    };
    this.#inFlight++;
    try {
      let res = await invoke();
      // A long-lived DO facet accumulates subrequests across calls; if it hits the cap, abort and retry once on a fresh facet.
      if ("error" in res && isSubrequestLimit(res.error) && this.#inFlight === 1) {
        this.#resetFacet(`${call.app} facet subrequest reset`);
        res = await invoke();
      }
      const { wrote, ...answer } = res;
      if (wrote) await this.#timers.snapshots.changed();
      return answer;
    } finally {
      this.#inFlight--;
    }
  }

  /**
   * A message of a move of the Actor's database from the bucket (`move.js`), which its facet takes in, or the object
   * itself for the Actor `events/<subject>`; or `snapshot`, which keeps it in the bucket now; or `restore`, which puts
   * the snapshot back in its place.
   */
  async move(call: Move): Promise<Record<string, unknown>> {
    if (call.name.startsWith("events/")) return moved(this.env, this.ctx.storage, this.#snapshots, call.app, { ...call.message, prefix: call.prefix, name: call.name });
    await this.#remember(call);
    const whose = { app: call.app, subject: call.subject, actor: null };
    const alarm = new Alarm(this.#timers);
    const facet = () => this.#facet(call.app, call.code, whose);
    const folder = folderOf(call);
    if (call.message.op === "snapshot") return keep(this.env, folder, () => facet().dump(alarm));
    if (call.message.op === "restore") {
      const restored = await restore(this.env, folder, (message) => facet().move(message, alarm));
      this.#running = undefined;
      this.ctx.facets.abort(FACET_NAME, new Error(`${call.app}'s data restored`));
      await this.#timers.snapshots.arm();
      return restored;
    }
    const answer = await facet().move(call.message, alarm);
    // What came in is what's to be snapshotted, and its migrations are for the next start of the facet to run.
    if (call.message.op === "finish" && answer.ok === true) {
      this.#running = undefined;
      this.ctx.facets.abort(FACET_NAME, new Error(`${call.app}'s data moved in`));
      await this.#timers.snapshots.changed();
    }
    return answer;
  }

  /** What an app's events for one subject are asked (`events/events.ts`), the object's own SQLite being their database. */
  async #events(call: ActorCall): Promise<Answer> {
    const { app } = call;
    const subject = call.name.slice("events/".length);
    if (this.#kept?.app !== app) await this.ctx.storage.put("events", (this.#kept = { app, subject }));
    await this.#snapshots.remember({ prefix: call.prefix, name: call.name, app });
    const events = this.#eventsOf();
    const args = call.args as Record<string, any>;
    const who: Who = { actor: actorOf(call.caller), subject: call.subject, caller: call.caller };
    try {
      switch (call.export) {
        case "emit": {
          await this.#snapshots.changed();
          const emitted = await events.emit({ ...(args as Parameters<Events["emit"]>[0]), who });
          if (emitted.delivering) this.ctx.waitUntil(emitted.delivering.catch((error) => console.log(`${app}'s events for ${subject}: ${error}`)));
          return { value: { kept: emitted.kept } };
        }
        case "poll":
          return { value: events.poll(args.params) };
        case "subscribe":
          await this.#snapshots.changed();
          return { value: await events.subscribe(args.params, args.declared, who) };
        case "unsubscribe":
          await this.#snapshots.changed();
          return { value: await events.unsubscribe(args.params, who) };
        case "find":
          return { value: events.find(args.id) };
        case "subscribers":
          return { value: events.subscribers(args.names) };
        case "redeliver":
          await events.redeliver();
          return { value: null };
        default:
          return { error: JSON.stringify({ name: "Error", message: `an events Actor has no ${call.export}; it has ${EVENTS_OPS.join(", ")}` }) };
      }
    } catch (error) {
      // What the events say of a call that's wrong is a JSON-RPC error's code and message, which the server hands on.
      if (error instanceof Failed) return { error: JSON.stringify({ name: "Failed", code: error.code, message: error.message }) };
      return { error: JSON.stringify({ name: "Error", message: error instanceof Error ? error.message : String(error) }) };
    }
  }

  #eventsOf() {
    return new Events({
      storage: this.ctx.storage,
      // An app that hooks into an event is told it by the server, which runs it where its Actor is (`one/invoke`).
      invoke: async (hook) => {
        const result = await asked(this.env, "one/invoke", hook, { app: hook.app, subject: hook.subject, actor: null });
        return result.hooked !== false;
      },
      fetch: (request) => fetch(request),
    });
  }

  /** The app's database Actor's alarm, as housekeeping and the snapshot where it's due, or the events' of the Actor `events/<subject>`. */
  async alarm(): Promise<void> {
    const kept = this.#kept ?? (await this.ctx.storage.get<{ app: string; subject: string }>("events"));
    if (kept) {
      await this.#eventsOf().redeliver();
      return this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
    }
    const actor = await this.ctx.storage.get<Kept>("actor");
    if (!actor) return;
    // Leftover server timer Actors (`schedules/own/<app>/`) were copied before `actors_of` skipped them; `Schedules` DO owns Workers schedules now.
    if (actor.name === "schedules") {
      await this.ctx.storage.delete(["alarm", "alarm fails", "snapshot", "snapshot fails"]);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const at = await this.#timers.app();
    if (at !== null && at <= Date.now()) {
      const subject = actor.name === "network" ? "network" : actor.subject;
      const whose: Whose = { app: actor.app, subject, actor: null, prefix: actor.prefix };
      // A Durable Object's alarm is cleared as it runs; the app's code sets its next.
      await this.ctx.storage.delete("alarm");
      let failed: string | null = null;
      try {
        const facet = this.#facet(actor.app, actor.code, whose);
        const [env, address] = await Promise.all([
          this.#env(facet),
          this.env.ADDRESS ? Promise.resolve(this.env.ADDRESS) : durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null),
        ]);
        const answer = await facet.runAlarm({ subject, env, address }, this.#platform(whose), new Alarm(this.#timers));
        await this.#timers.snapshots.changed();
        // Reset an idle facet after each alarm so cumulative subrequests across repeated alarms never exhaust the facet's budget.
        if (this.#inFlight === 0) this.#resetFacet(`${actor.app} alarm cycle reset`);
        if ("error" in answer) failed = answer.error;
      } catch (error) {
        failed = error instanceof Error ? error.message : String(error);
      }
      if (failed !== null) {
        // Back off into the future rather than re-arming a past timestamp or throwing into a tight retry loop.
        const fails = (await this.ctx.storage.get<number>("alarm fails")) ?? 0;
        const delay = Math.min(15 * 60_000, 60_000 * 2 ** Math.min(fails, 4));
        await this.ctx.storage.put("alarm fails", fails + 1);
        if ((await this.#timers.app()) === null) await this.#timers.setApp(Date.now() + delay);
        console.log(JSON.stringify({ telemetry: { name: `${actor.app} alarm`, start: Date.now(), end: Date.now(), attributes: { "one.app": actor.app, "one.actor": actor.name, "one.outcome": "error" }, error: failed.slice(0, 1000) } }));
      } else {
        await this.ctx.storage.delete("alarm fails");
      }
    }
    await this.#timers.snapshots.run(this.env, () => this.#facet(actor.app, actor.code, { app: actor.app, subject: actor.subject, actor: null }).dump(new Alarm(this.#timers)));
  }

  #resetFacet(why: string) {
    this.#running = undefined;
    this.#envKeys = undefined;
    this.ctx.facets.abort(FACET_NAME, new Error(why));
  }

  /** Whose Actor this is and the build that last ran it, which the alarm and snapshots use. */
  async #remember(call: Kept): Promise<void> {
    const subject = call.name === "network" ? "network" : call.subject;
    const now = { app: call.app, code: call.code, name: call.name, prefix: call.prefix, subject };
    if (this.#actor?.code !== call.code || this.#actor.prefix !== call.prefix || this.#actor.subject !== subject) {
      await this.ctx.storage.put("actor", (this.#actor = now));
      await this.#timers.snapshots.remember(folderOf(call));
    }
  }

  #platform(whose: Whose): Fetcher {
    return (this.ctx.exports as unknown as { Platform(options: { props: Whose }): Fetcher }).Platform({ props: whose });
  }

  /** The app's code at `code` in its facet, loaded from where its build is kept where this Worker hasn't it. */
  #facet(app: string, code: string, whose: Whose): Facet {
    // The edge's own modules are in its id, so a new edge loads them anew.
    const id = `${app}@${code}@${this.env.VERSION}`;
    const worker = this.env.LOADER.get(id, async () => dynamic(await this.#built(app, whose)));
    // A facet runs the class it was first given until it's aborted: a new build starts it again, on the same SQLite.
    if (this.#running !== id) {
      this.ctx.facets.abort(FACET_NAME, new Error(`${app} is now ${code}`));
      this.#running = id;
      this.#envKeys = undefined;
    }
    return this.ctx.facets.get(FACET_NAME, () => ({ class: worker.getDurableObjectClass("App") })) as unknown as Facet;
  }

  /** The values of the environment names the app's manifest declares, read from `Presence.environment()` or the Worker's own secrets. */
  async #env(facet: Facet): Promise<Record<string, string>> {
    const keys = (this.#envKeys ??= await facet.envKeys());
    if (keys.length === 0) return {};
    const all = await durable(this.env.PRESENCE, "network", (presence) => presence.environment());
    const self = this.env as unknown as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const key of keys) {
      if (typeof all[key] === "string") out[key] = all[key];
      else if (typeof self[key] === "string") out[key] = self[key];
    }
    return out;
  }

  /** The app's server code as its deploy kept it in the bucket (`deploy/code.ts`), else as a server built it (`one/built`, for an app
   * whose build isn't kept yet): its bundle's modules, beside `one`, which a module imports by a name resolved from its own
   * folder (`server/`'s files are at the root, as `index.js`). */
  async #built(app: string, whose: Whose): Promise<Record<string, string | { wasm: ArrayBuffer }>> {
    const owner = await ownerOf(this.env, app);
    const code = owner ? (await listing(this.env, owner, app))?.code : undefined;
    const files = owner && code ? await build(this.env, owner, app, code) : null;
    if (files) return moduled(files);
    const { files: served } = (await asked(this.env, "one/built", {}, whose)) as { files: Record<string, string> };
    return moduled(Object.fromEntries(Object.entries(served).map(([path, base64]) => [path, Uint8Array.fromBase64(base64)])));
  }
}

/** Whose database an Actor's is: where a server kept it (under `prefix`, the one servers keep their data under). */
const folderOf = ({ app, name, prefix }: Kept): Folder => ({ app, name, prefix });
