// Encryption's bookkeeping on Workers (all-Workers step 5): one Durable Object for each owner, `users/<name>`,
// `groups/<name>` or `network`, whose SQLite is that owner's `encryption` database, and the tools over it (`tools.ts`).
// The network's servers still decide who may call what and pass each call on (`/network/service`); a database of an owner
// listed in `network/workers` under `encryption` is read here.
// Its rows come from the bucket by `apps_move_data`, as an app's Actor's do (`actor/move.js`).
import { DurableObject } from "cloudflare:workers";
import { appsCall, owns } from "../platform.ts";
import { readBlob, writeBlob } from "../network.ts";
import { dumpMove } from "../actor/move.js";
import { moved, Snapshots } from "../snapshots.ts";
import { Failure, SCHEMA, tool, type Call, type Chosen, type Deps } from "./tools.ts";

/** The answer to a call: its value, or why it failed, as the server's Rust says a refusal. */
export type Answer = { value: unknown } | { error: string };

/** A call of one of Encryption's tools a server passes on, for `subject`. */
export type ServiceCall = Call;

export class Encryption extends DurableObject<Env> {
  #snapshots = new Snapshots(this.ctx.storage);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.#migrate());
  }

  /** Runs the migrations it hasn't, in order, as the server's runtime does by `pragma user_version`, which a Durable Object's SQL doesn't take: how many ran is in `migrations_ran` (`actor/facet.dynamic.js`). */
  #migrate() {
    const { sql } = this.ctx.storage;
    sql.exec("create table if not exists migrations_ran (ran integer not null)");
    const ran = (sql.exec("select ran from migrations_ran").toArray()[0]?.ran as number | undefined) ?? 0;
    const hasKey = sql.exec("select 1 from sqlite_schema where type = 'table' and name = 'key'").toArray().length > 0;
    if (ran >= SCHEMA.length && hasKey) return;
    // Empty databases moved in from servers can carry a non-zero `migrations_ran` without base tables; start from 0 if `key` is missing.
    const start = hasKey ? ran : 0;
    this.ctx.storage.transactionSync(() => {
      for (const migration of SCHEMA.slice(start)) sql.exec(migration);
      sql.exec("delete from migrations_ran");
      sql.exec("insert into migrations_ran values (?)", SCHEMA.length);
    });
  }

  /** What the tools ask of the world, for a call by `actor` for `subject`. */
  #deps(subject: string | null, actor: string | null, caller: ServiceCall["caller"]): Deps {
    const { env } = this;
    const whose = { app: "encryption", subject, actor, caller };
    return {
      transaction: (work) => this.ctx.storage.transactionSync(() => work({ exec: this.#snapshots.sql() })),
      edge: async () => {
        const found = (await env.WHO?.machine?.()) as { edge?: string; x_wing?: string } | undefined;
        return found?.edge && found.x_wing ? { key: found.edge, x_wing: found.x_wing } : null;
      },
      chosen: async (artifact) => {
        const read = await readBlob(env, `${artifact}/keys/chosen`).catch(() => null);
        return read ? { chosen: JSON.parse(read.text) as Chosen, tag: read.tag } : null;
      },
      keep: (artifact, tag, choice) => writeBlob(env, `${artifact}/keys/chosen`, JSON.stringify(choice), tag),
      owns: (of) => owns(env, whose, of),
      said: (name, attributes) => console.log(JSON.stringify({ telemetry: { name, attributes } })),
      // Sent as Sign-In, whose Devices screen the tap opens to Unlock (`apps/sign-in/client/let-in.tsx`).
      asked: async (device, name, holders) => {
        const send = { title: `${name} wants to open your Vault`, text: "It asked for your key. Tap to unlock it from here.", section: `devices#unlock=${device}`, devices: holders };
        await appsCall(env, "notifications", "send", send, { ...whose, app: "sign-in" }, "sign-in").catch((error) => {
          console.log(JSON.stringify({ telemetry: { name: "one.encryption.ask_notify_failed", attributes: { error: String(error?.message ?? error) } } }));
        });
      },
      backupEdgeSecret: async (xWing, signer, check) => {
        if (!env.WHO?.wrapEdgeSecret) throw new Error("Sign-In Worker does not support wrapEdgeSecret yet.");
        await env.WHO.wrapEdgeSecret(xWing, signer, check);
      },
    };
  }

  /** A call of the service, which a server passes on (`prefix`, where it keeps data), then snapshotted 15 minutes after at the latest (`snapshots.ts`). */
  async run(call: ServiceCall & { prefix?: string }): Promise<Answer> {
    await this.#snapshots.remember({ prefix: call.prefix ?? "", name: call.subject ?? "network", app: "encryption" });
    try {
      return await this.#run(call);
    } finally {
      await this.#snapshots.wrote();
    }
  }

  /** One of Encryption's tools, for its owner. Not tried again where it fails: a handover that ran once isn't run twice. */
  async #run(call: ServiceCall): Promise<Answer> {
    const actor = call.caller?.user ?? call.caller?.link ?? null;
    try {
      return { value: await tool(this.#deps(call.subject, actor, call.caller), call) };
    } catch (error) {
      if (error instanceof Failure) return { error: error.message };
      return { error: JSON.stringify({ name: "Error", message: (error as Error).message }) };
    }
  }

  /** A message of a move of this owner's database from the bucket (`apps_move_data`), which is taken in as an Actor's is (`actor/move.js`). */
  async move(message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    const answer = await moved(this.env, this.ctx.storage, this.#snapshots, "encryption", message);
    if (message.op === "restore" || message.op === "finish") this.#migrate();
    return answer;
  }

  /** Its snapshot where it's due. */
  async alarm(): Promise<void> {
    await this.#snapshots.run(this.env, async () => dumpMove(this.ctx.storage, await this.#snapshots.own()));
  }
}

