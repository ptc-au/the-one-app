// The network's alert rules, kept in the app's database, and their evaluation each minute: each rule's query is run on
// GreptimeDB, what it gave is decided on (`alerts.ts`), each candidate is judged (`judge.ts`), and an alert that fires or
// resolves is said as an event, `greptimedb.alert_firing` or `greptimedb.alert_resolved`, which an agent subscribes to.
// Every candidate is kept with its verdict for 30 days (`alert_candidates`), so whoever tunes the rules and the judge
// reads what was sent and what wasn't, and why.
import { RefusedError, type ActorStorage, type Env, type JsonObject } from "one";
import { evaluate as decide, judged as decided, type Alert, type Row } from "./alerts.ts";
import { ask, MODEL, type Caller, type Firing } from "./judge.ts";

export interface RuleRow {
  name: string;
  sql: string | null;
  for: number;
  keep_firing_for: number;
  description: string;
  updated_at?: number;
  last_error?: string | null;
}

export interface QueryResult {
  readonly results: readonly { readonly columns?: readonly string[]; readonly rows?: readonly (readonly unknown[])[] }[];
}

type Sql = (statement: string) => Promise<QueryResult>;
type Events = Env<"EVENTS" | "NETWORK" | "APPS">;

/** How long candidates are kept, in seconds. */
const KEPT = 30 * 86_400;

// The rule no query can be: GreptimeDB not taking the network's telemetry, which no rule on GreptimeDB can see, decided
// from the batches the network's servers send it, judged and said as every other is.
const ARRIVING: RuleRow = {
  name: "telemetry not arriving",
  sql: null,
  for: 0,
  keep_firing_for: 1200,
  description:
    "GreptimeDB, the network's telemetry, hasn't taken a batch for 20 minutes or more (value: minutes since the oldest telemetry it hasn't taken; detail: why the last batch failed). While it doesn't, no other rule runs, so nothing else can fire. A release moves it, and it's back within 2-4 minutes.",
};

/** How long telemetry waits to be taken before it's an alert, in minutes. */
const BEHIND = 20;

// When the network took a build lately, in seconds, from its telemetry: each server's first spans at a build it hadn't
// reported in the 4 hours before (the edge's deploy puts the Cloudflare server at it too), and each 10 minutes' first
// update of a device. A candidate that began just after one is judged knowing it (`alerts.ts`), which is how a release's
// burst is told from a fault.
const RELEASES_DUCKDB = `
WITH took AS (
  SELECT min(timestamp) AS first
  FROM opentelemetry_traces
  WHERE service_name = 'one-server' AND service_version IS NOT NULL AND timestamp > now() - INTERVAL '4 hours'
  GROUP BY host_name, service_version)
SELECT epoch(first) AS at FROM took WHERE first > now() - INTERVAL '30 minutes'
UNION ALL
SELECT epoch(min(timestamp)) FROM opentelemetry_logs
WHERE body = 'one.client.updated' AND timestamp > now() - INTERVAL '30 minutes'
GROUP BY time_bucket(INTERVAL '10 minutes', timestamp)`;

const RELEASES = `
WITH took AS (
  SELECT min(timestamp) AS first
  FROM opentelemetry_traces
  WHERE service_name = 'one-server' AND "resource_attributes.service.version" IS NOT NULL AND timestamp > now() - INTERVAL '4 hours'
  GROUP BY "resource_attributes.host.name", "resource_attributes.service.version")
SELECT to_unixtime(first) AS at FROM took WHERE first > now() - INTERVAL '30 minutes'
UNION ALL
SELECT to_unixtime(min(timestamp)) FROM opentelemetry_logs
WHERE body = 'one.client.updated' AND timestamp > now() - INTERVAL '30 minutes'
GROUP BY date_bin(INTERVAL '10 minutes', timestamp)`;

const number = (value: unknown): number | null => {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const n = Number.parseFloat(value);
    return Number.isNaN(n) ? null : n;
  }
  return null;
};

const now = () => Math.floor(Date.now() / 1000);
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

type Row_ = Record<string, string | number | null | ArrayBuffer>;
const all = (db: ActorStorage, statement: string, ...bindings: (string | number | null)[]) =>
  db.sql.exec<Row_>(statement, ...bindings).toArray();

const shown = (r: Row_): RuleRow => ({
  name: r.name as string,
  sql: r.sql as string,
  for: r.for_seconds as number,
  keep_firing_for: r.keep_firing_for as number,
  description: r.description as string,
  updated_at: r.updated_at as number,
  last_error: r.last_error as string | null,
});

