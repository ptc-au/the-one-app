// GreptimeDB, standalone, in its container (`image/`) beside the network's active server, as the edge names it: with
// Podman on a server of the network's own, and as a Cloudflare Container beside the Cloudflare server where that's the
// active one, so it sleeps with it. The network's telemetry, which every server, client and the edge send their OTLP to,
// and agents read in SQL. This is the app's database, the network's, held by the active server: it runs GreptimeDB
// once the one before has stopped its own (`hold.ts`), and keeps it up while it's named, renewing its hold each minute
// (`alarm`); a server that isn't named any more stops it and lets the hold go. GreptimeDB's data and its metadata are in
// a bucket of its own, with keys scoped to that bucket alone (the server's environment), kept for 14 days (`ttl` of the
// database `public`); the container keeps its metadata there itself (`image/entrypoint.sh`), as its disk is new each
// time it starts. Everything reaches it as one of two users, `one`, which writes, and `reader`, read-only, which every
// query runs as, whose passwords are made from the bucket's secret key, so every server has the same.
//
// What the runtime and the devices that ask it export is held a minute (`hold`), and then written to GreptimeDB where it
// runs here, or else kept in the app's artifact, where the server running it finds it each minute (`ingest`), with what
// the edge kept, and then evaluates the alert rules.
import { Actor, RefusedError, type ActorState, type Env } from "one";
import { AwsClient } from "aws4fetch";
import { holds, LEASE, released, take, type HoldBlob } from "./hold.ts";
import { join } from "./otlp.ts";
import { evaluate, type QueryResult } from "./rules.ts";
import * as Scope from "./scope.ts";

// The folder of the app's server with its image, and the memory its container runs with: GreptimeDB's caches and buffers
// are capped to fit (`image/config.toml`).
const IMAGE = "server/image";
const MEMORY = 2 * 1024 * 1024 * 1024;
// How long a batch sends for at most, and how many exports are kept at most (the newest): a day of a network's, which
// makes about 100 a minute with its devices' (PTC's, 4 Dec), where 5000 lost an hour's.
const SENDS = 4 * 60_000;
const KEPT = 200_000;

export const SIGNALS = ["traces", "metrics", "logs"] as const;
export type Signal = (typeof SIGNALS)[number];

// How each signal is kept: spans in one table, `opentelemetry_traces`, with its attributes as columns; and each metric
// with every resource attribute (`host.name`, `one.server`, `one.device`) as a label, as its own are.
const HEADERS: Record<Signal, Record<string, string>> = {
  traces: { "x-greptime-pipeline-name": "greptime_trace_v1" },
  metrics: { "x-greptime-otlp-metric-promote-all-resource-attrs": "true" },
  logs: {},
};

export const ENVIRONMENT = {
  GREPTIMEDB_BUCKET: "to keep GreptimeDB's data in its bucket",
  GREPTIMEDB_ACCESS_KEY_ID: "to keep GreptimeDB's data in its bucket",
  GREPTIMEDB_SECRET_ACCESS_KEY: "to keep GreptimeDB's data in its bucket",
} as const;

