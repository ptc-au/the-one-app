// Permissions on Workers (all-Workers step 5): the network's relation tuples in a Durable Object's SQLite, one for the
// network (`env.PERMISSIONS`, named `network`), with the rules and tools of `serve/permissions.rs` (`graph.ts`,
// `tools.ts`). The network's servers still decide who may call what and ask it for each check (`/network/service`,
// `service.ts`); what it can't do here, the apps and hooks, it asks of a server back (`one/platform`), as an app's Actor
// on Workers does (`actor/actor.ts`). Its data is the network's `permissions` database from the bucket
// (`network/own/permissions/`), which `apps_move_data permissions` copies in byte for byte (`actor/move.js`).
import { DurableObject } from "cloudflare:workers";
import { broadcastAccessChanged } from "../network.ts";
import { dumpMove } from "../actor/move.js";
import { moved, Snapshots } from "../snapshots.ts";
import { appsCall, firstOwner, hooksRun, permissionsTransferHooked, setNetworkOwner } from "../platform.ts";
import * as bucket from "../bucket.ts";
import { Refused, SCHEMA, groupsOf, may, usersWith, type Principal, type Row } from "./graph.ts";
import { ensureOwner, reach, renamed, setDeleted, tool, type Host } from "./tools.ts";

/** A call of the service, as a server passes it (`POST /network/service`). */
export type ServiceCall = { service: string; tool: string; args: Record<string, unknown>; subject: string | null; caller: Principal["caller"] };

/** What it answers: the value, or why not, as a server wraps an app's failure. */
export type Answer = { value: unknown } | { error: string };

const READ_ONLY = new Set(["reach", "groups_of", "shared", "check", "users", "members", "groups", "transfers"]);

/** Why a tool failed, as a server says it: a refusal as `RefusedError`, what a server said as it said it. */
const failure = (error: unknown) => (error instanceof Refused ? JSON.stringify({ name: "RefusedError", message: error.message }) : error instanceof Error ? error.message : String(error));

export class Permissions extends DurableObject<Env> {
  #snapshots = new Snapshots(this.ctx.storage);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

