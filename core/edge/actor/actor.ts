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
import { forward } from "../origin.ts";
import { getKept, putKept } from "../network.ts";
import { build, listing, modules as moduled, ownerOf } from "../deploy/code.ts";
import FACET from "./facet.dynamic.js";
import { dumpMove, takeMove } from "./move.js";
import MOVE from "./move.js" with { type: "text" };
import { Events, Failed, type Who } from "../events/events.ts";
// The `one` package, the same as the server's runtime gives an app (`one.js`).
import ONE from "../../runtime/js/one.js" with { type: "text" };

/** Who a call is by, as the server says it (`one.d.ts`'s `Caller`): a person's, a sharing link's, or housekeeping. */
type Caller = { kind: string; user?: string; link?: string } | null;

/** A call of an app's function a server passes on: of `app` at its build `code`, for `subject`, its Actor's `name`. */
export type ActorCall = { app: string; code: string; name: string; prefix: string; export: string; args: unknown; subject: string | null; caller: Caller };

/** What the app's code answered, or why it failed, as `failure` in `core/runtime/js/runtime.js` says it. */
export type Answer = { value: unknown } | { error: string };

/** A message of a move of an Actor's database from a server (`apps_move_data`), or of its snapshot (`snapshot`, `restore`). */
export type Move = Kept & { message: { op: string } & Record<string, unknown> };

/**
 * How long a changed database waits for its next snapshot, in milliseconds: an hour, so a Backups of any schedule keeps
 * one at most that old, and an Actor that's written all day makes 24 writes of its snapshot a day.
 */
const SNAPSHOT_EVERY = 60 * 60 * 1000;

/** Whose Actor it is and the build that last ran it, kept for its alarm and snapshots. */
type Kept = { app: string; code: string; name: string; prefix: string; subject: string | null };

/** Whose call a platform call is: the person or link the server knows as the call's actor, or none for housekeeping. */
export type Whose = { app: string; subject: string | null; actor: string | null };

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
  const meta = { actor: whose.actor, subject: whose.subject };
  const forwarded = await forward(env, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, app: whose.app, _meta: meta } }));
  if ("why" in forwarded) throw new Error(JSON.stringify({ name: "StatusError", code: "UNAVAILABLE", reason: "NO_SERVER", message: forwarded.why }));
  const answer = JSON.parse(forwarded.answer) as { result?: Record<string, unknown>; error?: { message: string } };
  if (answer.error) throw new Error(answer.error.message);
  return answer.result!;
}

const actorOf = (caller: Caller) => caller?.user ?? caller?.link ?? null;

/** What an app's code asks of the platform, which the network's servers answer, as `one/platform` answers a device's. */
export class Platform extends WorkerEntrypoint<Env, Whose> {
  async call(what: string, args: unknown, body?: Uint8Array): Promise<{ value: unknown; body?: Uint8Array }> {
    const result = await asked(this.env, "one/platform", { what, args, body: body?.toBase64() }, this.ctx.props);
    return { value: result.value, ...(typeof result.body === "string" && { body: Uint8Array.fromBase64(result.body) }) };
  }
}

/** The Durable Object's one alarm, the sooner of the app's own and the next snapshot's, which each is kept beside. */
class Timers {
  constructor(private storage: DurableObjectStorage) {}

  /** The app's own alarm, or null. */
  async app(): Promise<number | null> {
    return (await this.storage.get<number>("alarm")) ?? null;
  }

  async setApp(at: number | null): Promise<void> {
    if (at === null) await this.storage.delete("alarm");
    else await this.storage.put("alarm", at);
    await this.arm();
  }

  /** The database changed: a snapshot is due once it's waited, unless one is already due. */
  async changed(): Promise<void> {
    if ((await this.storage.get<number>("snapshot")) === undefined) await this.storage.put("snapshot", Date.now() + SNAPSHOT_EVERY);
    await this.arm();
  }

