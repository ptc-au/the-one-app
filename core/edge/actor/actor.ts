// Each app's Actor (`<app>/<name>`) runs as a Durable Object (`AppActor`) hosting the app's
// compiled server code in a Dynamic Worker facet (`facet.dynamic.js`) backed by the facet's
// SQLite storage.
//
// An Actor that finds it runs far from the network's people moves its data to a new object made near them, the next
// generation of its name (`actorObject`), and from then on answers every call with `{ moved }` so callers go there.
//
// Its single alarm multiplexes the app's own alarm (`ctx.storage.setAlarm`) and periodic
// snapshots (`Snapshots`). Idle facets are aborted after a short idle window (`FACET_IDLE_MS`)
// so the parent Durable Object becomes hibernation-eligible (workerd#6800) while back-to-back
// calls reuse the warm facet.
import { DurableObject, RpcTarget } from "cloudflare:workers";
import { currentAccessStamp, withAccessScope } from "../access.ts";
import { actorObject, durable, NEAR, type Moved } from "../durable.ts";
import { alike, type Restored, type Tables } from "./move-app.ts";
import { SCHEDULES } from "../mcp/schedules.ts";
import { currentTrace, step, timed, withSpans } from "../trace.ts";
import { dumpMove } from "./move.js";
import { moved, restore, keep, Snapshots, type Folder } from "../snapshots.ts";
import { build, listing, modules as moduled, nameOf, ownerOf } from "../deploy/code.ts";
import { cachedDeployedApp, invokeEventHook } from "../platform.ts";
import { FORBIDDEN_ENV_KEYS, systemGrantFor, type ResolvedSystemGrant } from "../system.ts";
import { bindingsFor, type AppBindings } from "./bindings.ts";
import FACET from "./facet.dynamic.js";
import MOVE from "./move.js" with { type: "text" };
import { Events, Failed, type Who } from "../events/events.ts";
import ONE from "../../runtime/js/one.js" with { type: "text" };

/** Caller identity matching `one.d.ts`'s `Caller`: person, sharing link, or housekeeping. */
export type Caller = {
  kind?: string;
  user?: string;
  link?: string;
  device?: string;
  agent?: boolean;
  app?: string;
  xWing?: string;
  client?: { name?: string | null; web?: boolean; signed?: unknown };
  calling?: { screen?: boolean; cli?: boolean };
  permissions?: string[];
} | null;

/** Pre-resolved app metadata passed into RPC binding props so bindings skip Deploy and access-stamp lookups. */
export type AppDescriptor = {
  owner: string;
  own?: string;
  code: string;
  ui: string;
  trusted: boolean;
  system: boolean;
};

/** Call payload sent to `AppActor.run`. */
export type ActorCall = {
  app: string;
  owner?: string;
  own?: string;
  code: string;
  ui?: string;
  trusted?: boolean;
  name: string;
  prefix: string;
  export: string;
  args: unknown;
  subject: string | null;
  caller: Caller;
  device?: string;
  /** The span of the request it's for, which the Actor's spans go under. */
  traceparent?: string;
  /** The access stamp the request read, which the call is checked against (`access.ts`). */
  stamp?: string;
};

/** Tool execution answer or JSON-serialized error payload. */
/** `wrote` where the call wrote to the database, which a schedule tells the app's clients of. */
export type Answer = ({ value: unknown } | { error: string }) & { wrote?: boolean };

/** Snapshot, restore, or database move message for `AppActor.move`. */
export type Move = Kept & { message: { op: string } & Record<string, unknown> };

/** Metadata persisted in DO storage for alarms and snapshots. */
type Kept = { app: string; owner?: string; code: string; name: string; prefix: string; subject: string | null };

/** Per-call identity and pre-resolved app descriptor carried in binding WorkerEntrypoint props. */
export type Whose = {
  app: string;
  subject: string | null;
  actor: string | null;
  prefix?: string;
  caller?: Caller;
  device?: string;
  descriptor?: AppDescriptor;
  /** The span of the request the call is for. */
  traceparent?: string;
  /** The access stamp that request read. */
  stamp?: string;
};

const COMPATIBILITY = "2026-11-01";
const FACET_NAME = "app";

/** Keep a warm facet across bursts of calls, then abort so the parent DO can hibernate (workerd#6800). */
const FACET_IDLE_MS = 10_000;
/** Reuse decrypted `Presence.environment()` values within the DO for 5 minutes (also invalidated on access stamp change). */
const ENV_CACHE_TTL = 5 * 60_000;

