// GreptimeDB: the network's telemetry, what its servers, clients and edge did, kept in GreptimeDB (`telemetry.ts`), with
// its data in a bucket of its own, and read in SQL (`sql`): all of it by the network's owners, and by anyone else as
// `scope.ts` lets them. GreptimeDB runs beside the network's active server, as the edge names it, so on a network whose
// own server is up, nothing of it runs on Cloudflare.
//
// Each server's OpenTelemetry SDK exports what it gathered once a minute (the hook `exported`), and each client what it
// gathered of itself (the hook `measured`), stamped with the device and person its request proved it is; the edge keeps
// its spans a minute at a time (`apps/greptimedb/edge/worker.ts`) in the app's own artifact. The server running GreptimeDB
// writes what it was given to it each minute; any other keeps it in the artifact too, as OTLP, for the one running it to
// send on from there, oldest first, each minute, and then evaluate the alert rules. While no server runs, it all waits
// there, and nothing is woken for it.
import { defineApp, mutation, onHook, query, type Database, type Env, type JsonObject } from "one";
import { stamp } from "./otlp.ts";
import * as Rules from "./rules.ts";
import { ENVIRONMENT, SIGNALS, Telemetry, type Signal } from "./telemetry.ts";

const alert = {
  type: "object",
  properties: {
    network: { type: ["string", "null"], description: "The network's address" },
    rule: { type: "string" },
    labels: { type: "object", additionalProperties: { type: "string" }, description: "The alert's row of its rule's query, but its value" },
    value: { type: ["number", "null"] },
    detail: { type: ["string", "null"], description: "What its row's `detail` column says of it" },
    since: { type: "string", description: "When its row first showed, ISO 8601" },
    resolved: { type: ["string", "null"], description: "When it was over, ISO 8601" },
    kind: { type: ["string", "null"], description: "The kind of problem, as the judge names it: a trouble it never misses, or what the rule found" },
    reason: { type: ["string", "null"], description: "Why the judge sent it, in a line, with the probability the model gave" },
    summary: { type: "string" },
  },
} as const;

export const app = defineApp({
  name: "greptimedb",
  title: "GreptimeDB",
  subtitle: "The network's telemetry, in SQL",
  about: "Keeps what your network's servers, apps and devices did, how long it took and how it ended, for 14 days, for agents to ask in SQL. It keeps names and timings, never what anyone wrote.",
  category: "Developer tools",
  icon: "client/icon.svg",
  // Its data is the network's: every call's spans and every app's errors, for whoever looks after it.
  own: "network",
  database: Telemetry,
  environment: ENVIRONMENT,
  migrations: [
    "create table alert_rules (name text primary key, sql text not null, for_seconds integer not null, keep_firing_for integer not null, description text not null, updated_at integer not null, last_error text)",
    "create table alert_instances (rule text not null, key text not null, alert text not null, primary key (rule, key))",
    "create table alert_candidates (id integer primary key autoincrement, at integer not null, rule text not null, labels text not null, value real, sent integer, kind text, reason text, model text, answers text)",
    "create table alert_settings (id integer primary key, model text)",
    "alter table alert_candidates add column judged integer",
  ],
  // Alerts, as Prometheus's alerting rules fire and resolve them, each once per incident.
  events: [
    {
      name: "alert_firing",
      description: "An alert rule's alert has held for its rule's `for`, and its judge found it worth sending: once per incident.",
      filter: { type: "object", properties: { rule: { type: "string" } } },
      payload: alert,
      place: "rule",
    },
    {
      name: "alert_resolved",
      description: "An alert that fired is over: its rule's query hasn't given its row for the rule's `keep_firing_for`.",
      filter: { type: "object", properties: { rule: { type: "string" } } },
      payload: alert,
      place: "rule",
    },
  ],
});

// The app's database with its own `Actor` class's methods.
const actor = (env: Env<"DB">) => env.DB as Database<Telemetry>;