type Bindings = Env<"ENVIRONMENT" | "CONTAINER" | "FETCH" | "NETWORK" | "BLOBS" | "APPS" | "EVENTS" | "TELEMETRY">;
type Reader = { readonly apps: readonly string[]; readonly me: string | null };

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Telemetry extends Actor<Bindings> {
  // What it holds, each field as a database that has just been opened: GreptimeDB's address here while it runs, until
  // when its hold lasts, what's held for the minute.
  #container: { fetch: (path: string, init?: RequestInit) => Promise<Response> } | null = null;
  #until = 0;
  #first = true;
  // Why the last try to start GreptimeDB here failed, said by every call while it isn't up, as its setup may be what's wrong: a key its container needs.
  #failed: string | null = null;
  #held: Record<Signal, Uint8Array[]> = { traces: [], metrics: [], logs: [] };

  constructor(ctx: ActorState, env: Bindings) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 60_000);
    });
  }

  /** Holds an OTLP export request of `signal`, `otlp` in base64, to be written within the minute: requests of one kind are one when put one after another. */
  hold(signal: Signal, otlp: string) {
    this.#held[signal].push(unb64(otlp));
  }

  /** Runs `statement` as the read-only user: all of it for one of the network's owners (`reader` null), and for anyone else only what `scope.ts` lets them. */
  async query(statement: string, reader: Reader | null) {
    if (reader === null) return this.#sql(statement);
    if (/^\s*(show\s+tables|desc(ribe)?\s+(table\s+)?[\w."]+)\s*;?\s*$/i.test(statement)) return this.#sql(statement);
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    // Try DuckDB Iceberg reader first; fall back to GreptimeDB container during expand when telemetry/tables.json isn't provisioned yet.
    try {
      const scoped = Scope.duckdbQuery(statement, reader.apps, reader.me, nonce);
      const explained = await this.env.TELEMETRY.query(`EXPLAIN (FORMAT JSON) ${scoped}`);
      const planText = explained.results[0]?.rows?.[0]?.[1];
      if (typeof planText !== "string") throw new RefusedError("One statement at a time: you read your telemetry with one SELECT");
      Scope.checkDuckdb(planText, nonce);
      return await this.env.TELEMETRY.query(scoped);
    } catch (error) {
      if (!message(error).includes("TELEMETRY_TABLES_MISSING")) throw error;
    }
    const columns = (
      await this.#greptimeSql("SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'")
    ).results[0]!.rows!.map(([table, column, type]) => ({ table: String(table), column: String(column), type: String(type) }));
    const scoped = Scope.query(statement, columns, reader.apps, reader.me, nonce);
    // Only the first statement is planned; what followed it ran read-only, and isn't answered.
    const plan = (await this.#greptimeSql(`EXPLAIN VERBOSE ${scoped}`)).results[0];
    if (!plan?.rows) throw new RefusedError("One statement at a time: you read your telemetry with one SELECT");
    Scope.check(plan.rows, nonce);
    return this.#greptimeSql(scoped);
  }

  /** Evaluates the alert rules once, as a batch of telemetry sent to GreptimeDB does. */
  evaluate() {
    return evaluate(this.ctx.storage, this.env, (statement) => this.#sql(statement), null);
  }

  // Each minute, one at a time: GreptimeDB taken up, kept up or stopped here, as the edge names this server or not, and
  // what's held written to it, or kept where it doesn't run here; then what's kept sent on, and the alert rules evaluated.
  override async alarm() {
    try {
      await this.#minute();
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  async #minute() {
    const held = this.#held;
    this.#held = { traces: [], metrics: [], logs: [] };
    const active = await this.env.NETWORK.active();
    // Where the edge hasn't said yet which is active, as just after this server starts, nothing changes till it has.
    if (active) {
      if (active.key === this.env.NETWORK.self) await this.#taken(active.epoch);
      else await this.#stopped();
    }
    this.#first = false;
    if (this.#container) await this.#written(held);
    else await this.#keep(held);
    if (this.#container) await this.#ingest();
    else if (active?.key === this.env.NETWORK.self) await this.#waiting();
  }

  // Where this server is the active one and GreptimeDB isn't up, `telemetry not arriving` is still decided, by how long
  // the oldest export kept for it has waited, as `#ingest` does where it's up: a GreptimeDB that can't start is that too,
  // and an alert said here reaches the devices that ask this server for them.
  async #waiting() {
    const [oldest] = (await this.env.BLOBS.list({ prefix: "otlp/", limit: 1 })).objects;
    await evaluate(this.ctx.storage, this.env, null, oldest ? [waited(oldest.key), this.#failed ?? "GreptimeDB isn't up"] : [0, ""]);
  }

  // Its hold taken or renewed, and GreptimeDB started or kept up, where the hold is this server's. One that can't renew it
  // stops GreptimeDB as it runs out, before another may take it.
  async #taken(epoch: number) {
    const me = this.env.NETWORK.self;
    try {
      const took = await this.#take(epoch);
      if (!took.took) {
        if (this.#container) await this.#stopped();
        else this.#until = 0;
        this.#failed = null;
        return;
      }
      const started = !this.#container;
      this.#container = await this.env.CONTAINER.start(IMAGE, { env: await this.#containerEnv(), memory: MEMORY, idle: LEASE });
      // Renewed again once it's up, where it's just started, which may take minutes: its container runs on for its idle
      // time from then, which the hold's `until` covers.
      this.#until = started ? (await this.#take(epoch)).until : took.until;
      this.#failed = null;
    } catch (error) {
      if (!holds({ by: me, until: this.#until }, me, Date.now())) await this.#stopped();
      this.#failed = message(error);
    }
  }

  // GreptimeDB stopped here, where it ran, or where it may as this server starts, and then the hold let go.
  async #stopped() {
    try {
      if (this.#container || this.#first) {
        await this.env.CONTAINER.stop(IMAGE);
        await this.#release();
      }
    } catch {
      // It's stopped by its hold running out.
    }
    this.#container = null;
    this.#until = 0;
    this.#failed = null;
  }

  // What's held written to GreptimeDB, a request per signal; what it didn't take kept, for the next.
  async #written(held: Record<Signal, Uint8Array[]>) {
    for (const signal of SIGNALS) {
      if (held[signal].length === 0) continue;
      const data = join(held[signal]);
      if ((await this.#post(signal, data)) !== "ok") await this.#keep({ ...empty(), [signal]: [data] });
    }
  }

  // What's held kept in the app's artifact, a blob per signal, named as the edge's minutes are so they're sent in order,
  // `otlp/<day>/<hour>/<time>-<server>-<bytes>.<signal>`. Lost where it can't be, as telemetry about that would come here.
  async #keep(held: Record<Signal, Uint8Array[]>) {
    for (const signal of SIGNALS) {
      if (held[signal].length === 0) continue;
      try {
        const data = join(held[signal]);
        const iso = new Date().toISOString();
        const time = BigInt(Date.now()) * 1_000_000n + BigInt(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000);
        const name = `otlp/${iso.slice(0, 10)}/${iso.slice(11, 13)}/${time}-${this.env.NETWORK.self.slice(0, 8)}-${data.length}.${signal}`;
        await this.env.BLOBS.put(name, data);
      } catch {
        // Counted by the runtime as dropped: what's logged of a failure here would come back here.
      }
    }
  }

  // Sends the exports kept in the app's artifact on to GreptimeDB, oldest first, for up to `SENDS`, and removes each once
  // it's there; then has the alert rules evaluated. Where GreptimeDB took none, only `telemetry not arriving` is, which no
  // query can be: by how long the oldest export it hasn't taken has waited. The newest `KEPT` are kept, so a GreptimeDB
  // that never comes back doesn't fill the bucket.
  async #ingest() {
    const names: string[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = await this.env.BLOBS.list({ prefix: "otlp/", cursor });
      names.push(...page.objects.map((o) => o.key));
      if (!page.truncated) break;
      cursor = page.cursor;
    }
    names.sort();
    const old = names.splice(0, Math.max(0, names.length - KEPT));
    for (let i = 0; i < old.length; i += 1000) await this.env.BLOBS.delete(old.slice(i, i + 1000));
    const until = Date.now() + SENDS;
    let sent = 0;
    let why: string | null = null;
    for (let i = 0; i < names.length && Date.now() < until; i += 50) {
      try {
        sent += await this.#sent(names.slice(i, i + 50));
      } catch (error) {
        why = message(error).slice(0, 300);
        break;
      }
    }
    const arriving: readonly [number, string] =
      sent === 0 && names.length > 0 ? [waited(names[0]!), why ?? "GreptimeDB took none of it"] : [0, ""];
    await evaluate(this.ctx.storage, this.env, sent === 0 && names.length > 0 ? null : (statement) => this.#sql(statement), arriving);
  }

  // Each of `names` sent, and removed once GreptimeDB took it: how many were taken.
  async #sent(names: readonly string[]) {
    const read = (
      await Promise.all(
        names.map(async (name) => {
          const blob = await this.env.BLOBS.get(name);
          return blob ? { name, data: new Uint8Array(await blob.arrayBuffer()) } : null;
        }),
      )
    ).filter((r) => r !== null);
    const taken: string[] = [];
    for (const { name, data } of read) {
      const signal = name.slice(name.lastIndexOf(".") + 1) as Signal;
      if (SIGNALS.includes(signal) && (await this.#post(signal, data)) === "ok") taken.push(name);
    }
    if (taken.length) await this.env.BLOBS.delete(taken);
    return taken.length;
  }

  // What its container is given: its bucket and keys, its users' passwords, made from the bucket's secret key, and this
  // server's key, which runs it only while it holds the bucket's hold.
  async #containerEnv() {
    const { bucket, keyId, secret } = this.#bucket();
    const password = async (user: string) => {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`greptimedb ${user}`)));
      return b64(mac).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    };
    return {
      GREPTIMEDB_BUCKET: bucket,
      GREPTIMEDB_ACCESS_KEY_ID: keyId,
      GREPTIMEDB_SECRET_ACCESS_KEY: secret,
      ONE_PASSWORD: await password("one"),
      READER_PASSWORD: await password("reader"),
      HOLDER: this.env.NETWORK.self,
    };
  }

  #bucket() {
    return {
      bucket: this.env.ENVIRONMENT.get("GREPTIMEDB_BUCKET"),
      keyId: this.env.ENVIRONMENT.get("GREPTIMEDB_ACCESS_KEY_ID"),
      secret: this.env.ENVIRONMENT.get("GREPTIMEDB_SECRET_ACCESS_KEY"),
    };
  }

  async #auth(user: "one" | "reader") {
    return `Basic ${btoa(`${user}:${(await this.#containerEnv())[user === "one" ? "ONE_PASSWORD" : "READER_PASSWORD"]}`)}`;
  }

  // Sends one OTLP export request to GreptimeDB: `ok`, or what GreptimeDB answered. It logs nothing, since what it logged
  // would be exported and sent here again.
  async #post(signal: Signal, data: Uint8Array) {
    try {
      const response = await this.#container!.fetch(`/v1/otlp/v1/${signal}`, {
        method: "POST",
        headers: { "content-type": "application/x-protobuf", authorization: await this.#auth("one"), ...HEADERS[signal] },
        body: new Uint8Array(data),
      });
      if (response.status === 200) return "ok";
      return `GreptimeDB answered ${response.status}: ${(await response.text()).slice(0, 500)}`;
    } catch (error) {
      return message(error);
    }
  }

  // Runs SQL over the network's Iceberg telemetry tables via embedded DuckDB (`env.TELEMETRY.query`), falling back to
  // GreptimeDB during expand on networks that don't have `telemetry/tables.json` yet.
  async #sql(statement: string): Promise<QueryResult & { took_ms: number }> {
    try {
      return await this.env.TELEMETRY.query(statement);
    } catch (error) {
      if (!message(error).includes("TELEMETRY_TABLES_MISSING")) throw error;
      return this.#greptimeSql(statement);
    }
  }

  // Runs SQL as the read-only user on the GreptimeDB container (expand fallback).
  async #greptimeSql(statement: string): Promise<QueryResult & { took_ms: number }> {
    if (!this.#container || !holds({ by: this.env.NETWORK.self, until: this.#until }, this.env.NETWORK.self, Date.now())) {
      throw new StartingError(this.#failed);
    }
    const response = await this.#container.fetch("/v1/sql", {
      method: "POST",
      headers: { authorization: await this.#auth("reader"), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ sql: statement }),
    });
    const body = (await response.json()) as {
      output?: { records?: { schema: { column_schemas: { name: string }[] }; rows: unknown[][] }; affectedrows?: number }[];
      execution_time_ms?: number;
      error?: string;
    };
    if (body.error) throw new RefusedError(body.error);
    if (!body.output) throw new Error(`GreptimeDB answered ${response.status}: ${JSON.stringify(body)}`);
    return {
      took_ms: body.execution_time_ms ?? 0,
      results: body.output.map((o) =>
        o.records ? { columns: o.records.schema.column_schemas.map((c) => c.name), rows: o.records.rows } : { affected_rows: o.affectedrows },
      ) as QueryResult["results"],
    };
  }

  // `hold.json` in GreptimeDB's bucket, taken or renewed as the network's active server in `epoch`: whether it took it, and
  // until when.
  async #take(epoch: number) {
    const me = this.env.NETWORK.self;
    let took = false;
    let until = 0;
    await this.#change((was) => {
      const [t, now] = take(was, me, epoch, Date.now());
      took = t;
      until = now.until;
      return now;
    });
    return { took, until };
  }

  // Lets this server's hold go, once its GreptimeDB has stopped.
  async #release() {
    const me = this.env.NETWORK.self;
    await this.#change((was) => (was ? released(was, me) : was));
  }

  // `hold.json` changed as `change` says, written only over what was read (S3's conditional writes, as R2 takes them), or
  // read and changed again.
  async #change(change: (was: HoldBlob | null) => HoldBlob | null) {
    const { bucket, keyId, secret } = this.#bucket();
    const aws = new AwsClient({ accessKeyId: keyId, secretAccessKey: secret, service: "s3", region: "auto" });
    const url = `${bucket}/hold.json`;
    for (;;) {
      const read = await this.env.FETCH(await aws.sign(url, { method: "GET" }));
      let was: HoldBlob | null = null;
      let condition: [string, string];
      if (read.status === 200) {
        was = (await read.json()) as HoldBlob;
        condition = ["if-match", read.headers.get("etag")!];
      } else if (read.status === 404) condition = ["if-none-match", "*"];
      else throw new Error(`GreptimeDB's bucket answered ${read.status} for its hold`);
      const now = change(was);
      if (now === was) return;
      const put = await this.env.FETCH(await aws.sign(url, { method: "PUT", body: JSON.stringify(now), headers: { [condition[0]]: condition[1] } }));
      if (put.status === 200) return;
      if (put.status !== 412) throw new Error(`GreptimeDB's bucket answered ${put.status} as its hold was written`);
    }
  }
}

class StartingError extends RefusedError {
  constructor(failed: string | null) {
    super(failed ? `GreptimeDB can't start on the network's active server: ${failed}` : "GreptimeDB is starting on the network's active server: ask again in a minute");
  }
}

const empty = (): Record<Signal, Uint8Array[]> => ({ traces: [], metrics: [], logs: [] });

// How long the export kept as `name` has waited, in whole minutes.
function waited(name: string) {
  const time = Number(name.slice(name.lastIndexOf("/") + 1).split("-")[0]);
  return Math.floor((Date.now() * 1_000_000 - time) / 60_000_000_000);
}