/** Dynamic Worker bundle configuration for an app's server modules. */
export const dynamic = (modules: Record<string, string | { wasm: ArrayBuffer }>): WorkerLoaderWorkerCode => ({
  compatibilityDate: COMPATIBILITY,
  compatibilityFlags: ["nodejs_als"],
  mainModule: "facet.js",
  modules: { "facet.js": FACET, one: { js: ONE }, move: { js: MOVE }, ...modules },
  // App code reaches the network only via `env.FETCH`.
  globalOutbound: null,
});

/** Loads the compiled server modules of the app `app` (its `idOf`) from `build.zip` in R2. */
export async function builtModules(env: Env, app: string, owner?: string, code?: string): Promise<Record<string, string | { wasm: ArrayBuffer }>> {
  const resolvedOwner = owner ?? (await ownerOf(env, app));
  const name = resolvedOwner ? nameOf(resolvedOwner, app) : app;
  const resolvedCode = code ?? (resolvedOwner ? (await listing(env, resolvedOwner, name))?.code : undefined);
  const files = resolvedOwner && resolvedCode ? await build(env, resolvedOwner, name, resolvedCode) : null;
  if (!files) throw new Error(`${app} has no build kept in the bucket`);
  return moduled(files);
}

/** Extracts an app build's manifest, tools, and triggers via its `Describer` entrypoint. */
export async function describe(env: Env, app: string, code: string, files: Record<string, Uint8Array>): Promise<{ app: Record<string, any>; tools: unknown[]; triggers: unknown[] }> {
  const worker = env.LOADER.get(`${app}@${code}@${env.VERSION}`, async () => dynamic(moduled(files)));
  return (worker.getEntrypoint("Describer") as unknown as { describe(): Promise<any> }).describe();
}

const actorOf = (caller: Caller) => caller?.user ?? caller?.link ?? null;

/** Multiplexes the app's own alarm with periodic snapshot alarms on the DO's single alarm slot. */
class Timers {
  readonly snapshots: Snapshots;
  /** The app's alarm that's being run. It stays stored until the run ends, so a run that's cut short runs again. */
  running: number | null = null;
  constructor(private storage: DurableObjectStorage) {
    this.snapshots = new Snapshots(storage, () => this.app());
  }

  async app(): Promise<number | null> {
    return (await this.storage.get<number>("alarm")) ?? null;
  }

  /** The app's own alarm as a snapshot keeps it, and as the app sees it during a run of it: none. */
  async own(): Promise<number | null> {
    const at = await this.app();
    return at === this.running ? null : at;
  }

  async setApp(at: number | null): Promise<void> {
    if (at === null) await this.storage.delete("alarm");
    else await this.storage.put("alarm", at);
    await this.snapshots.arm();
  }
}

/** RPC bridge giving a Dynamic Worker facet access to its parent DO's alarm slot. */
class Alarm extends RpcTarget {
  constructor(private timers: Timers) {
    super();
  }
  /** What the app sees while its alarm runs: none, as in Cloudflare, until it sets one. */
  async get() {
    const at = await this.timers.app();
    return at === this.timers.running ? null : at;
  }
  set(at: number) {
    return this.timers.setApp(at);
  }
  delete() {
    return this.timers.setApp(null);
  }
}

const EVENTS_OPS = ["emit", "poll", "find", "redeliver"];

/** RPC interface implemented by `App` in `facet.dynamic.js`. */
type Facet = {
  call(
    call: { name: string; args: unknown; subject: string | null; actorName?: string; caller: Caller; env?: Record<string, string>; address?: string | null },
    bindings: AppBindings,
    alarm: Alarm,
  ): Promise<Answer & { wrote: boolean; pending?: boolean }>;
  move(message: unknown, alarm: Alarm): Promise<Record<string, unknown>>;
  /** Starts reading the database as the lines of a move, with the app's own alarm it keeps: an id for `dumpNext`. */
  dump(own: number | null): Promise<string>;
  /** The next line of a dump, or null after the last. */
  dumpNext(id: string): Promise<string | null>;
  runAlarm(
    call: { subject: string | null; actorName?: string; env?: Record<string, string>; address?: string | null },
    bindings: AppBindings,
    alarm: Alarm,
  ): Promise<Answer & { pending?: boolean }>;
  drain(): Promise<void>;
  envKeys(): Promise<string[]>;
};

const isSubrequestLimit = (error: unknown) => /too many subrequests/i.test(String(error ?? ""));