  /** Sets the alarm to whichever is sooner, or none where neither is wanted. */
  async arm(): Promise<void> {
    const wanted = [await this.app(), (await this.storage.get<number>("snapshot")) ?? null].filter((at): at is number => at !== null);
    if (wanted.length === 0) await this.storage.deleteAlarm();
    else await this.storage.setAlarm(Math.min(...wanted));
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
  call(call: { name: string; args: unknown; subject: string | null; caller: Caller }, platform: Fetcher, alarm: Alarm): Promise<Answer & { wrote: boolean }>;
  move(message: unknown, alarm: Alarm): Promise<Record<string, unknown>>;
  dump(alarm: Alarm): Promise<{ manifest: unknown; messages: unknown[] }>;
  runAlarm(call: { subject: string | null }, platform: Fetcher, alarm: Alarm): Promise<Answer>;
};

/** One app's Actor: its build, run in a facet, and the alarm its code asks for. */
export class AppActor extends DurableObject<Env> {
  /** The Dynamic Worker its facet runs now, by its id. */
  #running?: string;
  /** The app and subject of an `events/<subject>` Actor, kept for its alarm. */
  #kept?: { app: string; subject: string };
  /** Whose Actor it is and the build it last ran, kept for its alarm. */
  #actor?: Kept;
  #timers = new Timers(this.ctx.storage);