// What this server's runtime exported, which is told on a server acting for the network.
export const exported = onHook({
  hook: "exported",
  handler(about: JsonObject, env: Env<"DB">) {
    const { signal, otlp } = about as { signal: Signal; otlp: string };
    if (SIGNALS.includes(signal)) actor(env).hold(signal, otlp);
  },
});

const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

// What a client exported of itself, as from the device and person its request proved it is, whatever it says of itself;
// or what a client before OTLP reported, as `record` takes it.
export const measured = onHook({
  hook: "measured",
  async handler(raw: JsonObject, env: Env<"DB" | "TELEMETRY">) {
    const about = raw as { device: string; who?: string | null; otlp?: { signal: Signal; otlp: string }[]; records?: { attributes?: unknown }[] };
    // Whose it is, by the owner `who` names (`users/alice` of `users/alice/...`, a group, the network), else a link's.
    const owner = /^(?:(?:users|groups)\/[^/]+|network)(?=\/|$)/.exec(about.who ?? "")?.[0] ?? "link";
    const proved = { "one.device": about.device, "one.for": owner };
    for (const { signal, otlp } of about.otlp ?? []) {
      if (SIGNALS.includes(signal)) actor(env).hold(signal, b64(stamp(unb64(otlp), proved)));
    }
    if (about.records) {
      const plain = about.records.filter((r) => typeof (r.attributes ?? {}) === "object");
      await env.TELEMETRY.record(plain as never, proved);
    }
  },
});

export const sql = query({
  description:
    "Runs SQL on the network's telemetry in GreptimeDB: the tables opentelemetry_traces (a span a row), opentelemetry_logs, and a table per metric. The network's owners read all of it; anyone else how the apps they see are doing, and who did something only where it was them. The skill says what's in them",
  args: {
    type: "object",
    required: ["sql"],
    properties: { sql: { type: "string", description: "One or more statements, `;` between them" } },
  },
  returns: {
    type: "object",
    required: ["took_ms", "results"],
    properties: {
      took_ms: { type: "integer" },
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            columns: { type: "array", items: { type: "string" } },
            rows: { type: "array", items: { type: "array", items: { type: ["string", "number", "boolean", "null", "object", "array"] } } },
            affected_rows: { type: "integer" },
          },
        },
      },
    },
  },
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    let reader = null;
    if (!(await ctx.owns("network"))) {
      const apps = (await env.APPS.list()).flatMap((a) => [a.name, a.app]);
      reader = { apps: [...new Set(apps)], me: ctx.caller.kind === "person" ? ctx.caller.user : null };
    }
    return (await actor(env).query(args.sql, reader)) as never;
  },
});

export const record = mutation({
  description:
    "Records what an app's tool call measured, under that call: each a number (value), something that took a while and ended now (took, in milliseconds, with an error if it failed), or else a log line, an error if it has one. Names, sizes and outcomes only: never what anyone wrote, was given or answered, and never a secret",
  args: {
    type: "object",
    required: ["records"],
    properties: {
      records: {
        type: "array",
        items: {
          type: "object",
          required: ["name"],
          properties: {
            name: { type: "string", description: "What it is, in OpenTelemetry's dotted lowercase" },
            attributes: { type: "object", additionalProperties: { type: ["string", "number", "boolean"] } },
            value: { type: "number" },
            took: { type: "number", minimum: 0 },
            error: { type: "string" },
          },
        },
      },
    },
  },
  returns: { type: "object", required: ["recorded"], properties: { recorded: { type: "integer", description: "How many" } } },
  async handler(args, env: Env<"TELEMETRY">) {
    await env.TELEMETRY.record(args.records.map(({ name, attributes, value, took, error }) => ({ name, attributes: attributes as never, value, took, error })));
    return { recorded: args.records.length };
  },
});

