// An app's Actors on Workers (all-Workers step 4): each Actor, an app's database for one subject (`<app>/<name>`), is a
// Durable Object of its own, `AppActor`, which runs the app's server code as a Dynamic Worker (the Worker Loader,
// `env.LOADER`) in a facet (`ctx.facets`), whose own SQLite is the Actor's data (`facet.dynamic.js`). The network's
// servers still decide who may call what, and pass each call of an app they run here (`/network/actor`); what the
// app's code asks of the platform (`env.EVENTS`, `env.BLOBS`, ...) goes back to them, as their person's or as
// housekeeping (`Platform`, `one/platform`), until those services are ported here.
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { forward } from "../origin.ts";
import FACET from "./facet.dynamic.js";
import MOVE from "./move.dynamic.js";
import ONE from "./one.dynamic.js";

/** Who a call is by, as the server says it (`one.d.ts`'s `Caller`): a person's, a sharing link's, or housekeeping. */
type Caller = { kind: string; user?: string; link?: string } | null;

/** A call of an app's function a server passes on: of `app` at its build `code`, for `subject`, its Actor's `name`. */
export type ActorCall = { app: string; code: string; name: string; export: string; args: unknown; subject: string | null; caller: Caller };

/** What the app's code answered, or why it failed, as `failure` in `core/runtime/js/runtime.js` says it. */
export type Answer = { value: unknown } | { error: string };

/** Whose call a platform call is: the person or link the server knows as the call's actor, or none for housekeeping. */
type Whose = { app: string; subject: string | null; actor: string | null };

/** Where a Dynamic Worker's compatibility is: the edge's own date (`wrangler.jsonc`). */
const COMPATIBILITY = "2026-11-01";

/** The facet each Actor's code runs in, whose SQLite is its data: one name, so a new build keeps it. */
const FACET_NAME = "app";

/** The answer to a JSON-RPC request passed to one of the network's servers, or its error as an `Error`. */
async function asked(env: Env, method: string, params: Record<string, unknown>, whose: Whose) {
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

/** An Actor's alarm, which its facet's code sets as it asks, as a Durable Object's own `ctx.storage` alarm. */
class Alarm extends RpcTarget {
  constructor(private storage: DurableObjectStorage) {
    super();
  }
  get() {
    return this.storage.getAlarm();
  }
  set(at: number) {
    return this.storage.setAlarm(at);
  }
  delete() {
    return this.storage.deleteAlarm();
  }
}

/** The facet's RPC, as `facet.dynamic.js` gives it. */
type Facet = {
  call(call: Omit<ActorCall, "app" | "code" | "name" | "export"> & { name: string }, platform: Fetcher, alarm: Alarm): Promise<Answer>;
  move(message: unknown, alarm: Alarm): Promise<Record<string, unknown>>;
  runAlarm(call: { subject: string | null }, platform: Fetcher, alarm: Alarm): Promise<Answer>;
};

/** One app's Actor: its build, run in a facet, and the alarm its code asks for. */
export class AppActor extends DurableObject<Env> {
  /** The Dynamic Worker its facet runs now, by its id. */
  #running?: string;
  /** Whose Actor it is and the build it last ran, kept for its alarm. */
  #actor?: { app: string; code: string; subject: string | null };

  /** A call of the app's function `call.export`. */
  async run(call: ActorCall): Promise<Answer> {
    if (this.#actor?.code !== call.code) await this.ctx.storage.put("actor", (this.#actor = { app: call.app, code: call.code, subject: call.subject }));
    const facet = this.#facet(call.app, call.code, { app: call.app, subject: call.subject, actor: actorOf(call.caller) });
    return facet.call(
      { name: call.export, args: call.args, subject: call.subject, caller: call.caller },
      this.#platform({ app: call.app, subject: call.subject, actor: actorOf(call.caller) }),
      new Alarm(this.ctx.storage),
    );
  }

  /** A message of a move of the Actor's database from the bucket (`move.dynamic.js`), which its facet takes in. */
  async move(call: { app: string; code: string; subject: string | null; message: unknown }): Promise<Record<string, unknown>> {
    if (this.#actor?.code !== call.code) await this.ctx.storage.put("actor", (this.#actor = { app: call.app, code: call.code, subject: call.subject }));
    const whose = { app: call.app, subject: call.subject, actor: null };
    return this.#facet(call.app, call.code, whose).move(call.message, new Alarm(this.ctx.storage));
  }

  /** The app's database Actor's alarm, as housekeeping. */
  async alarm(): Promise<void> {
    const actor = await this.ctx.storage.get<{ app: string; code: string; subject: string | null }>("actor");
    if (!actor) return;
    const whose = { app: actor.app, subject: actor.subject, actor: null };
    const answer = await this.#facet(actor.app, actor.code, whose).runAlarm({ subject: actor.subject }, this.#platform(whose), new Alarm(this.ctx.storage));
    // Its failure is tried again, as Workers tries a Durable Object's failed alarm.
    if ("error" in answer) throw new Error(`${actor.app}'s alarm failed: ${answer.error}`);
  }

  #platform(whose: Whose): Fetcher {
    return (this.ctx.exports as unknown as { Platform(options: { props: Whose }): Fetcher }).Platform({ props: whose });
  }

  /** The app's code at `code` in its facet, loaded from the server's build of it where this Worker hasn't it. */
  #facet(app: string, code: string, whose: Whose): Facet {
    // The edge's own modules are in its id, so a new edge loads them anew.
    const id = `${app}@${code}@${this.env.VERSION}`;
    const worker = this.env.LOADER.get(id, async () => ({
      compatibilityDate: COMPATIBILITY,
      mainModule: "facet.js",
      modules: { "facet.js": FACET, one: { js: ONE }, move: { js: MOVE }, ...(await this.#built(whose)) },
      // It reaches the internet only through `env.FETCH`, the server's, which adds a Vault item's secret.
      globalOutbound: null,
    }));
    // A facet runs the class it was first given until it's aborted: a new build starts it again, on the same SQLite.
    if (this.#running !== id) {
      this.ctx.facets.abort(FACET_NAME, new Error(`${app} is now ${code}`));
      this.#running = id;
    }
    return this.ctx.facets.get(FACET_NAME, () => ({ class: worker.getDurableObjectClass("App") })) as unknown as Facet;
  }

  /** The app's server code as the server built it (`one/built`): its bundle's modules, beside `one`, which a module
   * imports by a name resolved from its own folder (`server/`'s files are at the root, as `index.js`). */
  async #built(whose: Whose): Promise<Record<string, string | { wasm: ArrayBuffer }>> {
    const { files } = (await asked(this.env, "one/built", {}, whose)) as { files: Record<string, string> };
    const modules: Record<string, string | { wasm: ArrayBuffer }> = {};
    for (const [path, base64] of Object.entries(files)) {
      const bytes = Uint8Array.fromBase64(base64);
      if (path.endsWith(".wasm")) modules[path.replace(/^server\//, "")] = { wasm: bytes.buffer as ArrayBuffer };
      else if (path === "server/index.ts") modules["index.js"] = new TextDecoder().decode(bytes);
    }
    return modules;
  }
}
