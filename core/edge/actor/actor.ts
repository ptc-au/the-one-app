// An app's Actors on Workers (all-Workers step 4): each Actor, an app's database for one subject (`<app>/<name>`), is a
// Durable Object of its own, `AppActor`, which runs the app's server code as a Dynamic Worker (the Worker Loader,
// `env.LOADER`) in a facet (`ctx.facets`), whose own SQLite is the Actor's data (`facet.dynamic.js`). The network's
// servers still decide who may call what, and pass each call of an app they run here (`/network/actor`); what the
// app's code asks of the platform (`env.EVENTS`, `env.BLOBS`, ...) goes back to them, as their person's or as
// housekeeping (`Platform`, `one/platform`), until those services are ported here.
//
// Its one alarm is the sooner of the app's own (what its code sets) and the next snapshot (`Timers`). A snapshot is the
// database as the lines of a move (`move.js`), compressed, kept in the network's bucket in the Actor's own
// folder (`<subject>/own/<app>/workers/snapshot`), where Backups finds it with everything else; `restore` puts it back.
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { durable } from "../durable.ts";
import { dumpMove } from "./move.js";
import { moved, restore, keep, Snapshots, type Folder } from "../snapshots.ts";
import { build, listing, modules as moduled, ownerOf } from "../deploy/code.ts";
import type { Built } from "../deploy/deploy.ts";
import { callDeviceFunction, callDeviceTool, onDevice } from "./devices.ts";
import { invokeEventHook, platformCall } from "../platform.ts";
import { CORE_ONLY_OPS, FORBIDDEN_ENV_KEYS, NORMAL_APP_OPS, systemGrantFor } from "../system.ts";
import FACET from "./facet.dynamic.js";

import MOVE from "./move.js" with { type: "text" };
import { Events, Failed, type Who } from "../events/events.ts";
// The `one` package, the same as the server's runtime gives an app (`one.js`).
import ONE from "../../runtime/js/one.js" with { type: "text" };

/** Who a call is by, as `one.d.ts`'s `Caller` says it: a person's, a sharing link's, or housekeeping. */
export type Caller = {
  kind?: string;
  user?: string;
  link?: string;
  device?: string;
  agent?: boolean;
  app?: string;
  xWing?: string;
  client?: { name?: string | null; web?: boolean; direct?: boolean; signed?: unknown };
  calling?: { screen?: boolean; cli?: boolean };
  permissions?: string[];
} | null;

