// Soft Delete on Workers: Recently Deleted's items in a Durable Object's SQLite, one for the network
// (`env.SOFT_DELETE`, named `network`), with the rules and tools of `tools.ts`. A deleted artifact stays where it is:
// Permissions refuses it (`set_deleted`) until it's restored or purged, and the object's alarm purges what's past
// 30 days. The network's servers ask it (`/network/service`, `service.ts`); what it can't do here, the apps and hooks,
// it asks of a server back (`one/platform`). Its data is the network's `soft-delete` database from the bucket
// (`network/own/soft-delete/`), which `apps_move_data soft-delete` copies in (`actor/move.js`).
import { DurableObject } from "cloudflare:workers";
import { dumpMove } from "../actor/move.js";
import { moved, Snapshots, type Folder } from "../snapshots.ts";
import * as bucket from "../bucket.ts";
import { readBlob, writeBlob } from "../network.ts";
import { durable } from "../durable.ts";
import { appsDeployed, clearDeployCache, hooksRun, owns, ownsNamespace } from "../platform.ts";
import { Refused, type Principal, type Row } from "../permissions/graph.ts";
import type { Answer, ServiceCall } from "../permissions/permissions.ts";
import { SCHEMA } from "./items.ts";
import { expireAll, nextDue, renamed, tool, type Host } from "./tools.ts";

const failure = (error: unknown) => (error instanceof Refused ? JSON.stringify({ name: "RefusedError", message: error.message }) : error instanceof Error ? error.message : String(error));

export class SoftDelete extends DurableObject<Env> {
  // The object's one alarm is whichever is sooner of the next purge and the next snapshot.
  #snapshots = new Snapshots(this.ctx.storage, async () => nextDue({ exec: (query, ...params) => this.ctx.storage.sql.exec(query, ...(params as SqlStorageValue[])).toArray() }));

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

  /** Runs the migrations it hasn't (`Permissions.#migrate`). */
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

  /** What the tools reach, for a call that keeps its data under `prefix`. */
  #host(prefix: string): Host {
    const { storage } = this.ctx;
    const sql = { exec: this.#snapshots.sql() as (query: string, ...params: unknown[]) => Row[] };
    const deployChanged = (keys: string[]) => {
      if (!keys.some((key) => key.startsWith("network/deployed/"))) return undefined;
      clearDeployCache();
      return durable(this.env.DEPLOY, "network", (d) => d.changed()).catch(() => {});
    };
    return {
      transaction: (work) => storage.transactionSync(() => work(sql)),
      bucket: {
        list: (prefix) => bucket.list(this.env, prefix),
        moved: (from, to) => bucket.moved(this.env, from, to),
        remove: async (keys) => {
          await bucket.removed(this.env, keys);
          await deployChanged(keys);
        },
        read: async (key) => (await readBlob(this.env, key))?.text ?? null,
        writeIfAbsent: async (key, text) => {
          await writeBlob(this.env, key, text, null);
          await deployChanged([key]);
        },
      },
      may: (who, relation, artifact) => durable(this.env.PERMISSIONS, "network", (permissions) => permissions.may(who, relation, artifact)),
      setDeleted: async (artifacts, at) => {
        const answer = await durable(this.env.PERMISSIONS, "network", (permissions) =>
          permissions.run({ service: "permissions", tool: "set_deleted", args: { artifacts, at }, subject: "network", caller: null, prefix }),
        );
        if ("error" in answer) throw new Error(answer.error);
      },
      owns: (subject, who) => owns(this.env, { app: "soft-delete", subject: who.subject, actor: who.actor, caller: who.caller }, subject),
      hooksCollect: (hook, about, subject, who) =>
        hooksRun(this.env, "collect", hook, about, { app: "soft-delete", subject, actor: who.actor, caller: who.caller }),
      ownsNamespace: (name) => ownsNamespace(name),
      appsDeployed: () => appsDeployed(this.env),
    };
  }

  /** A call of the service, which a server passes on (`prefix`, where it keeps data), then snapshotted 15 minutes after at the latest (`snapshots.ts`). */
  async run(call: ServiceCall & { prefix?: string }): Promise<Answer> {
    await this.#snapshots.remember({ prefix: call.prefix ?? "", name: "network", app: "soft-delete" });
    try {
      return await this.#run(call);
    } finally {
      await this.#snapshots.wrote();
    }
  }

  /** A service call of a server: one of the 6 `soft-delete_*` tools, or `renamed`. */
  async #run({ tool: name, args, subject, caller, prefix }: ServiceCall & { prefix?: string }): Promise<Answer> {
    const host = this.#host(prefix ?? "");
    const who: Principal = { actor: caller?.kind === "person" ? (caller.user ?? null) : caller?.kind === "link" ? (caller.link ?? null) : null, subject, caller };
    try {
      switch (name) {
        case "renamed": return { value: renamed(host, String(args.old), String(args.to)) ?? null };
        default: return { value: await tool(host, name, args, who) };
      }
    } catch (error) {
      return { error: failure(error) };
    }
  }

  /** A message of a move of the database from the bucket (`apps_move_data soft-delete`). */
  move(message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    return moved(this.env, this.ctx.storage, this.#snapshots, "soft-delete", message);
  }

  /** Purges what's past 30 days, and takes the snapshot where it's due. */
  async alarm(): Promise<void> {
    const folder = await this.ctx.storage.get<Folder>("folder");
    try {
      if (folder !== undefined) await expireAll(this.#host(folder.prefix));
      await this.#snapshots.wrote();
    } finally {
      await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
      await this.#snapshots.arm();
    }
  }
}
