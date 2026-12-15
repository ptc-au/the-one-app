// Vault on Workers (all-Workers step 5): one Durable Object for each owner, `users/<name>`, `groups/<name>` or `network`,
// whose SQLite is that owner's Vault: its items' names, descriptions, sites, fields' names and who may use them, in plain
// text, which Cloudflare can read (Andre, 7 Dec); each secret field's value only as the edge sealed it (`secrets.ts`,
// which this asks in-process). The network's servers still decide who may call what and pass each call on
// (`/network/service`); what it can't do here, the apps, it asks of a server back (`one/platform`). Its rows come from the
// bucket by `apps_move_data vault`, which a server opens with the key it holds, as an app's Actor's do (`actor/move.js`).
import { DurableObject } from "cloudflare:workers";
import { withAccessScope } from "../access.ts";
import { devicesList } from "../actor/devices.ts";
import { appsCall, vaultApps, vaultContents, vaultDeviceOp, vaultRecipients } from "../platform.ts";
import { dumpMove } from "../actor/move.js";
import { moved, Snapshots } from "../snapshots.ts";
import { durable } from "../durable.ts";
import { cachedOwners } from "../network.ts";
import * as bucket from "../bucket.ts";
import { ask, Refused } from "./secrets.ts";
import { Failure, SCHEMA, refused, statusError, type Item, type Sql } from "./items.ts";
import { oneRenewal } from "./sign_in.ts";
import { expire, nextAlarm, tool, whoOf, type Call, type Context, type Host, type Who } from "./tools.ts";

/** The answer to a call: its value, or why it failed, as the server's Rust says a refusal. */
export type Answer = { value: unknown } | { error: string };

/** A call a server passes on: one of Vault's tools for `subject`, where it keeps data (`prefix`), and the emulators of a network being built (`outside`). */
export type ServiceCall = Call & { prefix?: string; outside?: unknown };

export class Vault extends DurableObject<Env> {
  #snapshots = new Snapshots(this.ctx.storage, async () => nextAlarm(this.#sql()));
  #resealing = new Set<string>();
  /** The sign-in renewal running for an item, by item id, which every call that needs it waits on. */
  #renewals = new Map<string, Promise<Item>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

  #sql(): Sql {
    return { exec: this.#snapshots.sql() };
  }

