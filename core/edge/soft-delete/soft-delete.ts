// Soft Delete on Workers (all-Workers step 5): Recently Deleted's items in a Durable Object's SQLite, one for the
// network (`env.SOFT_DELETE`, named `network`), with the rules and tools of `serve/soft_delete.rs` (`items.ts`,
// `tools.ts`). The network's servers ask it (`/network/service`, `service.ts`); what it can't do here, the apps and
// hooks, it asks of a server back (`one/platform`), and who owns what of Permissions (`env.PERMISSIONS`). Its data is
// the network's `soft-delete` database from the bucket (`network/own/soft-delete/`), which `apps_move_data soft-delete`
// copies in (`actor/move.js`).
import { DurableObject } from "cloudflare:workers";
import { dumpMove } from "../actor/move.js";
import { moved, Snapshots } from "../snapshots.ts";
import * as bucket from "../bucket.ts";
import { readBlob, writeBlob } from "../network.ts";
import { durable } from "../durable.ts";
import { platformCall } from "../platform.ts";
import { Refused, type Principal, type Row } from "../permissions/graph.ts";
import type { Answer, ServiceCall } from "../permissions/permissions.ts";
import { SCHEMA } from "./items.ts";
import { changing, expireAll, renamed, tool, type Host } from "./tools.ts";

const failure = (error: unknown) => (error instanceof Refused ? JSON.stringify({ name: "RefusedError", message: error.message }) : error instanceof Error ? error.message : String(error));

export class SoftDelete extends DurableObject<Env> {
  #snapshots = new Snapshots(this.ctx.storage);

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

  #host(): Host {
    const { storage } = this.ctx;
    const sql = { exec: (query: string, ...params: unknown[]): Row[] => storage.sql.exec(query, ...(params as SqlStorageValue[])).toArray() };
    return {
      transaction: (work) => storage.transactionSync(() => work(sql)),
      bucket: {
        list: (prefix) => bucket.list(this.env, prefix),
        moved: (from, to) => bucket.moved(this.env, from, to),
        remove: async (key) => {
          await bucket.remove(this.env, key);
          if (key.startsWith("network/deployed/")) await durable(this.env.DEPLOY, "network", (d) => d.changed()).catch(() => {});
        },
        read: async (key) => (await readBlob(this.env, key))?.text ?? null,
        writeIfAbsent: async (key, text) => {
          await writeBlob(this.env, key, text, null);
          if (key.startsWith("network/deployed/")) await durable(this.env.DEPLOY, "network", (d) => d.changed()).catch(() => {});
        },
      },
      reach: async (who, relation, artifact) => {
        return (await durable(this.env.PERMISSIONS, "network", (permissions) => permissions.reach(who, relation, artifact))).refused;
      },
      platform: async (what, args, who) => (await platformCall(this.env, what, args, { app: "soft-delete", subject: who.subject, actor: who.actor, caller: who.caller })).value,
    };
  }

  /** A call of the service, which a server passes on (`prefix`, where it keeps data), then snapshotted an hour after at the latest (`snapshots.ts`). */
  async run(call: ServiceCall & { prefix?: string }): Promise<Answer> {
    await this.#snapshots.remember({ prefix: call.prefix ?? "", name: "network", app: "soft-delete" });
    try {
      return await this.#run(call);
    } finally {
      await this.#snapshots.changed();
    }
  }

  /** A service call of a server: one of the 6 `soft-delete_*` tools, or `changing`, `renamed`, `expire`. */
  async #run({ tool: name, args, subject, caller }: ServiceCall): Promise<Answer> {
    const host = this.#host();
    const who: Principal = { actor: caller?.kind === "person" ? (caller.user ?? null) : caller?.kind === "link" ? (caller.link ?? null) : null, subject, caller };
    try {
      switch (name) {
        case "changing": return { value: changing(host) };
        case "renamed": return { value: renamed(host, String(args.old), String(args.to)) ?? null };
        case "expire_all": return { value: await expireAll(host) };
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

  /** Its snapshot where it's due. */
  async alarm(): Promise<void> {
    await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
  }
}
