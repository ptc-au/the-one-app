// Telemetry Actor on Workers: answers read-only SQL queries via Cloudflare Basin SQL (`env.TELEMETRY.query`), scopes
// non-owner reads (`scope.ts`), and evaluates alert rules on a Durable Object alarm (`rules.ts`), running each rule
// only as often as its time window needs.
import { Actor, RefusedError, type ActorState, type Env } from "one";
import * as Rules from "./rules.ts";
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

  /** Creates or updates an alert rule and pulls the DO alarm forward so the new rule runs within a minute. */
  async setRule(rule: { name: string; sql: string; for?: number; keep_firing_for?: number; interval?: number; description: string }) {
    const saved = Rules.set(this.ctx.storage, rule);
    const soon = Date.now() + 60_000;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > soon) await this.ctx.storage.setAlarm(soon);
    return saved;
  }

  /** Evaluates due alert rules (or all rules when `force` is true), including bounded `telemetry not arriving` checks. */
  async evaluate(force = false) {
    const at = Math.floor(Date.now() / 1000);
    const state = Rules.freshness(this.ctx.storage);
    const arrivingDue = force || at - (state.lastCheckAt ?? 0) >= (state.activeArriving ? 60 : Rules.ARRIVING_INTERVAL);

    let arriving: readonly [number, string] | null = null;
    let sqlOk = true;
    if (arrivingDue) {
      try {
        // Bounded to the last 25 minutes so Basin SQL prunes to the current hour partition instead of scanning all history.
        const res = await this.#sql(
          "SELECT to_unixtime(max(timestamp)) AS latest FROM telemetry.opentelemetry_traces WHERE timestamp > now() - INTERVAL '25 minutes'",
        );
        const raw = res.results[0]?.rows?.[0]?.[0];
        const latest = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
        const valid = latest > 0 && Number.isFinite(latest) ? Math.trunc(latest) : null;
        Rules.recordFreshness(this.ctx.storage, at, valid);
        const minutes = valid !== null ? Math.max(0, Math.floor((at - valid) / 60)) : state.lastTelemetryAt ? Math.max(25, Math.floor((at - state.lastTelemetryAt) / 60)) : 25;
        this.#failedSince = null;
        arriving = [minutes, minutes >= 20 ? "No new spans in R2 Iceberg" : ""];
      } catch (error) {
        sqlOk = false;
        const nowMs = Date.now();
        this.#failedSince ??= nowMs;
        Rules.recordFreshness(this.ctx.storage, at, null);
        const minutes = Math.floor((nowMs - this.#failedSince) / 60_000);
        arriving = [minutes, message(error).slice(0, 300)];
      }
    }
    return Rules.evaluate(this.ctx.storage, this.env, sqlOk ? (statement) => this.#sql(statement) : null, arriving, { force });
  }

  /** Runs due alert rules and sleeps until the earliest rule (or freshness check) is next due (minimum 60 s). */
  override async alarm() {
    try {
      await this.evaluate(false);
    } finally {
      const nextMs = Math.max(Date.now() + 60_000, Rules.nextDueAt(this.ctx.storage) * 1000);
      await this.ctx.storage.setAlarm(nextMs);
    }
  }

  async #sql(statement: string): Promise<Rules.QueryResult & { took_ms: number }> {
    return (await this.env.TELEMETRY.query(statement)) as Rules.QueryResult & { took_ms: number };
  }
}