const alertsOf = (db: ActorStorage, rule: string) =>
  Object.fromEntries(
    all(db, "select key, alert from alert_instances where rule = ?", rule).map((r) => [r.key as string, JSON.parse(r.alert as string) as Alert]),
  );

// Writes the alerts that changed, and removes those that are gone.
function write(db: ActorStorage, rule: string, was: Record<string, Alert>, alerts: Record<string, Alert>) {
  for (const key of Object.keys(was)) if (!(key in alerts)) all(db, "delete from alert_instances where rule = ? and key = ?", rule, key);
  for (const [key, alert] of Object.entries(alerts)) {
    if (JSON.stringify(was[key]) !== JSON.stringify(alert)) {
      all(db, "insert or replace into alert_instances (rule, key, alert) values (?, ?, ?)", rule, key, JSON.stringify(alert));
    }
  }
}

/** Every rule, with its alerts as they are now. */
export function list(db: ActorStorage) {
  const instances = Object.groupBy(
    all(db, "select rule, alert from alert_instances"),
    (r) => r.rule as string,
  );
  return [ARRIVING, ...all(db, "select * from alert_rules order by name").map(shown)].map((rule) => ({
    ...rule,
    alerts: (instances[rule.name] ?? []).map((r) => JSON.parse(r.alert as string) as Alert),
  }));
}

/** Adds the rule `name`, or changes it: the alerts it has stay, and are decided on by the rule as it is now. */
export function set(db: ActorStorage, rule: { name: string; sql: string; for?: number; keep_firing_for?: number; description: string }) {
  if (rule.name === ARRIVING.name) {
    throw new RefusedError(`"${rule.name}" is GreptimeDB's own rule, which no query can be: give yours another name`);
  }
  all(
    db,
    "insert or replace into alert_rules (name, sql, for_seconds, keep_firing_for, description, updated_at, last_error) values (?, ?, ?, ?, ?, ?, null)",
    rule.name,
    rule.sql,
    rule.for ?? 0,
    rule.keep_firing_for ?? 0,
    rule.description,
    now(),
  );
  return { name: rule.name };
}

/** Removes the rule `name` and its alerts, none of which resolves. */
export function remove(db: ActorStorage, name: string) {
  db.transactionSync(() => {
    all(db, "delete from alert_rules where name = ?", name);
    all(db, "delete from alert_instances where rule = ?", name);
  });
  return { name };
}

/** The candidates judged since `since` (seconds since 1970), newest first, each with its verdict: at most `limit`. */
export function candidates(db: ActorStorage, since: number, limit: number) {
  return all(db, "select * from alert_candidates where at >= ? order by at desc limit ?", since, limit).map((r) => ({
    at: r.at,
    judged: r.judged,
    rule: r.rule,
    labels: JSON.parse(r.labels as string),
    value: r.value,
    sent: r.sent === 1,
    kind: r.kind,
    reason: r.reason,
    answers: r.answers ? JSON.parse(r.answers as string) : null,
    model: r.model,
  }));
}

const modelOf = (db: ActorStorage) => (all(db, "select model from alert_settings where id = 1")[0]?.model as string | null | undefined) ?? null;

/** Which model the judge is: the network's own, or null for the default, beside the default. */
export const judge = (db: ActorStorage) => ({ model: modelOf(db), default_model: MODEL });

/** Sets which model the judge is, and an empty one back to the default. */
export function setJudge(db: ActorStorage, model: string) {
  all(db, "insert or replace into alert_settings (id, model) values (1, ?)", model !== "" ? model : null);
  return judge(db);
}