export const alertRules = query({
  name: "alert_rules",
  description:
    "The network's alert rules, each with its alerts as they are now (pending, judging, firing, or quiet where the judge didn't send it) and why its query last failed. A rule is a query of GreptimeDB whose rows are what's wrong now, each an alert by its columns but `value` and `detail`, as Prometheus's alerting rules are",
  args: { type: "object" },
  returns: { type: "object", required: ["rules"], properties: { rules: { type: "array", items: { type: "object" } } } },
  handler: (_args, env: Env<"DB">) => ({ rules: Rules.list(env.DB) as never }),
});

export const setAlertRule = mutation({
  name: "set_alert_rule",
  description:
    "Adds an alert rule, or changes the one of that name. Its sql is one SELECT on the telemetry, run each minute, whose rows are what's wrong now (the threshold is in the query, as a Prometheus rule's expr has it): each row is an alert by its columns but `value` and `detail`, so keep those to names (a server, an app, a kind of error), never a time or a count; `detail` is text the judge and the event carry, as what the last error said. A row that has shown for `for` seconds is a candidate, which a model judges worth sending or not, once; it's over once its row has been gone `keep_firing_for` seconds. The description says what it means and what's normal, which the judge reads",
  args: {
    type: "object",
    required: ["name", "sql", "description"],
    properties: {
      name: { type: "string", description: "What it finds, in a few words: server crash loop" },
      sql: { type: "string" },
      for: { type: "integer", minimum: 0, description: "Seconds a row shows before it's a candidate" },
      keep_firing_for: { type: "integer", minimum: 0, description: "Seconds a row is gone before its alert is over" },
      description: { type: "string", description: "What it means, what's normal, what to look at" },
    },
  },
  returns: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
  handler: (args, env: Env<"DB">) => Rules.set(env.DB, args),
});

export const removeAlertRule = mutation({
  name: "remove_alert_rule",
  description: "Removes an alert rule and its alerts, none of which resolves",
  args: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
  returns: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
  handler: (args, env: Env<"DB">) => Rules.remove(env.DB, args.name),
});

export const alertCandidates = query({
  name: "alert_candidates",
  description:
    "What the alert rules found and the judge decided, newest first, kept 30 days: each candidate's rule, labels, value, when it began (`at`) and when it was judged (`judged`), whether it was sent, the kind of problem, the judge's reason and the probability the model gave each question. For tuning the rules and the judge",
  args: {
    type: "object",
    properties: {
      hours: { type: "number", description: "How far back, 24 if left out" },
      limit: { type: "integer", description: "At most this many, 200 if left out" },
    },
  },
  returns: { type: "object", required: ["candidates"], properties: { candidates: { type: "array", items: { type: "object" } } } },
  handler(args, env: Env<"DB">) {
    const since = Math.floor(Date.now() / 1000) - Math.round((args.hours ?? 24) * 3600);
    return { candidates: Rules.candidates(env.DB, since, args.limit ?? 200) as never };
  },
});

export const alertJudge = query({
  name: "alert_judge",
  description: "Which model judges alert candidates: the network's own, nil where it's the default, and the default model",
  args: { type: "object" },
  returns: { type: "object" },
  handler: (_args, env: Env<"DB">): JsonObject => Rules.judge(env.DB),
});

export const setAlertJudge = mutation({
  name: "set_alert_judge",
  description: "Sets the judge of alert candidates: its model (a decision model, <provider>/<model> through AI Gateway). An empty one goes back to the default",
  args: { type: "object", required: ["model"], properties: { model: { type: "string" } } },
  returns: { type: "object" },
  handler: (args, env: Env<"DB">): JsonObject => Rules.setJudge(env.DB, args.model),
});

export const evaluate = mutation({
  description: "Evaluates the alert rules once, as a batch of telemetry sent to GreptimeDB does",
  args: { type: "object" },
  returns: { type: "object", properties: { rules: { type: "integer" }, judged: { type: "integer" } } },
  handler: (_args, env: Env<"DB">) => actor(env).evaluate(),
});