  /** Runs the migrations it hasn't, in order, as the server's runtime does by `pragma user_version`, which a Durable
   * Object's SQL doesn't take: how many ran is in `migrations_ran` (`actor/facet.dynamic.js`, which `data move` writes too). */
  #migrate() {
    const { sql } = this.ctx.storage;
    sql.exec("create table if not exists migrations_ran (ran integer not null)");
    const ran = (sql.exec("select ran from migrations_ran").toArray()[0]?.ran as number | undefined) ?? 0;
    if (ran >= SCHEMA.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const migration of SCHEMA.slice(ran)) sql.exec(migration);
      sql.exec("delete from migrations_ran");
      sql.exec("insert into migrations_ran values (?)", SCHEMA.length);
    });
  }

  #host(): Host {
    const { storage } = this.ctx;
    const sql = { exec: this.#snapshots.sql() as (query: string, ...params: unknown[]) => Row[] };
    return {
      transaction: (work) => storage.transactionSync(() => work(sql)),
      bucket: { list: (prefix) => bucket.list(this.env, prefix), moved: (from, to) => bucket.moved(this.env, from, to) },
      firstOwner: () => firstOwner(this.env),
      appsCall: (app, tool, args, who) =>
        appsCall(this.env, app, tool, args, { app: "permissions", subject: who.subject, actor: who.actor, caller: who.caller }, "permissions"),
      transferHooked: (app, owner) => permissionsTransferHooked(this.env, app, owner),
      hooksCollect: (hook, about, subject, who) =>
        hooksRun(this.env, "collect", hook, about, { app: "permissions", subject, actor: who.actor, caller: who.caller }),
      setNetworkOwner: (change, owner, signed, who) =>
        setNetworkOwner(this.env, { app: "permissions", subject: who.subject, actor: who.actor, caller: who.caller }, change, owner, signed),
    };
  }

  /**
   * The network's access stamp (`access.ts`), which `bump` changes whenever who reaches what may have changed, and the
   * generation of each Actor that moved (`callActor`), which every request reads here with the stamp, near the edge.
   */
  stamp(): { stamp: string; actors: Record<string, number> } {
    const { kv } = this.ctx.storage;
    return { stamp: kv.get<string>("access stamp") ?? "", actors: kv.get<Record<string, number>>("actor generations") ?? {} };
  }

  /** Records that the Actor `actor` (`<app>/<name>`) lives in generation `generation` now. Generations only grow. */
  actorMoved(actor: string, generation: number): void {
    const { kv } = this.ctx.storage;
    const actors = kv.get<Record<string, number>>("actor generations") ?? {};
    if ((actors[actor] ?? 0) < generation) kv.put("actor generations", { ...actors, [actor]: generation });
  }

  bump(): string {
    const next = crypto.randomUUID();
    this.ctx.storage.kv.put("access stamp", next);
    return next;
  }

  /** Whether `who` is `relation` of `artifact`, as the tuples say, or why not in a server's words (`Server::reaches`). */
  async reach(who: string, relation: string, artifact: string): Promise<{ refused: string | null }> {
    return { refused: await reach(this.#host(), who, relation, artifact) };
  }

  /** Whether `who` is `relation` of `artifact`: the tuples alone, with nothing of where it's moved (`may`). */
  may(who: string, relation: string, artifact: string): boolean {
    return this.#host().transaction((sql) => may(sql, who, relation, artifact));
  }

  /** The groups `who` is in, among them those they're in by another's. */
  groupsOf(who: string): string[] {
    return this.#host().transaction((sql) => groupsOf(sql, who));
  }

  /** The users who are `relation` of `artifact`, as `permissions_users` lists them (and `"everyone"` where it's theirs). */
  usersWith(artifact: string, relation: string): string[] {
    return this.#host().transaction((sql) => usersWith(sql, artifact, relation));
  }

  /** A call of the service, which a server passes on (`prefix`, where it keeps data), then snapshotted 15 minutes after at the latest (`snapshots.ts`). */
  async run(call: ServiceCall & { prefix?: string }): Promise<Answer> {
    await this.#snapshots.remember({ prefix: call.prefix ?? "", name: "network", app: "permissions" });
    try {
      return await this.#run(call);
    } finally {
      await this.#snapshots.wrote();
    }
  }

  /** Runs a Permissions tool or internal op, bumping the global access stamp after any mutating call. */
  async #run({ tool: name, args, subject, caller }: ServiceCall): Promise<Answer> {
    const host = this.#host();
    const who: Principal = { actor: caller?.kind === "person" ? (caller.user ?? null) : caller?.kind === "link" ? (caller.link ?? null) : null, subject, caller };
    try {
      let value: unknown;
      switch (name) {
        case "reach":
          value = await this.reach(String(args.who), String(args.relation), String(args.artifact));
          break;
        case "groups_of":
          value = this.groupsOf(String(args.who));
          break;
        case "ensure_owner":
          value = (await ensureOwner(host, String(args.who))) ?? null;
          break;
        case "renamed":
          value = renamed(host, String(args.old), String(args.to)) ?? null;
          break;
        case "set_deleted":
          value = setDeleted(host, args.artifacts as string[], args.at as number | null) ?? null;
          break;
        default:
          value = await tool(host, name, args, who);
          break;
      }
      if (!READ_ONLY.has(name)) await broadcastAccessChanged(this.env);
      return { value };
    } catch (error) {
      return { error: failure(error) };
    }
  }

  /** Handles snapshot/restore messages, bumping the access stamp if permissions data was restored. */
  async move(message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await moved(this.env, this.ctx.storage, this.#snapshots, "permissions", message);
    if (message.op !== "snapshot" && typeof result.failed !== "string") await broadcastAccessChanged(this.env);
    return result;
  }

  /** Its snapshot where it's due. */
  async alarm(): Promise<void> {
    await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
  }
}