/** A call of an app's function a server passes on: of `app` at its build `code`, for `subject`, its Actor's `name`. */
export type ActorCall = {
  app: string;
  owner?: string;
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
type Kept = { app: string; owner?: string; code: string; name: string; prefix: string; subject: string | null };

/** Whose call a platform call is: the app or service making it, its subject, its actor, and its full `Caller`. */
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

/** Loads the app's compiled server code from `build.zip` in the bucket, using `owner` and `code` directly when given. */
async function builtModules(env: Env, app: string, owner?: string, code?: string): Promise<Record<string, string | { wasm: ArrayBuffer }>> {
  const resolvedOwner = owner ?? (await ownerOf(env, app));
  const resolvedCode = code ?? (resolvedOwner ? (await listing(env, resolvedOwner, app))?.code : undefined);
  const files = resolvedOwner && resolvedCode ? await build(env, resolvedOwner, app, resolvedCode) : null;
  if (!files) throw new Error(`${app} has no build kept in the bucket`);
  return moduled(files);
}

/** What the app `app`'s build `code` lists of itself, its manifest, tools and triggers, or why its code doesn't load. */
export async function describe(env: Env, app: string, code: string, files: Record<string, Uint8Array>): Promise<{ app: Record<string, any>; tools: unknown[]; triggers: unknown[] }> {
  const worker = env.LOADER.get(`${app}@${code}@${env.VERSION}`, async () => dynamic(moduled(files)));
  return (worker.getEntrypoint("Describer") as unknown as { describe(): Promise<any> }).describe();
}

const actorOf = (caller: Caller) => caller?.user ?? caller?.link ?? null;

/** The telemetry edge Worker (`network-telemetry`), bound via `PARTS.telemetry`. */
function telemetryService(env: Env): Fetcher | null {
  const part = env.PARTS?.["telemetry"];
  if (!part) return null;
  const service = env[part as keyof Env] as unknown as Fetcher | undefined;
  return typeof service?.fetch === "function" ? service : null;
}

/** Converts `env.TELEMETRY.record` entries into Basin Pipelines rows and sends them to `network-telemetry`. */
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

/** What an app's code asks of the platform: answered directly on the edge (`git.*`, plain fetches, telemetry, and `platformCall` in `platform.ts`). */
export class Platform extends WorkerEntrypoint<Env, Whose> {
  async #resolveSystem(): Promise<boolean> {
    const built = await durable(this.env.DEPLOY, "network", (d) =>
      (d as unknown as { app(name: string): Promise<Built | null> }).app(this.ctx.props.app),
    );
    const grant = await systemGrantFor(this.env, built);
    if (grant.system) return true;
    // Expand step: keep existing trusted apps running while one-apps device apps are approved in `network/system-apps`;
    // untrusted/Store apps are restricted to normal bindings immediately. Removed in the contract step.
    return built?.trusted === true;
  }

  async call(
    what: string,
    args: unknown,
    body?: Uint8Array,
    stream?: ReadableStream<Uint8Array>,
  ): Promise<{ value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }> {
    if (CORE_ONLY_OPS.has(what)) {
      throw new Error(JSON.stringify({ name: "RefusedError", message: `${what} is internal to One Core.` }));
    }
    const isSystem = await this.#resolveSystem();
    if (!isSystem && !NORMAL_APP_OPS.has(what)) {
      throw new Error(JSON.stringify({ name: "RefusedError", message: `${this.ctx.props.app} cannot call ${what}: requires system app approval in Settings.` }));
    }
    const a = (args ?? {}) as Record<string, any>;
    if (what.startsWith("git.")) return this.#git(what.slice("git.".length), a);
    if (what === "fetch" && !a.vault && !a.account) return this.#fetch(a, body, stream);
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
    if (what === "devices.call") return { value: await this.#deviceCall(String(a.device ?? ""), String(a.tool ?? ""), a.args, a.direct === true) };
    return platformCall(this.env, what, a, this.ctx.props, body, stream, { system: isSystem });
  }

  async #deviceCall(device: string, named: string, args: unknown, direct = false): Promise<unknown> {
    const built = await durable(this.env.DEPLOY, "network", (d) =>
      (d as unknown as { app(name: string): Promise<Built | null> }).app(this.ctx.props.app),
    );
    const def = built?.described?.tools.find((t) => t.export === named);
    const canDirect = direct && this.ctx.props.caller?.client?.direct === true && Boolean(this.ctx.props.caller?.device);
    if (built && def) {
      if (onDevice(built, def)) {
        if (canDirect) {
          return {
            $handoff: {
              kind: "function",
              device,
              app: built.name,
              export: def.export,
              code: built.ui,
              args: args ?? {},
              subject: this.ctx.props.subject,
              caller: this.ctx.props.caller ?? null,
            },
          };
        }
        return callDeviceFunction(this.env, built, def.export, args ?? {}, device, this.ctx.props);
      }
      // Mixed function (uses both device bindings and BLOBS/ASSETS, no DB): run in a stateless Dynamic Worker entrypoint
      // with `device` bound, avoiding re-entering the same AppActor DO.
      const whose: Whose = { ...this.ctx.props, device };
      const id = `${built.name}@${built.code}@${this.env.VERSION}`;
      const worker = this.env.LOADER.get(id, async () => dynamic(await builtModules(this.env, built.name, built.owner, built.code)));
      const address = this.env.ADDRESS ?? (await durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null));
      const platform = (this.ctx.exports as unknown as { Platform(options: { props: Whose }): Fetcher }).Platform({ props: whose });
      const runner = worker.getEntrypoint("Runner") as unknown as {
        run(call: { name: string; args: unknown; subject: string | null; caller: Caller; address: string | null }, platform: Fetcher): Promise<Answer>;
      };
      const answer = await runner.run(
        { name: def.export, args: args ?? {}, subject: whose.subject, caller: whose.caller ?? null, address },
        platform,
      );
      if ("error" in answer) throw new Error(answer.error);
      return answer.value;
    }
    if (canDirect) {
      return { $handoff: { kind: "tool", device, app: this.ctx.props.app, tool: named, args: args ?? {} } };
    }
    return callDeviceTool(this.env, named, args ?? {}, device, this.ctx.props);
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
  call(
    call: { name: string; args: unknown; subject: string | null; actorName?: string; caller: Caller; env?: Record<string, string>; address?: string | null },
    platform: Fetcher,
    alarm: Alarm,
  ): Promise<Answer & { wrote: boolean; pending?: boolean }>;
  move(message: unknown, alarm: Alarm): Promise<Record<string, unknown>>;
  dump(alarm: Alarm): Promise<ReadableStream<Uint8Array>>;
  runAlarm(
    call: { subject: string | null; actorName?: string; env?: Record<string, string>; address?: string | null },
    platform: Fetcher,
    alarm: Alarm,
  ): Promise<Answer & { pending?: boolean }>;
  drain(): Promise<void>;
  envKeys(): Promise<string[]>;
};