// A query's rows, each `{labels, value, detail}`: every column but `value` and `detail` a label, as text.
async function rows(sql: Sql, statement: string): Promise<{ ok: Row[] } | { error: string }> {
  try {
    const first = (await sql(statement)).results[0]!;
    const columns = first.columns ?? [];
    return {
      ok: (first.rows ?? []).map((row) => {
        const named = Object.fromEntries(columns.map((c, i) => [c, row[i]]));
        return {
          labels: Object.fromEntries(columns.flatMap((c, i) => (c === "value" || c === "detail" ? [] : [[c, String(row[i])]]))),
          value: number(named.value),
          detail: (named.detail as string | null | undefined) ?? null,
        };
      }),
    };
  } catch (error) {
    return { error: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
  }
}

// `telemetry not arriving`'s rows, from how the last batch went.
const arrivingRows = ([minutes, why]: readonly [number, string]): Row[] =>
  minutes >= BEHIND ? [{ labels: { app: "greptimedb" }, value: minutes, detail: why }] : [];

// When the network took a build in the last 30 minutes: none where the query fails, as nothing is known of releases
// then, and what's found is judged as it was before them.
async function releases(sql: Sql): Promise<number[]> {
  try {
    const res = await sql(RELEASES_DUCKDB).catch(() => sql(RELEASES));
    return (res.results[0]?.rows ?? []).flatMap(([at]) => {
      const n = number(at);
      return n === null ? [] : [Math.trunc(n)];
    });
  } catch {
    return [];
  }
}

// The event said of an alert: the rule, the alert's labels and value, when it began, and a summary in a line.
function payload(env: Events, rule: RuleRow, alert: Alert): JsonObject {
  const labels = Object.entries(alert.labels).map(([k, v]) => `${k} ${v}`).join(", ");
  return {
    network: env.NETWORK.address,
    rule: rule.name,
    labels: alert.labels,
    value: alert.value ?? null,
    detail: alert.detail ?? null,
    since: iso(alert.since),
    resolved: alert.resolved ? iso(alert.resolved) : null,
    kind: alert.kind ?? null,
    reason: alert.reason ?? null,
    summary: `${`${rule.name}: ${labels}${alert.value != null ? ` (${alert.value})` : ""}`.trim()}. ${rule.description}`,
  };
}

/**
 * Evaluates every rule once, with `sql`, which runs a query on GreptimeDB, or none of those where it's `null`: each
 * rule's alerts move on, and each candidate is judged. A rule whose query fails keeps its alerts as they were, and says
 * why in `alert_rules`. `arriving` is how the last batch sent to GreptimeDB went, which `telemetry not arriving` is of:
 * how long the oldest telemetry it hasn't taken has waited and why the batch failed, or `null` where a batch hasn't
 * just been sent, which leaves its alerts as they were.
 *
 * An event is emitted once the transaction that decided it commits, so one lost between the two is an alert unsaid:
 * the alert is kept in `alert_instances` as firing, and not said again.
 */
export async function evaluate(
  db: ActorStorage,
  env: Env<"EVENTS" | "NETWORK" | "APPS">,
  sql: Sql | null,
  arriving: readonly [number, string] | null,
) {
  // Where the edge can't be told, it's told at the next evaluation.
  await env.EVENTS.subscribed("alert_firing").catch((error) => console.warn(`The edge wasn't told who's subscribed to alerts: ${error?.message ?? error}`));
  const at = now();
  const rules = sql ? all(db, "select * from alert_rules").map(shown) : [];
  const built: [RuleRow, () => Promise<{ ok: Row[] } | { error: string }>][] = [
    ...rules.map((rule): [RuleRow, () => Promise<{ ok: Row[] } | { error: string }>] => [rule, () => rows(sql!, rule.sql!)]),
    ...(arriving ? [[ARRIVING, async () => ({ ok: arrivingRows(arriving) })] as [RuleRow, () => Promise<{ ok: Row[] }>]] : []),
  ];
  const lately = sql ? await releases(sql) : [];
  const judging: { rule: RuleRow; key: string; alert: Alert }[] = [];

  for (const [rule, query] of built) {
    const answer = await query();
    if ("error" in answer) {
      all(db, "update alert_rules set last_error = ? where name = ?", answer.error, rule.name);
      continue;
    }
    const resolved: Alert[] = [];
    db.transactionSync(() => {
      all(db, "update alert_rules set last_error = null where name = ? and last_error is not null", rule.name);
      const was = alertsOf(db, rule.name);
      const next = decide(was, answer.ok, rule, at, () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(9)))), lately);
      write(db, rule.name, was, next.alerts);
      for (const action of next.actions) {
        if (action.do === "judge") judging.push({ rule, key: action.key, alert: action.alert });
        else resolved.push(action.alert);
      }
    });
    for (const alert of resolved) await env.EVENTS.emit("alert_resolved", payload(env, rule, alert));
  }

  for (const { rule, key, alert } of judging) await judgeOne(db, env, sql, rule, key, alert, lately);
  return { rules: rules.length, judged: judging.length };
}

