// Telemetry Actor on Workers: answers read-only SQL queries via Cloudflare Basin SQL (`env.TELEMETRY.query`), scopes
// non-owner reads (`scope.ts`), and evaluates all alert rules every minute on a Durable Object alarm (`rules.ts`).
import { Actor, RefusedError, type ActorState, type Env } from "one";
import { evaluate, type QueryResult } from "./rules.ts";
import * as Scope from "./scope.ts";

export const ENVIRONMENT = {} as const;

type Bindings = Env<"NETWORK" | "APPS" | "EVENTS" | "TELEMETRY">;
type Reader = { readonly apps: readonly string[]; readonly me: string | null };

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class Telemetry extends Actor<Bindings> {
  /** When Basin SQL freshness checks started failing, in ms, so a single transient blip doesn't fire `telemetry not arriving`. */
  #failedSince: number | null = null;

  constructor(ctx: ActorState, env: Bindings) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 60_000);
    });
  }

  /** Runs `statement` via Basin SQL: all of it for network owners (`reader` null), and scoped views for everyone else. */
  async query(statement: string, reader: Reader | null) {
    if (reader === null) return this.#sql(statement);
    if (/^\s*(show\s+tables|desc(ribe)?\s+(table\s+)?[\w."]+)\s*;?\s*$/i.test(statement)) return this.#sql(statement);
    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    const scoped = Scope.query(statement, reader.apps, reader.me, nonce);
    const plan = (await this.#sql(`EXPLAIN ${scoped}`)).results[0];
    if (!plan?.rows) throw new RefusedError("One statement at a time: you read your telemetry with one SELECT");
    Scope.check(plan.rows, nonce);
    return this.#sql(scoped);
  }

  /** Evaluates all alert rules once, including `telemetry not arriving` based on the latest Iceberg span timestamp. */
  async evaluate() {
    let arriving: readonly [number, string];
    let sqlOk = true;
    try {
      const res = await this.#sql("SELECT to_unixtime(max(timestamp)) AS latest FROM telemetry.opentelemetry_traces");
      const raw = res.results[0]?.rows?.[0]?.[0];
      const latest = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
      const minutes = latest > 0 && Number.isFinite(latest) ? Math.max(0, Math.floor((Date.now() / 1000 - latest) / 60)) : 0;
      this.#failedSince = null;
      arriving = [minutes, minutes >= 20 ? "No new spans in R2 Iceberg" : ""];
    } catch (error) {
      sqlOk = false;
      const now = Date.now();
      this.#failedSince ??= now;
      const minutes = Math.floor((now - this.#failedSince) / 60_000);
      arriving = [minutes, message(error).slice(0, 300)];
    }
    return evaluate(this.ctx.storage, this.env, sqlOk ? (statement) => this.#sql(statement) : null, arriving);
  }

  /** Evaluates all alert rules every minute on Workers, with no server needed. */
  override async alarm() {
    try {
      await this.evaluate();
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
    }
  }

  async #sql(statement: string): Promise<QueryResult & { took_ms: number }> {
    return (await this.env.TELEMETRY.query(statement)) as QueryResult & { took_ms: number };
  }
}