/** Whether an error is Cloudflare Workers' per-invocation/facet subrequest limit. */
const isSubrequestLimit = (error: unknown) => /too many subrequests/i.test(String(error ?? ""));

/** One app's Actor: its build, run in a facet, and the alarm its code asks for. */
export class AppActor extends DurableObject<Env> {
  /** The Dynamic Worker its facet runs now, by its id. */
  #running?: string;
  /** The environment keys the app's manifest declares, cached by build id across facet resets. */
  #envKeys?: { id: string; keys: string[] };
  /** Number of facet operations currently executing, so we never abort the facet mid-call. */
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
    const subject = call.name === "network" ? "network" : (call.subject ?? call.name.replace(/^events\//, ""));
    console.log(JSON.stringify({ telemetry: { attributes: { "one.app": call.app, ...(subject && { "one.for": subject }), "one.actor": call.name } } }));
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
    let facet: Facet | undefined;
    let pending = false;
    const invoke = async () => {
      facet = this.#facet(call.app, call.code, whose, call.owner);
      const [env, address] = await Promise.all([
        this.#env(facet, call.app),
        this.env.ADDRESS ? Promise.resolve(this.env.ADDRESS) : durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null),
      ]);
      return facet.call(
        { name: call.export, args: call.args, subject: call.subject, actorName: call.name, caller: call.caller, env, address },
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
      pending = res.pending === true;
      const { wrote, pending: _pending, ...answer } = res;
      if (wrote) await this.#timers.snapshots.changed();
      return answer;
    } finally {
      this.#inFlight--;
      this.#release(facet, pending, `${call.app} idle`);
    }
  }

  /**
   * A message of a move of the Actor's database from the bucket (`move.js`), which its facet takes in, or the object
   * itself for the Actor `events/<subject>`; or `snapshot`, which keeps it in the bucket now; or `restore`, which puts
   * the snapshot back in its place.
   */
  async move(call: Move): Promise<Record<string, unknown>> {
    const subject = call.name === "network" ? "network" : (call.subject ?? call.name.replace(/^events\//, ""));
    console.log(JSON.stringify({ telemetry: { attributes: { "one.app": call.app, ...(subject && { "one.for": subject }), "one.actor": call.name } } }));
    if (call.name.startsWith("events/")) return moved(this.env, this.ctx.storage, this.#snapshots, call.app, { ...call.message, prefix: call.prefix, name: call.name });
    await this.#remember(call);
    const whose = { app: call.app, subject: call.subject, actor: null };
    const alarm = new Alarm(this.#timers);
    const facet = () => this.#facet(call.app, call.code, whose, call.owner);
    const folder = folderOf(call);
    if (call.message.op === "snapshot") {
      this.#inFlight++;
      try {
        return await keep(this.env, folder, () => facet().dump(alarm));
      } finally {
        this.#inFlight--;
        this.#release(undefined, false, `${call.app} snapshot idle`);
      }
    }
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
      // An app that hooks into an event is told directly on its AppActor (`platform.ts`).
      invoke: (hook) => invokeEventHook(this.env, hook),
      fetch: (request) => fetch(request),
    });
  }

  /** The app's database Actor's alarm, as housekeeping and the snapshot where it's due, or the events' of the Actor `events/<subject>`. */
  async alarm(): Promise<void> {
    const kept = this.#kept ?? (await this.ctx.storage.get<{ app: string; subject: string }>("events"));
    if (kept) {
      console.log(JSON.stringify({ telemetry: { attributes: { "one.app": kept.app, "one.for": kept.subject, "one.actor": `events/${kept.subject}` } } }));
      await this.#eventsOf().redeliver();
      return this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
    }
    const actor = await this.ctx.storage.get<Kept>("actor");
    if (!actor) return;
    const subject = actor.name === "network" ? "network" : actor.subject;
    console.log(JSON.stringify({ telemetry: { attributes: { "one.app": actor.app, ...(subject && { "one.for": subject }), "one.actor": actor.name } } }));
    // Leftover server timer Actors (`schedules/own/<app>/`) were copied before `actors_of` skipped them; `Schedules` DO owns Workers schedules now.
    if (actor.name === "schedules") {
      await this.ctx.storage.delete(["alarm", "alarm fails", "snapshot", "snapshot fails"]);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    // Stop alarms for apps that have been uninstalled/deleted so removed Actors don't error every 15 minutes.
    const resolvedOwner = actor.owner ?? (await ownerOf(this.env, actor.app));
    const listed = resolvedOwner ? await listing(this.env, resolvedOwner, actor.app) : null;
    if (listed?.generation === undefined) {
      await this.ctx.storage.delete(["alarm", "alarm fails", "snapshot", "snapshot fails"]);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const at = await this.#timers.app();
    this.#inFlight++;
    let facet: Facet | undefined;
    let pending = false;
    try {
      if (at !== null && at <= Date.now()) {
        const whose: Whose = { app: actor.app, subject, actor: null, caller: { kind: "housekeeping", permissions: [] }, prefix: actor.prefix };
        // A Durable Object's alarm is cleared as it runs; the app's code sets its next.
        await this.ctx.storage.delete("alarm");
        let failed: string | null = null;
        try {
          facet = this.#facet(actor.app, actor.code, whose, actor.owner);
          const [env, address] = await Promise.all([
            this.#env(facet, actor.app),
            this.env.ADDRESS ? Promise.resolve(this.env.ADDRESS) : durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null),
          ]);
          const answer = await facet.runAlarm({ subject, actorName: actor.name, env, address }, this.#platform(whose), new Alarm(this.#timers));
          pending = answer.pending === true;
          await this.#timers.snapshots.changed();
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
          console.log(JSON.stringify({ telemetry: { name: `${actor.app} alarm`, start: Date.now(), end: Date.now(), attributes: { "one.app": actor.app, ...(subject && { "one.for": subject }), "one.actor": actor.name, "one.outcome": "error" }, error: failed.slice(0, 1000) } }));
        } else {
          await this.ctx.storage.delete("alarm fails");
        }
      }
      await this.#timers.snapshots.run(this.env, () => this.#facet(actor.app, actor.code, { app: actor.app, subject: actor.subject, actor: null }, actor.owner).dump(new Alarm(this.#timers)));
    } finally {
      this.#inFlight--;
      this.#release(facet, pending, `${actor.app} alarm idle`);
    }
  }

  /** Aborts an idle SQLite facet so the parent DO becomes hibernation-eligible immediately (workerd#6800). */
  #release(facet: Facet | undefined, pending: boolean, why: string) {
    if (this.#inFlight > 0 || this.#running === undefined) return;
    if (!pending || !facet) {
      this.#resetFacet(why);
      return;
    }
    this.ctx.waitUntil(
      facet.drain().catch(() => {}).finally(() => {
        if (this.#inFlight === 0 && this.#running !== undefined) this.#resetFacet(why);
      }),
    );
  }

  #resetFacet(why: string) {
    this.#running = undefined;
    this.ctx.facets.abort(FACET_NAME, new Error(why));
  }

  /** Whose Actor this is and the build that last ran it, which the alarm and snapshots use. */
  async #remember(call: Kept): Promise<void> {
    const subject = call.name === "network" ? "network" : call.subject;
    const owner = call.owner ?? this.#actor?.owner;
    const now = { app: call.app, ...(owner && { owner }), code: call.code, name: call.name, prefix: call.prefix, subject };
    if (this.#actor?.code !== call.code || this.#actor.owner !== owner || this.#actor.prefix !== call.prefix || this.#actor.subject !== subject) {
      await this.ctx.storage.put("actor", (this.#actor = now));
      await this.#timers.snapshots.remember(folderOf(call));
    }
  }

  #platform(whose: Whose): Fetcher {
    return (this.ctx.exports as unknown as { Platform(options: { props: Whose }): Fetcher }).Platform({ props: whose });
  }

  /** The app's code at `code` in its facet, loaded from where its build is kept where this Worker hasn't it. */
  #facet(app: string, code: string, whose: Whose, owner?: string): Facet {
    // The edge's own modules are in its id, so a new edge loads them anew.
    const id = `${app}@${code}@${this.env.VERSION}`;
    const worker = this.env.LOADER.get(id, async () => dynamic(await this.#built(app, code, owner)));
    // A facet runs the class it was first given until it's aborted: a new build starts it again, on the same SQLite.
    if (this.#running !== id) {
      if (this.#running !== undefined) this.ctx.facets.abort(FACET_NAME, new Error(`${app} is now ${code}`));
      this.#running = id;
    }
    return this.ctx.facets.get(FACET_NAME, () => ({ class: worker.getDurableObjectClass("App") })) as unknown as Facet;
  }

  /**
   * Returns only the network environment keys that this app declares in `defineApp({ environment })`
   * AND is explicitly granted as an approved `system` app. Never exposes Worker secrets (`BUCKET`,
   * `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, etc.).
   */
  async #env(facet: Facet, appName: string): Promise<Record<string, string>> {
    const id = this.#running ?? "";
    const declared = this.#envKeys?.id === id ? this.#envKeys.keys : (this.#envKeys = { id, keys: await facet.envKeys() }).keys;
    if (declared.length === 0) return {};
    const built = await durable(this.env.DEPLOY, "network", (d) =>
      (d as unknown as { app(name: string): Promise<Built | null> }).app(appName),
    );
    const grant = await systemGrantFor(this.env, built);
    if (!grant.system || grant.env.length === 0) return {};
    const allowed = declared.filter((key) => grant.env.includes(key) && !FORBIDDEN_ENV_KEYS.has(key));
    if (allowed.length === 0) return {};
    const all = await durable(this.env.PRESENCE, "network", (presence) => presence.environment());
    const out: Record<string, string> = {};
    for (const key of allowed) {
      if (typeof all[key] === "string") out[key] = all[key];
    }
    return out;
  }

  /** The app's server code as its deploy kept it in the bucket (`deploy/code.ts`), else as a server built it (`one/built`, for an app
   * whose build isn't kept yet): its bundle's modules, beside `one`, which a module imports by a name resolved from its own
   * folder (`server/`'s files are at the root, as `index.js`). */
  #built(app: string, code: string, owner?: string): Promise<Record<string, string | { wasm: ArrayBuffer }>> {
    return builtModules(this.env, app, owner, code);
  }
}

/** Whose database an Actor's is: where a server kept it (under `prefix`, the one servers keep their data under). */
const folderOf = ({ app, name, prefix }: Kept): Folder => ({ app, name, prefix });