// The clients and hosts whose calls logged the error a candidate is about, most calls first: the error logs that start
// like the longest text in its labels and detail (a rule's kinds have numbers taken out as `#`), joined by trace to the
// `mcp` span of the call, which names the client (`mcp.client.name`) and the host it ran on. None where no log reads
// like it or the query fails: the judge is then told nothing of callers.
async function callers(sql: Sql, alert: Alert): Promise<Caller[]> {
  const text = [alert.detail, ...Object.values(alert.labels)].filter((t): t is string => !!t).sort((a, b) => b.length - a.length)[0] ?? "";
  if (text.length < 20) return [];
  const pattern = text.replaceAll("'", "''").replaceAll(/\\|…/g, "").replaceAll("#", "%");
  const seconds = now() - alert.since + 300;
  try {
    const rows = (
      await sql(`SELECT json_extract_string(t.span_attributes, '$."mcp.client.name"') AS client, t.host_name AS host, count(DISTINCT l.trace_id) AS calls
FROM opentelemetry_logs l JOIN opentelemetry_traces t ON t.trace_id = l.trace_id
WHERE l.severity_number >= 17 AND l.body LIKE '${pattern}%' AND l.timestamp > now() - INTERVAL '${seconds} seconds'
  AND t.timestamp > now() - INTERVAL '${seconds} seconds' AND json_extract_string(t.span_attributes, '$."mcp.client.name"') IS NOT NULL
GROUP BY client, host ORDER BY calls DESC LIMIT 5`).catch(() =>
        sql(`SELECT t."span_attributes.mcp.client.name" AS client, t."resource_attributes.host.name" AS host, count(DISTINCT l.trace_id) AS calls
FROM opentelemetry_logs l JOIN opentelemetry_traces t ON t.trace_id = l.trace_id
WHERE l.severity_number >= 17 AND l.body LIKE '${pattern}%' AND l.timestamp > now() - INTERVAL '${seconds} seconds'
  AND t.timestamp > now() - INTERVAL '${seconds} seconds' AND t."span_attributes.mcp.client.name" IS NOT NULL
GROUP BY client, host ORDER BY calls DESC LIMIT 5`),
      )
    ).results[0]?.rows ?? [];
    return rows.map(([client, host, calls]) => ({ client: String(client), host: String(host), calls: Math.trunc(number(calls) ?? 0) }));
  } catch {
    return [];
  }
}

/** How long before a candidate began, in seconds, the builds and restarts the judge is told of start. */
const BEFORE = 1800;

// What the network's own servers did about a build from `BEFORE` seconds before a candidate began until now, as lines
// the judge reads: each build the edge published (when its servers began restarting, when all were up to date, or why
// one went back, from the edge's `network update` spans) and each server start with the build it took (`server start`:
// its span ends when the server is ready). Times are minutes from when the candidate began, so a model needn't weigh
// dates. Empty where none happened, and `null` where the query fails: the judge is then told nothing of it.
async function took(sql: Sql, alert: Alert): Promise<{ lines: string[]; serversReady: boolean | null } | null> {
  const seconds = now() - alert.since + BEFORE;
  const at = (t: unknown) => {
    const m = Math.round(((number(t) ?? 0) - alert.since) / 60);
    return m < 0 ? `${-m} min before it began` : m === 0 ? "as it began" : `${m} min after it began`;
  };
  try {
    const builds = (
      await sql(`SELECT json_extract_string(span_attributes, '$."one.update.build"') AS build, epoch(min(timestamp)) AS published,
  epoch(min(timestamp_end) FILTER (WHERE json_extract_string(span_attributes, '$."one.update.status"') = 'restarting')) AS restarting,
  epoch(min(timestamp_end) FILTER (WHERE json_extract_string(span_attributes, '$."one.update.status"') = 'up_to_date' AND duration_nano > 0)) AS done,
  max(CAST(span_status_message AS VARCHAR)) FILTER (WHERE span_status_code = 'STATUS_CODE_ERROR') AS went_back
FROM opentelemetry_traces WHERE span_name = 'network update' AND timestamp_end > now() - INTERVAL '${seconds} seconds'
GROUP BY build ORDER BY published`).catch(() =>
        sql(`SELECT "span_attributes.one.update.build" AS build, to_unixtime(min(timestamp)) AS published,
  to_unixtime(min(timestamp_end) FILTER (WHERE "span_attributes.one.update.status" = 'restarting')) AS restarting,
  to_unixtime(min(timestamp_end) FILTER (WHERE "span_attributes.one.update.status" = 'up_to_date' AND duration_nano > 0)) AS done,
  max(CAST(span_status_message AS VARCHAR)) FILTER (WHERE span_status_code = 'STATUS_CODE_ERROR') AS went_back
FROM opentelemetry_traces WHERE span_name = 'network update' AND timestamp_end > now() - INTERVAL '${seconds} seconds'
GROUP BY build ORDER BY published`),
      )
    ).results[0]?.rows ?? [];
    const starts = (
      await sql(`SELECT host_name AS host, service_version AS build, epoch(timestamp) AS began, epoch(timestamp_end) AS ready
FROM opentelemetry_traces WHERE span_name = 'server start' AND timestamp > now() - INTERVAL '${seconds} seconds' ORDER BY timestamp`).catch(() =>
        sql(`SELECT "resource_attributes.host.name" AS host, "resource_attributes.service.version" AS build, to_unixtime(timestamp) AS began, to_unixtime(timestamp_end) AS ready
FROM opentelemetry_traces WHERE span_name = 'server start' AND timestamp > now() - INTERVAL '${seconds} seconds' ORDER BY timestamp`),
      )
    ).results[0]?.rows ?? [];
    const rose = Math.round(((alert.rose ?? alert.since) - alert.since) / 60);
    const ready = Math.max(...starts.map(([, , , t]) => number(t) ?? 0));
    const lag = Math.round(((alert.rose ?? alert.since) - ready) / 60);
    const unfinished = builds.filter(([, , restarting, done]) => restarting !== null && done === null).length;
    const slowest = Math.max(...starts.map(([, , began, end]) => Math.round((number(end) ?? 0) - (number(began) ?? 0))));
    const serversReady = starts.length > 0 ? unfinished === 0 && lag <= 5 : builds.length > 0 ? false : null;
    return {
      serversReady,
      lines: [
        ...(starts.length
          ? [
              `In short: ${starts.length} server starts, each ready within ${slowest} s, and ${
                unfinished ? `${unfinished} update${unfinished > 1 ? "s" : ""} that began restarting did not finish` : "every update that began restarting finished"
              }`,
            ]
          : []),
        ...builds.map(([build, published, restarting, done, back]) =>
          [
            `Build ${build} was published ${at(published)}`,
            restarting === null ? "its servers had not begun restarting" : `its servers began restarting ${at(restarting)}`,
            done === null ? "the update was not done" : `every server was up to date ${at(done)}`,
            ...(back ? [`a server kept its old build (${String(back).slice(0, 100)})`] : []),
          ].join("; "),
        ),
        ...starts.map(([host, build, began, ready]) => `Server ${host} started build ${build} ${at(began)} and was ready ${Math.round((number(ready) ?? 0) - (number(began) ?? 0))} s later`),
        ...(builds.length || starts.length ? [] : ["no build was published and no server restarted"]),
        `Its value last rose ${rose} min after it began${
          starts.length ? `, and ${Math.abs(lag)} min ${lag >= 0 ? "after" : "before"} the last server was ready` : ""
        }`,
      ],
    };
  } catch {
    return null;
  }
}