  /** A call of the app's function `call.export`, or, for the Actor `events/<subject>`, one of its events' operations. */
  async run(call: ActorCall): Promise<Answer> {
    if (call.name.startsWith("events/")) return this.#events(call);
    await this.#remember(call);
    const facet = this.#facet(call.app, call.code, { app: call.app, subject: call.subject, actor: actorOf(call.caller) });
    const { wrote, ...answer } = await facet.call(
      { name: call.export, args: call.args, subject: call.subject, caller: call.caller },
      this.#platform({ app: call.app, subject: call.subject, actor: actorOf(call.caller) }),
      new Alarm(this.#timers),
    );
    if (wrote) await this.#timers.changed();
    return answer;
  }

  /**
   * A message of a move of the Actor's database from the bucket (`move.js`), which its facet takes in, or the object
   * itself for the Actor `events/<subject>`; or `snapshot`, which keeps it in the bucket now; or `restore`, which puts
   * the snapshot back in its place.
   */
  async move(call: Move): Promise<Record<string, unknown>> {
    if (call.name.startsWith("events/")) {
      // Its database is the object's own: dumped and taken in as a facet's, but its alarm is the events', not the snapshot's.
      const storage = this.ctx.storage;
      if (call.message.op === "snapshot") return this.#snapshot(call, async () => dumpMove(storage, await storage.getAlarm()));
      if (call.message.op === "restore") return this.#restore(call, (message) => takeMove(storage, message));
      return takeMove(storage, call.message);
    }
    await this.#remember(call);
    const whose = { app: call.app, subject: call.subject, actor: null };
    const alarm = new Alarm(this.#timers);
    if (call.message.op === "snapshot") return this.#snapshot(this.#actor!, () => this.#facet(call.app, call.code, whose).dump(alarm));
    if (call.message.op === "restore") {
      const restored = await this.#restore(this.#actor!, (message) => this.#facet(call.app, call.code, whose).move(message, alarm));
      this.#running = undefined;
      this.ctx.facets.abort(FACET_NAME, new Error(`${call.app}'s data restored`));
      return restored;
    }
    const moved = await this.#facet(call.app, call.code, whose).move(call.message, alarm);
    // What came in is what's to be snapshotted, and its migrations are for the next start of the facet to run.
    if (call.message.op === "finish" && moved.ok === true) {
      this.#running = undefined;
      this.ctx.facets.abort(FACET_NAME, new Error(`${call.app}'s data moved in`));
      await this.#timers.changed();
    }
    return moved;
  }

  /** What an app's events for one subject are asked (`events/events.ts`), the object's own SQLite being their database. */
  async #events(call: ActorCall): Promise<Answer> {
    const { app } = call;
    const subject = call.name.slice("events/".length);
    if (this.#kept?.app !== app) await this.ctx.storage.put("events", (this.#kept = { app, subject }));
    const events = this.#eventsOf();
    const args = call.args as Record<string, any>;
    const who: Who = { actor: actorOf(call.caller), subject: call.subject, caller: call.caller };
    try {
      switch (call.export) {
        case "emit": {
          const emitted = await events.emit({ ...(args as Parameters<Events["emit"]>[0]), who });
          if (emitted.delivering) this.ctx.waitUntil(emitted.delivering.catch((error) => console.log(`${app}'s events for ${subject}: ${error}`)));
          return { value: { kept: emitted.kept } };
        }
        case "poll":
          return { value: events.poll(args.params) };
        case "subscribe":
          return { value: await events.subscribe(args.params, args.declared, who) };
        case "unsubscribe":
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
    if (kept) return this.#eventsOf().redeliver();
    const actor = await this.ctx.storage.get<Kept>("actor");
    if (!actor) return;
    const at = await this.#timers.app();
    if (at !== null && at <= Date.now()) {
      const whose = { app: actor.app, subject: actor.subject, actor: null };
      // A Durable Object's alarm is cleared as it runs; the app's code sets its next.
      await this.ctx.storage.delete("alarm");
      const answer = await this.#facet(actor.app, actor.code, whose).runAlarm({ subject: actor.subject }, this.#platform(whose), new Alarm(this.#timers));
      await this.#timers.changed();
      if ("error" in answer) {
        // Its failure is tried again, as Workers tries a Durable Object's failed alarm.
        if ((await this.#timers.app()) === null) await this.#timers.setApp(at);
        throw new Error(`${actor.app}'s alarm failed: ${answer.error}`);
      }
    }
    const snapshot = await this.ctx.storage.get<number>("snapshot");
    if (snapshot !== undefined && snapshot <= Date.now()) {
      // Cleared first, so a write while it's made is snapshotted after.
      await this.ctx.storage.delete("snapshot");
      await this.#snapshot(actor, () => this.#facet(actor.app, actor.code, { app: actor.app, subject: actor.subject, actor: null }).dump(new Alarm(this.#timers))).catch(async (error) => {
        await this.ctx.storage.put("snapshot", snapshot);
        throw error;
      });
    }
    await this.#timers.arm();
  }

  /** Keeps the Actor's database in the bucket, in place of its last snapshot. */
  async #snapshot(actor: Kept, dump: () => Promise<{ manifest: unknown; messages: unknown[] }>): Promise<Record<string, unknown>> {
    const { manifest, messages } = await dump();
    const at = Date.now();
    const kept = await new Response(new Blob([JSON.stringify({ v: 1, at, manifest, messages })]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    const key = snapshotKey(actor);
    await putKept(this.env, key, kept);
    return { key, at, size: kept.byteLength };
  }

  /** Puts the Actor's last snapshot back in the database's place, as a move in does, checked row by row. */
  async #restore(actor: Kept, take: (message: unknown) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
    const key = snapshotKey(actor);
    const kept = await getKept(this.env, key);
    if (kept === null) throw new Error(`there's no snapshot of ${actor.app}'s ${actor.name} at ${key}`);
    const { at, manifest, messages } = (await new Response(new Blob([kept]).stream().pipeThrough(new DecompressionStream("gzip"))).json()) as {
      at: number;
      manifest: unknown;
      messages: unknown[];
    };
    // Every restore is a move of its own, so a second isn't taken for the first.
    const from = `${key}@${at}:${Date.now()}`;
    await take({ op: "begin", from, manifest });
    for (const message of messages) await take({ op: "rows", from, message });
    const finished = await take({ op: "finish", from });
    if (finished.ok !== true) throw new Error(`${actor.app}'s snapshot doesn't match what was restored: ${JSON.stringify(finished)}`);
    return { key, at, restored: true, found: finished.found };
  }

  /** Whose Actor this is and the build that last ran it, which the alarm and snapshots use. */
  async #remember(call: Kept): Promise<void> {
    const now = { app: call.app, code: call.code, name: call.name, prefix: call.prefix, subject: call.subject };
    if (this.#actor?.code !== call.code || this.#actor.prefix !== call.prefix) await this.ctx.storage.put("actor", (this.#actor = now));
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
    }
    return this.ctx.facets.get(FACET_NAME, () => ({ class: worker.getDurableObjectClass("App") })) as unknown as Facet;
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

/** Where an Actor's snapshot is in the bucket: in its own folder, which its database's log and snapshots were in for a server (under `prefix`, the one they keep their data under). */
const snapshotKey = ({ app, name, prefix }: Kept) => `${prefix}${name}/own/${app}/workers/snapshot`;