  /** Runs the migrations it hasn't, in order (`Encryption.#migrate`): how many ran is in `migrations_ran`. */
  #migrate() {
    const { sql } = this.ctx.storage;
    sql.exec("create table if not exists migrations_ran (ran integer not null)");
    const ran = (sql.exec("select ran from migrations_ran").toArray()[0]?.ran as number | undefined) ?? 0;
    const hasItems = sql.exec("select 1 from sqlite_schema where type = 'table' and name = 'items'").toArray().length > 0;
    if (ran >= SCHEMA.length && hasItems) return;
    // Empty databases moved in from servers can carry a non-zero `migrations_ran` without base tables; start from 0 if `items` is missing.
    const start = hasItems ? ran : 0;
    this.ctx.storage.transactionSync(() => {
      for (const migration of SCHEMA.slice(start)) sql.exec(migration);
      sql.exec("delete from migrations_ran");
      sql.exec("insert into migrations_ran values (?)", SCHEMA.length);
    });
  }

  /** What the tools ask of the world, for a call for `subject`. */
  #host(subject: string, call: { prefix?: string; outside?: unknown; caller?: Call["caller"] }): Host {
    const { env } = this;
    const contexts = new Map<string, Promise<Context>>();
    return {
      transaction: (work) => this.ctx.storage.transactionSync(() => work(this.#sql())),
      secrets: async (what, asked_, signed) => {
        const actor = call.caller?.kind === "person" ? (call.caller.user ?? null) : null;
        try {
          return await ask(env, what, { ...asked_, signed, actor, outside: call.outside }, "vault");
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          throw error.unproven ? statusError("permission_denied", "VAULT_AWAY", error.unproven) : refused(error.message);
        }
      },
      sealedTo: (device, xWing, about, value) => env.WHO!.sealedTo!(device, xWing, about, value),
      appsCall: (app, toolName, args, as) =>
        appsCall(env, app, toolName, args, { ...as, caller: as.caller ?? call.caller }, as.app),
      owners: () => cachedOwners(env),
      devicesList: (as) => devicesList(env, { ...as, caller: call.caller }),
      vaultRecipients: (as) => vaultRecipients(env, { ...as, caller: call.caller }),
      vaultDeviceOp: (op, args, as) => vaultDeviceOp(env, { ...as, caller: call.caller }, op, args),
      vaultContents: async (args, as) => {
        const id = `${args.item}/${args.name}`;
        if (this.#resealing.has(id)) throw refused("These contents are already being migrated. Try again in a moment.");
        this.#resealing.add(id);
        try {
          return await vaultContents(env, { ...as, caller: call.caller }, args);
        } finally {
          this.#resealing.delete(id);
        }
      },
      renewal: (id, work) => oneRenewal(this.#renewals, id, work),
      context: (who: Who) => {
        const key = `${who.actor}`;
        if (!contexts.has(key)) contexts.set(key, vaultApps(env, { app: "vault", subject, actor: who.actor, caller: who.caller }) as Promise<Context>);
        return contexts.get(key)!;
      },
      exists: async (key) => (await bucket.head(env, key)) !== null,
      put: (key, text) => bucket.put(env, key, new TextEncoder().encode(text)),
      remove: (key) => bucket.remove(env, key),
      encryption: async (name, args, who) => {
        const answer = (await durable(env.ENCRYPTION, subject, (o) => o.run({ tool: name, args, subject, caller: who.caller, prefix: call.prefix }), { repeat: false })) as Answer;
        if ("error" in answer) throw new Failure(answer.error);
        return answer.value;
      },
      vaultOf: async (other, c) => {
        const answer = (await durable(env.VAULT, other, (o) => o.run({ ...c, ...call }), { repeat: false })) as Answer;
        if ("error" in answer) throw new Failure(answer.error);
        return answer.value;
      },
      reach: async (who, relation, artifact) => (await durable(env.PERMISSIONS, "network", (p) => p.reach(who, relation, artifact))).refused,
      edgePublicKey: async () => (await env.WHO?.machine?.())?.edge ?? null,
      changed: () => {},
      address: env.ADDRESS ?? null,
    };
  }

  /** A call of one of Vault's tools, which a server passes on, then snapshotted 15 minutes after at the latest (`snapshots.ts`). */
  async run(call: ServiceCall): Promise<Answer> {
    const subject = call.subject ?? "network";
    await this.#snapshots.remember({ prefix: call.prefix ?? "", name: subject, app: "vault" });
    try {
      return await withAccessScope(async () => {
        const host = this.#host(subject, call);
        return { value: (await tool(host, call)) ?? null };
      });
    } catch (error) {
      if (error instanceof Failure) return { error: error.message };
      return { error: JSON.stringify({ name: "Error", message: (error as Error).message }) };
    } finally {
      // Only a write can change when its next alarm is due.
      if (await this.#snapshots.wrote()) await this.#snapshots.arm();
    }
  }

  /** A message of a move of this owner's Vault from the bucket (`apps_move_data vault`), taken in as an Actor's is (`actor/move.js`). */
  async move(message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    const answer = await moved(this.env, this.ctx.storage, this.#snapshots, "vault", message);
    if (message.op === "restore" || message.op === "finish") this.#migrate();
    await this.#snapshots.arm();
    return answer;
  }

  /** Requests and handles that are due expire, and its snapshot is taken where it's due. */
  async alarm(): Promise<void> {
    const folder = await this.ctx.storage.get<{ prefix: string; name: string }>("folder");
    const next = nextAlarm(this.#sql());
    if (folder && next !== null && next <= Date.now()) {
      const who: Who = { subject: folder.name, actor: null, caller: { kind: "housekeeping" } };
      await expire(this.#host(folder.name, { prefix: folder.prefix }), folder.name, who);
      await this.#snapshots.wrote();
    }
    await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, nextAlarm(this.#sql())));
    await this.#snapshots.arm();
  }
}