/** Durable Object hosting one app Actor (`<app>/<name>`), its SQLite facet, alarms, and snapshots. */
export class AppActor extends DurableObject<Env> {
  #running?: string;
  #envKeys?: { id: string; keys: string[] };
  #envCache?: { key: string; stamp: string; value: Record<string, string>; until: number };
  #address?: string | null;
  #inFlight = 0;
  #idleTimer?: ReturnType<typeof setTimeout>;
  #idleResolve?: () => void;
  #idleGeneration = 0;
  #kept?: { app: string; subject: string };
  #actor?: Kept;
  #told = false;
  #colo?: string;
  #learning?: Promise<void>;
  /** The generation this Actor's data moved to, once it has. */
  #moved?: number;
  /** Whether what was left of the data after it moved is gone. */
  #cleared = false;
  /** A move under way: calls wait for it. */
  #moving?: Promise<void>;
  /** Whether a move is waiting for the calls under way to end, or has started, or failed (this instance then stays). */
  #leaving = false;
  #calls = 0;
  #quiet?: () => void;
  #timers = new Timers(this.ctx.storage);
  #snapshots = new Snapshots(this.ctx.storage);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(() => this.#timers.snapshots.ensure());
  }

  /** Runs an app tool/schedule/webhook call, or an `events/<subject>` operation. A moved Actor's `Moved` answer is `callActor`'s alone. */
  run(call: ActorCall): Promise<Answer> {
    return this.#enter(async () => {
      // A call reaches a new generation only once the old one has switched.
      await this.#arrived();
      return this.#call(call);
    }) as Promise<Answer>;
  }

  async #call(call: ActorCall): Promise<Answer> {
    const subject = call.name === "network" ? "network" : (call.subject ?? call.name.replace(/^events\//, ""));
    const colo = await this.#where();
    console.log(JSON.stringify({ telemetry: { attributes: { "one.app": call.app, ...(subject && { "one.for": subject }), "one.actor": call.name, ...(colo && { "one.colo": colo }) } } }));
    if (call.name.startsWith("events/")) return this.#events(call);
    return withSpans(() => this.#run(call), call.traceparent);
  }

  #run(call: ActorCall): Promise<Answer> {
    return withAccessScope(async () => {
      await timed("remember", () => this.#remember(call));
      await timed("snapshots ensure", () => this.#timers.snapshots.ensure());
      const { descriptor, grant } = await timed("resolve app", () => this.#resolveApp(call.app, call));
      const whose: Whose = {
        app: call.app,
        subject: call.subject,
        actor: actorOf(call.caller),
        prefix: call.prefix,
        caller: call.caller,
        ...(call.device && { device: call.device }),
        descriptor,
        ...(call.traceparent && { traceparent: call.traceparent }),
        ...(call.stamp !== undefined && { stamp: call.stamp }),
      };
      let facet: Facet | undefined;
      let pending = false;
      const invoke = async () => {
        facet = this.#facet(call.app, call.code, call.owner ?? descriptor.owner);
        const [env, address] = await timed("environment", () => Promise.all([this.#env(facet!, grant), this.#networkAddress()]));
        return timed("facet call", () => facet!.call(
          { name: call.export, args: call.args, subject: call.subject, actorName: call.name, caller: call.caller, env, address },
          bindingsFor(this.ctx.exports, whose),
          new Alarm(this.#timers),
        ));
      };
      this.#cancelIdle();
      this.#inFlight++;
      try {
        let res = await invoke();
        // A warm facet accumulates subrequests across calls; if it hits the cap, reset and retry once.
        if ("error" in res && isSubrequestLimit(res.error) && this.#inFlight === 1) {
          this.#resetFacet(`${call.app} facet subrequest reset`);
          res = await invoke();
        }
        pending = res.pending === true;
        const { wrote, pending: _pending, ...answer } = res;
        if (wrote) {
          await this.#timers.snapshots.changed();
          await this.#listed(call);
        }
        return wrote ? { ...answer, wrote } : answer;
      } finally {
        this.#inFlight--;
        this.#release(facet, pending, `${call.app} idle`, false);
      }
    }, call.stamp);
  }

  /** Handles snapshot, restore, and move messages for this Actor's SQLite database. */
  move(call: Move): Promise<Record<string, unknown>> {
    return this.#enter(() => this.#move(call)) as Promise<Record<string, unknown>>;
  }

  async #move(call: Move): Promise<Record<string, unknown>> {
    if (call.message.op === "arrived") return this.#arrived();
    // Restored as the next generation of a moving Actor: its alarm waits until the old one has switched (`#arrived`).
    if (call.message.op === "restore" && call.message.arriving === true) this.ctx.storage.kv.put("arriving", true);
    const subject = call.name === "network" ? "network" : (call.subject ?? call.name.replace(/^events\//, ""));
    console.log(JSON.stringify({ telemetry: { attributes: { "one.app": call.app, ...(subject && { "one.for": subject }), "one.actor": call.name } } }));
    if (call.message.op === "clear") {
      this.#resetFacet(`${call.app}'s data moved`);
      this.ctx.facets.delete(FACET_NAME);
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.deleteAlarm();
      this.#kept = undefined;
      this.#actor = undefined;
      this.#told = false;
      this.#colo = undefined;
      return { ok: true, cleared: true };
    }
    if (call.name.startsWith("events/")) {
      // A restored events Actor is that subject's, as its first call would make it.
      if (call.message.op === "restore") {
        const subject = call.name.slice("events/".length);
        await this.ctx.storage.put("events", (this.#kept = { app: call.app, subject }));
        await this.#snapshots.remember({ prefix: call.prefix, name: call.name, app: call.app });
      }
      return moved(this.env, this.ctx.storage, this.#snapshots, call.app, { ...call.message, prefix: call.prefix, name: call.name });
    }
    // Reading the database doesn't change whose Actor this is. A move (`move-app.ts`) inspects and snapshots the old
    // Actor under the new app's id; remembering that would send the old Actor's own later snapshots into the new one's
    // folder, where a move that stopped leaves them as the new Actor's newest.
    if (call.message.op !== "inspect" && call.message.op !== "snapshot") await this.#remember(call);
    await this.#timers.snapshots.ensure();
    const facet = () => this.#facet(call.app, call.code, call.owner);
    const folder = folderOf(call);
    if (call.message.op === "snapshot") {
      this.#cancelIdle();
      this.#inFlight++;
      try {
        return await keep(this.env, folder, () => this.#dump(facet));
      } finally {
        this.#inFlight--;
        this.#release(undefined, false, `${call.app} snapshot idle`, true);
      }
    }
    if (call.message.op === "restore") {
      const alarm = new Alarm(this.#timers);
      const restored = await restore(this.env, folder, (message) => facet().move(message, alarm));
      this.#resetFacet(`${call.app}'s data restored`);
      await this.#timers.snapshots.arm();
      return restored;
    }
    const answer = await facet().move(call.message, new Alarm(this.#timers));
    if (call.message.op === "finish" && answer.ok === true) {
      this.#resetFacet(`${call.app}'s data moved in`);
      await this.#timers.snapshots.changed();
    }
    return answer;
  }

  /** Handles `events/<subject>` Actor operations directly on this DO's SQLite. */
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
          if (emitted.delivering) this.ctx.waitUntil(this.#hold(emitted.delivering).catch((error) => console.log(`${app}'s events for ${subject}: ${error}`)));
          return { value: { kept: emitted.kept } };
        }
        case "poll":
          return { value: events.poll(args.params) };
        case "find":
          return { value: events.find(args.id) };
        case "redeliver":
          await events.redeliver();
          return { value: null };
        default:
          return { error: JSON.stringify({ name: "Error", message: `an events Actor has no ${call.export}; it has ${EVENTS_OPS.join(", ")}` }) };
      }
    } catch (error) {
      if (error instanceof Failed) return { error: JSON.stringify({ name: "Failed", code: error.code, message: error.message }) };
      return { error: JSON.stringify({ name: "Error", message: error instanceof Error ? error.message : String(error) }) };
    }
  }

  #eventsOf() {
    return new Events({
      storage: this.ctx.storage,
      invoke: (hook) => invokeEventHook(this.env, hook),
    });
  }

  /**
   * Runs due app alarms and periodic snapshots. It never throws: Cloudflare retries a handler that throws a few times
   * and then stops it for good, so a failure here backs off into an alarm of our own instead.
   */
  async alarm(): Promise<void> {
    await this.#enter(() => this.#alarm());
  }

  async #alarm(): Promise<void> {
    if (this.ctx.storage.kv.get("arriving") !== undefined) {
      this.ctx.storage.kv.put("missed alarm", true);
      return;
    }
    try {
      await this.#alarmed();
    } catch (error) {
      const fails = (await this.ctx.storage.get<number>("alarm fails")) ?? 0;
      await this.ctx.storage.put("alarm fails", fails + 1);
      await this.ctx.storage.setAlarm(Date.now() + Math.min(15 * 60_000, 60_000 * 2 ** Math.min(fails, 4)));
      const app = (this.#actor ?? (await this.ctx.storage.get<Kept>("actor")))?.app ?? (await this.ctx.storage.get<{ app: string }>("events"))?.app;
      console.log(JSON.stringify({ telemetry: { name: `${app ?? "app"} alarm`, start: Date.now(), end: Date.now(), attributes: { ...(app && { "one.app": app }), "one.outcome": "error" }, error: String(error instanceof Error ? error.message : error).slice(0, 1000) } }));
    }
  }

  async #alarmed(): Promise<void> {
    const kept = this.#kept ?? (await this.ctx.storage.get<{ app: string; subject: string }>("events"));
    if (kept) {
      console.log(JSON.stringify({ telemetry: { attributes: { "one.app": kept.app, "one.for": kept.subject, "one.actor": `events/${kept.subject}` } } }));
      await this.#eventsOf().redeliver();
      await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
      await this.ctx.storage.delete("alarm fails");
      return;
    }
    const actor = await this.ctx.storage.get<Kept>("actor");
    if (!actor) return;
    const subject = actor.name === "network" ? "network" : actor.subject;
    console.log(JSON.stringify({ telemetry: { attributes: { "one.app": actor.app, ...(subject && { "one.for": subject }), "one.actor": actor.name } } }));
    if (actor.name === "schedules") {
      await this.ctx.storage.delete(["alarm", "alarm fails", "snapshot", "snapshot fails"]);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const resolvedOwner = actor.owner ?? (await ownerOf(this.env, actor.app));
    const listed = resolvedOwner ? await listing(this.env, resolvedOwner, nameOf(resolvedOwner, actor.app)) : null;
    if (listed?.generation === undefined) {
      await this.ctx.storage.delete(["alarm", "alarm fails", "snapshot", "snapshot fails"]);
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await withAccessScope(async () => {
      const at = await this.#timers.app();
      this.#cancelIdle();
      this.#inFlight++;
      let facet: Facet | undefined;
      let pending = false;
      try {
        if (at !== null && at <= Date.now()) {
          const { descriptor, grant } = await this.#resolveApp(actor.app, actor);
          const whose: Whose = {
            app: actor.app,
            subject,
            actor: null,
            caller: { kind: "housekeeping", permissions: [] },
            prefix: actor.prefix,
            descriptor,
          };
          this.#timers.running = at;
          let failed: string | null = null;
          try {
            facet = this.#facet(actor.app, actor.code, actor.owner ?? descriptor.owner);
            const [env, address] = await Promise.all([
              this.#env(facet, grant),
              this.#networkAddress(),
            ]);
            const answer = await facet.runAlarm({ subject, actorName: actor.name, env, address }, bindingsFor(this.ctx.exports, whose), new Alarm(this.#timers));
            pending = answer.pending === true;
            await this.#timers.snapshots.changed();
            if ("error" in answer) failed = answer.error;
          } catch (error) {
            failed = error instanceof Error ? error.message : String(error);
          }
          // The run is over: the alarm it ran is done, unless the run set another (or cleared it).
          const replaced = (await this.#timers.app()) !== at;
          this.#timers.running = null;
          if (failed === null && !replaced) await this.#timers.setApp(null);
          if (failed !== null) {
            const fails = (await this.ctx.storage.get<number>("alarm fails")) ?? 0;
            const delay = Math.min(15 * 60_000, 60_000 * 2 ** Math.min(fails, 4));
            await this.ctx.storage.put("alarm fails", fails + 1);
            if (!replaced) await this.#timers.setApp(Date.now() + delay);
            console.log(JSON.stringify({ telemetry: { name: `${actor.app} alarm`, start: Date.now(), end: Date.now(), attributes: { "one.app": actor.app, ...(subject && { "one.for": subject }), "one.actor": actor.name, "one.outcome": "error" }, error: failed.slice(0, 1000) } }));
          } else {
            await this.ctx.storage.delete("alarm fails");
          }
        }
        await this.#timers.snapshots.run(this.env, () => this.#dump(() => this.#facet(actor.app, actor.code, actor.owner)));
      } finally {
        this.#inFlight--;
        this.#release(facet, pending, `${actor.app} alarm idle`, true);
      }
    });
  }

  /**
   * The data center this object runs in, once it's known. It's read once and kept: `/cdn-cgi/trace` names the data
   * center that served a request, which for an object's own request is where the object runs, and an object never moves.
   */
  async #where(): Promise<string | undefined> {
    this.#colo ??= await this.ctx.storage.get<string>("colo");
    if (this.#colo === undefined) this.ctx.waitUntil((this.#learning ??= this.#learn().finally(() => (this.#learning = undefined))));
    else this.#leave();
    return this.#colo;
  }

  /** Moves the Actor where it's far from the network's people, once the calls under way have ended. */
  #leave(): void {
    if (this.#colo === undefined || NEAR.has(this.#colo) || this.#leaving) return;
    this.#leaving = true;
    this.ctx.waitUntil(this.#moveAway(this.#colo));
  }

  /**
   * Runs `work` unless the Actor moved, after any move under way: a call never runs in an object whose data has gone,
   * or while it's being copied.
   */
  async #enter<T>(work: () => Promise<T>): Promise<T | Moved> {
    do {
      while (this.#moving) await this.#moving;
      const moved = await this.#movedTo();
      if (moved !== undefined) return { moved };
    } while (this.#moving);
    return this.#hold(work());
  }

  /** Counts `work` as the Actor's until it settles, so a move waits for it. */
  #hold<T>(work: Promise<T>): Promise<T> {
    this.#calls++;
    return work.finally(() => {
      if (--this.#calls === 0) this.#quiet?.();
    });
  }

  /** The generation the Actor moved to, if it did, with what was left of its data cleared. */
  async #movedTo(): Promise<number | undefined> {
    this.#moved ??= this.ctx.storage.kv.get<number>("moved");
    if (this.#moved !== undefined && !this.#cleared) {
      // The switch cleared the object's own storage; the app's database is the facet's, and the alarm is apart.
      this.#resetFacet("its data moved");
      this.ctx.facets.delete(FACET_NAME);
      await this.ctx.storage.deleteAlarm();
      await durable(this.env.ACTORS, this.#next(this.#moved), (actor) => actor.move({ app: "", code: "", name: "", prefix: "", subject: null, message: { op: "arrived" } }));
      // Callers learn the new generation with the access stamp, so they stop calling this object.
      const moved = this.#moved;
      await durable(this.env.PERMISSIONS, "network", (permissions) => permissions.actorMoved(this.ctx.id.name!.replace(/#\d+$/, ""), moved));
      this.#cleared = true;
    }
    return this.#moved;
  }

  /** The object of generation `generation` of this Actor. */
  #next(generation: number): string {
    return actorObject(this.ctx.id.name!.replace(/#\d+$/, ""), generation);
  }

  /** The Actor's data is here for good: the alarm a restore armed may ring, and rings now where it rang meanwhile. */
  async #arrived(): Promise<Record<string, unknown>> {
    const { kv } = this.ctx.storage;
    if (kv.get("arriving") === undefined) return { ok: true };
    const missed = kv.get("missed alarm") !== undefined;
    kv.delete("arriving");
    kv.delete("missed alarm");
    if (missed) await this.ctx.storage.setAlarm(Date.now());
    return { ok: true };
  }

  /**
   * Moves the Actor's data to its next generation, a new object near the network: the new one is cleared, this one is
   * inspected (rows and SHA-256 of each table) and snapshotted, the new one restores the snapshot and is inspected, and
   * only if every table matches does this one switch, in one transaction: it keeps `moved` and drops everything else.
   * Calls wait meanwhile, and are then sent on. Anything else leaves this one as it was.
   */
  async #moveAway(colo: string): Promise<void> {
    // New calls go on until the ones under way have ended, so a call that calls its own Actor isn't held by its own move.
    while (this.#calls > 0) await new Promise<void>((resolve) => (this.#quiet = resolve));
    this.#quiet = undefined;
    let done!: () => void;
    this.#moving = new Promise((resolve) => (done = resolve));
    const name = this.ctx.id.name!;
    let started = false;
    try {
      const kept = this.ctx.storage.kv.get<Kept>("actor");
      const events = this.ctx.storage.kv.get<{ app: string; subject: string }>("events");
      const folder = this.ctx.storage.kv.get<Folder>("folder");
      const call: Kept | undefined = kept ?? (events && { app: events.app, code: "", name: `events/${events.subject}`, prefix: folder?.prefix ?? "", subject: events.subject });
      if (!call) return;
      started = true;
      const generation = Number(/#(\d+)$/.exec(name)?.[1] ?? 0) + 1;
      const next = this.#next(generation);
      const there = (message: Move["message"]) => durable(this.env.ACTORS, next, (actor) => actor.move({ ...call, message }), { repeat: false });
      const here = (message: Move["message"]) => this.#move({ ...call, message });
      await there({ op: "clear" });
      const was = ((await here({ op: "inspect", hash: true })) as Tables).tables;
      await here({ op: "snapshot" });
      const restored = (await there({ op: "restore", arriving: true })) as unknown as Restored;
      if (restored.restored !== true) throw new Error(`the snapshot wasn't restored: ${JSON.stringify(restored)}`);
      const now = ((await there({ op: "inspect", hash: true })) as unknown as Tables).tables;
      if (!alike(was, now)) throw new Error(`${next} doesn't hold what ${name} does: ${JSON.stringify({ was, now })}`);
      this.ctx.storage.transactionSync(() => {
        const { sql, kv } = this.ctx.storage;
        sql.exec("pragma defer_foreign_keys = on");
        for (const { name } of sql.exec<{ name: string }>("select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%'").toArray()) {
          sql.exec(`drop table "${name.replaceAll('"', '""')}"`);
        }
        for (const [key] of kv.list()) kv.delete(key);
        kv.put("moved", generation);
      });
      this.#moved = generation;
      await this.#movedTo();
      console.log(JSON.stringify({ moved: name, to: next, from: colo, tables: now.map((table) => `${table.name} ${table.rows}`) }));
    } catch (error) {
      console.log(JSON.stringify({ telemetry: { name: "actor move", start: Date.now(), end: Date.now(), attributes: { "one.actor": name, "one.colo": colo, "one.outcome": "error" }, error: String(error instanceof Error ? error.message : error).slice(0, 1000) } }));
    } finally {
      // A move that failed isn't tried again by this instance; one with nothing to move yet is, on the next call.
      if (!started) this.#leaving = false;
      this.#moving = undefined;
      done();
    }
  }

  async #learn(): Promise<void> {
    try {
      const trace = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
      const colo = /^colo=(\w+)$/m.exec(trace)?.[1];
      if (colo === undefined) throw new Error(`no colo in /cdn-cgi/trace: ${trace.slice(0, 200)}`);
      await this.ctx.storage.put("colo", (this.#colo = colo));
      this.#leave();
    } catch (error) {
      console.log(JSON.stringify({ place: "unknown", object: this.ctx.id.name, error: String(error) }));
    }
  }

  /** Cancels any pending idle facet abort timer when new work arrives. */
  #cancelIdle() {
    this.#idleGeneration++;
    if (this.#idleTimer !== undefined) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    if (this.#idleResolve) {
      const done = this.#idleResolve;
      this.#idleResolve = undefined;
      done();
    }
  }

  /**
   * Aborts an idle SQLite facet so the parent DO becomes hibernation-eligible (workerd#6800).
   * User-facing calls wait `FACET_IDLE_MS` so bursts reuse the warm facet; background snapshots
   * and alarms abort immediately after draining pending `waitUntil` work.
   */
  #release(facet: Facet | undefined, pending: boolean, why: string, immediate: boolean) {
    if (this.#inFlight > 0 || this.#running === undefined) return;
    this.#cancelIdle();
    if (immediate && (!pending || !facet)) {
      this.#resetFacet(why);
      return;
    }
    const gen = this.#idleGeneration;
    this.ctx.waitUntil(
      (async () => {
        if (pending && facet) {
          await this.#hold(facet.drain()).catch(() => {});
        }
        if (gen !== this.#idleGeneration || this.#inFlight > 0 || this.#running === undefined) return;
        if (!immediate) {
          await new Promise<void>((resolve) => {
            this.#idleResolve = resolve;
            this.#idleTimer = setTimeout(() => {
              this.#idleTimer = undefined;
              this.#idleResolve = undefined;
              resolve();
            }, FACET_IDLE_MS);
          });
        }
        if (gen === this.#idleGeneration && this.#inFlight === 0 && this.#running !== undefined) {
          this.#resetFacet(why);
        }
      })(),
    );
  }

  #resetFacet(why: string) {
    this.#cancelIdle();
    this.#running = undefined;
    this.ctx.facets.abort(FACET_NAME, new Error(why));
  }

  /** Resolves the app's descriptor and system grant once per call, avoiding `Deploy` when the caller supplied metadata. */
  async #resolveApp(
    appName: string,
    hint: { owner?: string; own?: string; code: string; ui?: string; trusted?: boolean },
  ): Promise<{ descriptor: AppDescriptor; grant: ResolvedSystemGrant }> {
    let owner = hint.owner;
    let own = hint.own;
    let ui = hint.ui;
    let trusted = hint.trusted;
    if (owner === undefined || trusted === undefined) {
      const built = await cachedDeployedApp(this.env, appName);
      if (built) {
        owner ??= built.owner;
        own ??= typeof built.described?.app.own === "string" ? built.described.app.own : undefined;
        ui ??= built.ui;
        trusted ??= built.trusted;
      }
    }
    const resolvedOwner = owner ?? "network";
    const resolvedTrusted = trusted ?? false;
    const grant = await systemGrantFor(this.env, { id: appName, owner: resolvedOwner, trusted: resolvedTrusted });
    return {
      grant,
      descriptor: {
        owner: resolvedOwner,
        ...(own !== undefined && { own }),
        code: hint.code,
        ui: ui ?? "",
        trusted: resolvedTrusted,
        system: grant.system,
      },
    };
  }

  async #networkAddress(): Promise<string | null> {
    if (this.env.ADDRESS) return this.env.ADDRESS;
    if (this.#address !== undefined) return this.#address;
    this.#address = await durable(this.env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null);
    return this.#address;
  }

  /** Tells Schedules, once, that this subject has data for the app, so the app's schedules run for it. */
  async #listed(call: ActorCall): Promise<void> {
    if (call.name === "network" || this.#told) return;
    if ((await this.ctx.storage.get("scheduled")) === undefined) {
      await durable(this.env.SCHEDULES, SCHEDULES, (schedules) => schedules.list(call.app, call.name));
      await this.ctx.storage.put("scheduled", true);
    }
    this.#told = true;
  }

  async #remember(call: Kept): Promise<void> {
    const subject = call.name === "network" ? "network" : call.subject;
    const owner = call.owner ?? this.#actor?.owner;
    const now = { app: call.app, ...(owner && { owner }), code: call.code, name: call.name, prefix: call.prefix, subject };
    if (this.#actor?.code !== call.code || this.#actor.owner !== owner || this.#actor.prefix !== call.prefix || this.#actor.subject !== subject) {
      await this.ctx.storage.put("actor", (this.#actor = now));
      await this.#timers.snapshots.remember(folderOf(call));
    }
  }

  /**
   * The facet's database as a stream, read a line at a time with a call for each. A stream the facet itself returned
   * was cut now and then on Cloudflare (`ReadableStream received over RPC disconnected prematurely`), always while the
   * app was running another call; workerd alone never did.
   */
  async #dump(facet: () => Facet): Promise<ReadableStream<Uint8Array>> {
    const id = await facet().dump(await this.#timers.own());
    const encoder = new TextEncoder();
    return new ReadableStream({
      async pull(controller) {
        const line = await facet().dumpNext(id);
        if (line === null) controller.close();
        else controller.enqueue(encoder.encode(`${line}\n`));
      },
    });
  }

  #facet(app: string, code: string, owner?: string): Facet {
    const id = `${app}@${code}@${this.env.VERSION}`;
    // The loader runs this outside the request's async context, so its span is written under the request's trace here.
    const trace = currentTrace();
    const worker = this.env.LOADER.get(id, async () => {
      const start = Date.now();
      const modules = await builtModules(this.env, app, owner, code);
      step(trace, "loader miss", start, { "one.app": app });
      return dynamic(modules);
    });
    if (this.#running !== id) {
      if (this.#running !== undefined) this.#resetFacet(`${app} is now ${code}`);
      this.#running = id;
    }
    return this.ctx.facets.get(FACET_NAME, () => ({ class: worker.getDurableObjectClass("App") })) as unknown as Facet;
  }

  /**
   * Returns only the network environment keys declared in `defineApp({ environment })` AND granted
   * to an approved `system` app. Never exposes Worker secrets (`BUCKET`, `ACCESS_KEY_ID`,
   * `SECRET_ACCESS_KEY`, etc.). Cached within the DO and invalidated immediately on access-stamp changes.
   */
  async #env(facet: Facet, grant: ResolvedSystemGrant): Promise<Record<string, string>> {
    if (!grant.system || grant.env.length === 0) return {};
    const id = this.#running ?? "";
    const declared = this.#envKeys?.id === id ? this.#envKeys.keys : (this.#envKeys = { id, keys: await facet.envKeys() }).keys;
    if (declared.length === 0) return {};
    const allowed = declared.filter((key) => grant.env.includes(key) && !FORBIDDEN_ENV_KEYS.has(key));
    if (allowed.length === 0) return {};
    const stamp = currentAccessStamp();
    const cacheKey = `${id}\0${allowed.join("\0")}`;
    const now = Date.now();
    if (stamp !== undefined && this.#envCache?.key === cacheKey && this.#envCache.stamp === stamp && this.#envCache.until > now) {
      return this.#envCache.value;
    }
    const all = await durable(this.env.PRESENCE, "network", (presence) => presence.environment());
    const out: Record<string, string> = {};
    for (const key of allowed) {
      if (typeof all[key] === "string") out[key] = all[key];
    }
    if (stamp !== undefined && currentAccessStamp() === stamp) {
      this.#envCache = { key: cacheKey, stamp, value: out, until: now + ENV_CACHE_TTL };
    }
    return out;
  }
}

const folderOf = ({ app, name, prefix }: Kept): Folder => ({ app, name, prefix });