// A candidate judged, and the verdict taken where it's still that claim's, in one transaction with the candidate kept.
async function judgeOne(db: ActorStorage, env: Events, sql: Sql | null, rule: RuleRow, key: string, alert: Alert, lately: readonly number[]) {
  const firing: Firing[] = all(db, "select rule, alert from alert_instances")
    .map((r) => ({ rule: r.rule as string, alert: JSON.parse(r.alert as string) as Alert }))
    .filter((r) => r.alert.state === "firing")
    .map((r) => ({ rule: r.rule, labels: r.alert.labels, detail: r.alert.detail, kind: r.alert.kind }));
  const context = sql ? await took(sql, alert) : null;
  const verdict = await ask(
    env,
    {
      rule: rule.name,
      description: rule.description,
      labels: alert.labels,
      value: alert.value,
      detail: alert.detail,
      since: alert.since,
      rose: alert.rose,
      callers: sql ? await callers(sql, alert) : [],
      took: context?.lines ?? null,
      serversReady: context?.serversReady ?? null,
    },
    { firing, releases: lately, now: now() },
    modelOf(db),
  );
  const at = now();
  let fired: Alert | null = null;
  db.transactionSync(() => {
    const was = alertsOf(db, rule.name);
    const { alerts, action } = decided(was, key, alert.claim, verdict, at);
    write(db, rule.name, was, alerts);
    if (!action) return;
    all(
      db,
      "insert into alert_candidates (at, judged, rule, labels, value, sent, kind, reason, answers, model) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      alert.since,
      at,
      rule.name,
      JSON.stringify(alert.labels),
      number(alert.value),
      verdict.send ? 1 : 0,
      verdict.kind,
      verdict.reason,
      verdict.answers ? JSON.stringify(verdict.answers) : null,
      verdict.model,
    );
    all(db, "delete from alert_candidates where at < ?", at - KEPT);
    if (action.do === "fire") fired = action.alert;
  });
  if (fired) await env.EVENTS.emit("alert_firing", payload(env, rule, fired));
}
