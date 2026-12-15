// The network's alert rules, kept in the app's database, and their evaluation each minute on Workers: each rule's query
// runs via Basin SQL, what it gave is decided on (`alerts.ts`), each candidate is judged (`judge.ts`), and an alert that
// fires or resolves is emitted as `telemetry.alert_firing` or `telemetry.alert_resolved`. Every candidate is kept with
// its verdict for 30 days (`alert_candidates`).
import { RefusedError, type ActorStorage, type Env, type JsonObject } from "one";
import { evaluate as decide, judged as decided, type Alert, type Row } from "./alerts.ts";
import { ask, formatReleaseContext, MODEL, type Caller, type ReleaseEvent } from "./judge.ts";

export interface RuleRow {
  name: string;
  sql: string | null;
  for: number;
  keep_firing_for: number;
  interval: number;
  description: string;
  updated_at?: number;
  last_evaluated_at?: number | null;
  last_error?: string | null;
}

export interface QueryResult {
  readonly results: readonly { readonly columns?: readonly string[]; readonly rows?: readonly (readonly unknown[])[] }[];
  readonly bytes_scanned?: number;
  readonly files_scanned?: number;
}

type Sql = (statement: string) => Promise<QueryResult>;
type Events = Env<"EVENTS" | "NETWORK" | "APPS">;

/** How long candidates are kept, in seconds. */
const KEPT = 30 * 86_400;
/** How often `telemetry not arriving` checks Iceberg freshness when healthy, in seconds. */
export const ARRIVING_INTERVAL = 300;
/** Minimum evaluation interval in seconds (matches the 60 s pipeline roll interval). */
const MIN_INTERVAL = 60;

const UNIT_SECONDS: Record<string, number> = {
  second: 1,
  minute: 60,
  hour: 3600,
  day: 86_400,
  week: 7 * 86_400,
};

/**
 * Derives an evaluation interval (seconds) from the smallest lookback `INTERVAL` in `sql`, ignoring `date_bin`
 * bucket sizes. Queries with no `INTERVAL` (e.g. synthetic test rules) evaluate every 60 s.
 */
export function defaultInterval(sql: string): number {
  const stripped = sql.replaceAll(/date_bin\s*\(\s*interval\s+'[^']*'/gi, "date_bin(");
  const matches = [...stripped.matchAll(/interval\s+'(\d+(?:\.\d+)?)\s+(second|minute|hour|day|week)s?'/gi)];
  if (!matches.length) return MIN_INTERVAL;
  const shortest = Math.min(...matches.map((m) => Number.parseFloat(m[1]!) * (UNIT_SECONDS[m[2]!.toLowerCase()] ?? 60)));
  if (!Number.isFinite(shortest)) return 300;
  if (shortest >= 86_400) return 3600;
  if (shortest >= 7200) return 1800;
  if (shortest >= 1800) return 900;
  return 300;
}

const dueInterval = (interval: number, alerts: readonly Alert[]) =>
  alerts.some((a) => a.state === "pending" || a.state === "judging") ? MIN_INTERVAL : Math.max(MIN_INTERVAL, interval);

// The rule no query can be: telemetry not arriving in R2 Iceberg, or Basin SQL failing, for 20 minutes or more.
const ARRIVING: RuleRow = {
  name: "telemetry not arriving",
  sql: null,
  for: 0,
  keep_firing_for: 1200,
  interval: ARRIVING_INTERVAL,
  description:
    "The network's telemetry pipeline hasn't committed new spans to R2 Iceberg (or Basin SQL hasn't answered) for 20 minutes or more (value: minutes since the latest span or since SQL failed; detail: why). While telemetry isn't arriving, alert rules can't see fresh data.",
};

// The other rule no query can be: rules that haven't run for three of their intervals. Evaluation has two starts, the
// Durable Object's alarm and the edge's 5-minute cron through this app's schedule, so one that works says so for the
// other that stopped (7 and 8 Dec: the alarm stopped twice, for hours, and nothing said so).
//
// The gap is kept (`recordStopped`) rather than read from the rules: the evaluation that ends it is the one that would
// take its row away, and a candidate whose row goes is dropped, not judged (`alerts.ts`). Kept once, it outlives the
// release that ended the gap (a deploy is the usual way they end) and is judged after that release has settled.
const STALLED: RuleRow = {
  name: "alert rules stopped",
  sql: null,
  for: 0,
  keep_firing_for: 1200,
  interval: ARRIVING_INTERVAL,
  description:
    "Alert rules haven't been evaluated for three times their interval, so nothing was watching for that long (value: minutes since the longest-waiting rule last ran; detail: which rules). It fires when evaluation starts again, and stays for 30 minutes after the gap, long enough to be judged once the release that ended it has settled.",
};

/** How long after a gap in evaluation ended `alert rules stopped` keeps saying so, in seconds: past `PATIENCE` (900). */
const STOPPED_KEPT = 1800;


const BUILT_IN = [ARRIVING, STALLED];

/** How long telemetry waits to be taken before it's an alert, in minutes. */
const BEHIND = 20;

// Recent edge releases and device updates (unix seconds) in the last 30 minutes:
// - Edge release notifications (`POST /relay/released`), edge build transitions (`service_version` when set),
//   and core app deploys on edge (`is deployed for the network at the core`).
// - Device updates from `one.client.updated` logs and per-host `service_version` transitions (2nd+ build seen on a host in 4h).
const RELEASES = `
WITH trace_events AS (
  SELECT
    CASE WHEN span_name = 'POST /relay/released' AND service_name = 'one-edge' AND http_status_code = 200 THEN 'edge_released'
         WHEN service_name = 'one-edge' AND service_version IS NOT NULL THEN 'edge_ver'
         ELSE 'device_ver' END AS kind,
    host_name,
    coalesce(service_version, CAST(date_bin(INTERVAL '5 minutes', timestamp) AS VARCHAR)) AS ver,
    min(timestamp) AS first
  FROM opentelemetry_traces
  WHERE timestamp > now() - INTERVAL '4 hours'
    AND (service_version IS NOT NULL OR (service_name = 'one-edge' AND span_name = 'POST /relay/released' AND http_status_code = 200))
  GROUP BY kind, host_name, ver),
ranked AS (
  SELECT kind, host_name, ver, first,
    row_number() OVER (PARTITION BY kind, host_name ORDER BY first) AS rn
  FROM trace_events)
SELECT to_unixtime(first) AS at
FROM ranked
WHERE first > now() - INTERVAL '30 minutes'
  AND (kind <> 'device_ver' OR rn > 1)
UNION ALL
SELECT to_unixtime(min(timestamp)) AS at
FROM opentelemetry_logs
WHERE ((service_name = 'one-edge' AND body LIKE '%is deployed for the network at the core%')
    OR body = 'one.client.updated')
  AND timestamp > now() - INTERVAL '30 minutes'
GROUP BY date_bin(INTERVAL '5 minutes', timestamp)`;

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

const shown = (r: Row_): RuleRow => {
  const sql = r.sql as string;
  const rawInterval = r.interval_seconds as number | null | undefined;
  return {
    name: r.name as string,
    sql,
    for: r.for_seconds as number,
    keep_firing_for: r.keep_firing_for as number,
    interval: rawInterval != null && rawInterval >= MIN_INTERVAL ? rawInterval : defaultInterval(sql),
    description: r.description as string,
    updated_at: r.updated_at as number,
    last_evaluated_at: (r.last_evaluated_at as number | null | undefined) ?? null,
    last_error: r.last_error as string | null,
  };
};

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
  return [...BUILT_IN, ...all(db, "select * from alert_rules order by name").map(shown)].map((rule) => ({
    ...rule,
    alerts: (instances[rule.name] ?? []).map((r) => JSON.parse(r.alert as string) as Alert),
  }));
}

/** Adds the rule `name`, or changes it: the alerts it has stay, and are decided on by the rule as it is now. */
export function set(
  db: ActorStorage,
  rule: { name: string; sql: string; for?: number; keep_firing_for?: number; interval?: number; description: string },
) {
  if (BUILT_IN.some((own) => own.name === rule.name)) {
    throw new RefusedError(`"${rule.name}" is Telemetry's own rule, which no query can be: give yours another name`);
  }
  const interval = rule.interval != null ? Math.max(MIN_INTERVAL, Math.round(rule.interval)) : null;
  all(
    db,
    `insert into alert_rules (name, sql, for_seconds, keep_firing_for, interval_seconds, description, updated_at, last_evaluated_at, last_error)
     values (?, ?, ?, ?, ?, ?, ?, null, null)
     on conflict(name) do update set
       sql = excluded.sql,
       for_seconds = excluded.for_seconds,
       keep_firing_for = excluded.keep_firing_for,
       interval_seconds = excluded.interval_seconds,
       description = excluded.description,
       updated_at = excluded.updated_at,
       last_evaluated_at = null,
       last_error = null`,
    rule.name,
    rule.sql,
    rule.for ?? 0,
    rule.keep_firing_for ?? 0,
    interval,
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
  all(
    db,
    "insert into alert_settings (id, model) values (1, ?) on conflict(id) do update set model = excluded.model",
    model !== "" ? model : null,
  );
  return judge(db);
}

/** Reads and updates persisted freshness timestamps so `telemetry not arriving` stays time-bounded. */
export function freshness(db: ActorStorage): { lastTelemetryAt: number | null; lastCheckAt: number | null; activeArriving: boolean } {
  const row = all(db, "select last_telemetry_at, last_arriving_check_at from alert_settings where id = 1")[0];
  const activeArriving = all(db, "select 1 from alert_instances where rule = ? limit 1", ARRIVING.name).length > 0;
  return {
    lastTelemetryAt: (row?.last_telemetry_at as number | null | undefined) ?? null,
    lastCheckAt: (row?.last_arriving_check_at as number | null | undefined) ?? null,
    activeArriving,
  };
}

export function recordFreshness(db: ActorStorage, checkedAt: number, telemetryAt: number | null) {
  if (telemetryAt != null) {
    all(
      db,
      `insert into alert_settings (id, last_telemetry_at, last_arriving_check_at) values (1, ?, ?)
       on conflict(id) do update set last_telemetry_at = excluded.last_telemetry_at, last_arriving_check_at = excluded.last_arriving_check_at`,
      telemetryAt,
      checkedAt,
    );
  } else {
    all(
      db,
      `insert into alert_settings (id, last_arriving_check_at) values (1, ?)
       on conflict(id) do update set last_arriving_check_at = excluded.last_arriving_check_at`,
      checkedAt,
    );
  }
}

/** Earliest unix timestamp (seconds) when any rule or the freshness check is next due. */
export function nextDueAt(db: ActorStorage): number {
  const state = freshness(db);
  const arrivingDue = (state.lastCheckAt ?? 0) + (state.activeArriving ? MIN_INTERVAL : ARRIVING_INTERVAL);
  const instances = Object.groupBy(
    all(db, "select rule, alert from alert_instances"),
    (r) => r.rule as string,
  );
  let earliest = arrivingDue;
  for (const rule of all(db, "select * from alert_rules").map(shown)) {
    const alerts = (instances[rule.name] ?? []).map((r) => JSON.parse(r.alert as string) as Alert);
    const due = (rule.last_evaluated_at ?? 0) + dueInterval(rule.interval, alerts);
    if (due < earliest) earliest = due;
  }
  return earliest;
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
  minutes >= BEHIND ? [{ labels: { app: "telemetry" }, value: minutes, detail: why }] : [];

/** A gap in evaluation: when it was last seen (seconds since 1970), how long it had lasted, and the rules it left late. */
interface Gap {
  at: number;
  minutes: number;
  rules: string;
}

// `alert rules stopped`'s rows: the gap kept in the last `STOPPED_KEPT` seconds.
const stoppedRows = (gap: Gap | null, at: number): Row[] =>
  gap && at - gap.at <= STOPPED_KEPT ? [{ labels: { app: "telemetry" }, value: gap.minutes, detail: gap.rules }] : [];

const stoppedGap = (db: ActorStorage): Gap | null => {
  const row = all(db, "select stopped_at, stopped_minutes, stopped_rules from alert_settings where id = 1")[0];
  if (row?.stopped_at == null) return null;
  return {
    at: row.stopped_at as number,
    minutes: (row.stopped_minutes as number | null) ?? 0,
    rules: (row.stopped_rules as string | null) ?? "",
  };
};

// The rules that last ran over three intervals ago, as a gap, or null where none: a rule not yet run, as a new one is, isn't one.
function stopped(rules: readonly RuleRow[], at: number): Omit<Gap, "at"> | null {
  const late = rules.filter((rule) => rule.last_evaluated_at != null && at - rule.last_evaluated_at > 3 * rule.interval);
  if (!late.length) return null;
  return {
    minutes: Math.floor(Math.max(...late.map((rule) => at - rule.last_evaluated_at!)) / 60),
    rules: late.map((rule) => rule.name).join(", "),
  };
}

function recordStopped(db: ActorStorage, at: number, gap: Omit<Gap, "at">) {
  all(
    db,
    `insert into alert_settings (id, stopped_at, stopped_minutes, stopped_rules) values (1, ?, ?, ?)
     on conflict(id) do update set stopped_at = excluded.stopped_at, stopped_minutes = excluded.stopped_minutes, stopped_rules = excluded.stopped_rules`,
    at,
    gap.minutes,
    gap.rules,
  );
}

// When the network took a build in the last 30 minutes: none where the query fails, as nothing is known of releases
// then, and what's found is judged as it was before them.
async function releases(sql: Sql): Promise<number[]> {
  try {
    const res = await sql(RELEASES);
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
 * Evaluates due rules once via `sql` (Basin SQL), or skips SQL rules when `sql` is `null`. Updates each rule's alerts
 * and judges candidates; a rule whose query fails keeps its alerts and records `last_error`. `arriving` is the latest
 * Iceberg freshness check (`[minutes, why]`) for `telemetry not arriving`, or `null` when skipped.
 *
 * An event is emitted once the transaction that decided it commits, so one lost between the two is an alert unsaid:
 * the alert is kept in `alert_instances` as firing, and not said again.
 */
export async function evaluate(
  db: ActorStorage,
  env: Env<"EVENTS" | "NETWORK" | "APPS">,
  sql: Sql | null,
  arriving: readonly [number, string] | null,
  options?: { force?: boolean },
) {
  const at = now();
  const force = options?.force ?? false;
  const instances = Object.groupBy(
    all(db, "select rule, alert from alert_instances"),
    (r) => r.rule as string,
  );
  const allRules = sql ? all(db, "select * from alert_rules").map(shown) : [];
  // Kept before this evaluation runs a rule, so the gap that ends below is still judged after the release that ended it.
  const gap = sql ? stopped(allRules, at) : null;
  if (gap) recordStopped(db, at, gap);
  const rules = allRules.filter((rule) => {
    if (force) return true;
    const alerts = (instances[rule.name] ?? []).map((r) => JSON.parse(r.alert as string) as Alert);
    return at - (rule.last_evaluated_at ?? 0) >= dueInterval(rule.interval, alerts);
  });
  const built: [RuleRow, () => Promise<{ ok: Row[] } | { error: string }>][] = [
    ...rules.map((rule): [RuleRow, () => Promise<{ ok: Row[] } | { error: string }>] => [rule, () => rows(sql!, rule.sql!)]),
    ...(arriving ? [[ARRIVING, async () => ({ ok: arrivingRows(arriving) })] as [RuleRow, () => Promise<{ ok: Row[] }>]] : []),
    ...(sql ? [[STALLED, async () => ({ ok: stoppedRows(stoppedGap(db), at) })] as [RuleRow, () => Promise<{ ok: Row[] }>]] : []),
  ];
  if (!built.length) return { rules: 0, judged: 0 };

  const judging: { rule: RuleRow; key: string; alert: Alert }[] = [];

  // Run due rule queries in parallel batches of 6 so evaluations complete quickly within a Worker invocation.
  const answers: ({ ok: Row[] } | { error: string })[] = [];
  for (let i = 0; i < built.length; i += 6) {
    answers.push(...(await Promise.all(built.slice(i, i + 6).map(([, query]) => query()))));
  }

  // Only query recent releases when at least one evaluated rule returned rows or has an alert awaiting a release settle.
  const needsReleases =
    sql !== null &&
    built.some(([rule], i) => {
      const answer = answers[i]!;
      if (!("error" in answer) && answer.ok.length > 0) return true;
      return (instances[rule.name] ?? []).some((r) => {
        const state = (JSON.parse(r.alert as string) as Alert).state;
        return state === "pending" || state === "judging";
      });
    });
  const lately = needsReleases ? await releases(sql!) : [];

  for (let i = 0; i < built.length; i++) {
    const rule = built[i]![0];
    const answer = answers[i]!;
    if ("error" in answer) {
      all(db, "update alert_rules set last_error = ?, last_evaluated_at = ? where name = ?", answer.error, at, rule.name);
      continue;
    }
    const resolved: Alert[] = [];
    db.transactionSync(() => {
      if (rule.sql !== null) {
        all(db, "update alert_rules set last_error = null, last_evaluated_at = ? where name = ?", at, rule.name);
      }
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

// A text as the LIKE prefix that finds the same error in the telemetry: the quote escaped, what a rule takes out of a
// kind put back (`#` stands for a number or an id), and what would break the match removed.
const like = (text: string) => text.replaceAll("'", "''").replaceAll(/\\|…/g, "").replaceAll("#", "%");

// The text a candidate is about, as a LIKE prefix: the longest of its detail and its labels. None where no text is long
// enough to be that error's own words.
function patternOf(alert: Alert): string | null {
  const text = [alert.detail, ...Object.values(alert.labels)].filter((t): t is string => !!t).sort((a, b) => b.length - a.length)[0] ?? "";
  return text.length < 20 ? null : like(text);
}

// The clients and hosts whose calls logged the error a candidate is about, most calls first: the error logs that start
// like the longest text in its labels and detail, joined by trace to the `mcp` span of the call, which names the client
// (`mcp.client.name`) and the host it ran on. None where no log reads like it or the query fails: the judge is then
// told nothing of callers.
async function callers(sql: Sql, alert: Alert): Promise<Caller[]> {
  const pattern = patternOf(alert);
  if (!pattern) return [];
  const seconds = Math.min(86_400, Math.max(300, now() - alert.since + 300));
  try {
    const rows = (
      await sql(`SELECT json_get_str(t.span_attributes, 'mcp.client.name') AS client, t.host_name AS host, count(DISTINCT l.trace_id) AS calls
FROM opentelemetry_logs l JOIN opentelemetry_traces t ON t.trace_id = l.trace_id
WHERE l.severity_number >= 17 AND l.body LIKE '${pattern}%' AND l.timestamp > now() - INTERVAL '${seconds} seconds'
  AND t.timestamp > now() - INTERVAL '${seconds} seconds' AND json_get_str(t.span_attributes, 'mcp.client.name') IS NOT NULL
GROUP BY client, host ORDER BY calls DESC LIMIT 5`)
    ).results[0]?.rows ?? [];
    return rows.map(([client, host, calls]) => ({ client: String(client), host: String(host), calls: Math.trunc(number(calls) ?? 0) }));
  } catch {
    return [];
  }
}

/** How far back the judge is told of a candidate's occurrences, in seconds: three days, the window `error keeps coming back` reads. */
const SEEN = 3 * 86_400;
/** How long after a candidate's last occurrence the judge is told what ran since, in seconds. */
const AFTER = 3_600;

/** A candidate's error as it was seen: how often, when, and the spans that ended in it (or the hosts that logged it). */
interface Seen {
  times: number;
  /** The latest 8, newest first: when (seconds since 1970), and the span it failed or the host that logged it. */
  latest: { at: number; span: string; service: string; host: string; seconds: number }[];
  /** Whether the times came from spans that ended in the error, or from logs that logged it. */
  from: "span" | "log";
}

// When the error a candidate is about was seen in the last `SEEN` seconds: as spans that ended in it, else as logs that
// logged it. Its own words are tried first, then the kind its rule groups it by, so a log body that a span words
// differently still finds its occurrences. None where neither reads like it.
async function seens(sql: Sql, alert: Alert): Promise<Seen | null> {
  for (const pattern of patternsOf(alert)) {
    const seen = await seensOf(sql, pattern);
    if (seen) return seen;
  }
  return null;
}

/** The texts a candidate's error may be found by, longest first: its detail, then the kinds its labels name. */
function patternsOf(alert: Alert): string[] {
  const texts = [alert.detail, ...Object.values(alert.labels)].filter((t): t is string => !!t && t.length >= 20);
  return [...new Set(texts.sort((a, b) => b.length - a.length))].slice(0, 2).map(like);
}

async function seensOf(sql: Sql, pattern: string): Promise<Seen | null> {
  const bound = `timestamp > now() - INTERVAL '${SEEN} seconds'`;
  const span = `span_status_code = 'STATUS_CODE_ERROR' AND span_status_message LIKE '${pattern}%' AND ${bound}`;
  // A rule that groups by an event's name (error flood) gives that name as its kind, which the log's body doesn't say.
  const log = `severity_number >= 17 AND (body LIKE '${pattern}%' OR event_name LIKE '${pattern}') AND ${bound}`;
  const counts = `SELECT count(*) AS times FROM`;
  try {
    const [spanCounts, spanLatest] = (
      await sql(`${counts} opentelemetry_traces WHERE ${span};
SELECT to_unixtime(timestamp) AS at, span_name, service_name, host_name, round(CAST(duration_nano AS DOUBLE) / 1e9, 1) AS seconds
FROM opentelemetry_traces WHERE ${span} ORDER BY timestamp DESC LIMIT 8`)
    ).results;
    const counted = (result: QueryResult["results"][number] | undefined) => Math.trunc(number(result?.rows?.[0]?.[0]) ?? 0);
    const spans = counted(spanCounts);
    if (spans) {
      return { times: spans, latest: latestOf(spanLatest?.rows ?? [], true), from: "span" };
    }
    const [logCounts, logLatest] = (
      await sql(`${counts} opentelemetry_logs WHERE ${log};
SELECT to_unixtime(timestamp) AS at, host_name FROM opentelemetry_logs WHERE ${log} ORDER BY timestamp DESC LIMIT 8`)
    ).results;
    const logs = counted(logCounts);
    return logs ? { times: logs, latest: latestOf(logLatest?.rows ?? [], false), from: "log" } : null;
  } catch {
    return null;
  }
}

const latestOf = (rows: readonly (readonly unknown[])[], span: boolean): Seen["latest"] =>
  rows.flatMap(([at, name, service, host, seconds]): Seen["latest"] => {
    const ts = number(at);
    return ts === null
      ? []
      : [{ at: Math.trunc(ts), span: span ? String(name ?? "") : "", service: span ? String(service ?? "") : "", host: String(span ? host : name ?? ""), seconds: number(seconds) ?? 0 }];
  });

/** What ran after a candidate's last occurrence: the host's spans, and the spans the error failed. */
interface After {
  spans: number;
  errors: number;
  /** Each span the error failed, how many times it ran after, and how many of those ended in error. */
  again: { span: string; runs: number; errors: number }[];
}

/** What ran in the `AFTER` seconds from the latest of `seen`, when that is later than `atNow - AFTER`. */
async function after(sql: Sql, seen: Seen, atNow: number): Promise<After | null> {
  const last = Math.max(...seen.latest.map((o) => o.at));
  // From after the second the last one was in, so it and its neighbours in the same second aren't counted as running again.
  const from = Math.max(last + 1, atNow - AFTER);
  const bound = `host_name = '${seen.latest[0]!.host.replaceAll("'", "''")}' AND timestamp > CAST('${new Date(from * 1000).toISOString()}' AS TIMESTAMP)`;
  const names = [...new Set(seen.latest.filter((o) => o.span).map((o) => o.span))].slice(0, 4);
  try {
    const [host, spans] = (
      await sql(`SELECT count(*) AS spans, count(*) FILTER (WHERE span_status_code = 'STATUS_CODE_ERROR') AS errors
FROM opentelemetry_traces WHERE ${bound}${
        names.length
          ? `;
SELECT span_name, count(*) AS runs, count(*) FILTER (WHERE span_status_code = 'STATUS_CODE_ERROR') AS errors
FROM opentelemetry_traces WHERE ${bound} AND span_name IN (${names.map((n) => `'${n.replaceAll("'", "''")}'`).join(", ")})
GROUP BY span_name`
          : ""
      }`)
    ).results;
    const total = host?.rows?.[0] ?? [];
    return {
      spans: Math.trunc(number(total[0]) ?? 0),
      errors: Math.trunc(number(total[1]) ?? 0),
      again: (spans?.rows ?? []).map(([span, runs, errors]) => ({ span: String(span), runs: Math.trunc(number(runs) ?? 0), errors: Math.trunc(number(errors) ?? 0) })),
    };
  } catch {
    return null;
  }
}

const clock = (at: number) => `${new Date(at * 1000).toISOString().slice(0, 16).replace("T", " ")}Z`;

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

// The lines the judge reads of a candidate's occurrences and what ran since, or none where the queries found nothing.
// These are the two things `platform_transient` asks for: how rare and spread out the error is, and whether the network
// carried on afterwards, so a rare transient that recovered isn't read as a job that keeps failing.
function seenLines(seen: Seen, grew: After | null, atNow: number): string[] {
  const minutes = new Map<string, number>();
  for (const o of seen.latest) minutes.set(clock(o.at), (minutes.get(clock(o.at)) ?? 0) + 1);
  const times = [...minutes].map(([at, n]) => (n === 1 ? at : `${at}, ${plural(n, "time")}`)).join("; ");
  const aDay = seen.times / (SEEN / 86_400);
  const lines = [
    `It was seen ${plural(seen.times, "time")} in the last 3 days (about ${aDay < 10 ? Math.round(aDay * 10) / 10 : Math.round(aDay)} a day): ${times}.`,
    `The latest was ${Math.max(0, Math.round((atNow - seen.latest[0]!.at) / 60))} min before now.`,
  ];
  if (seen.from === "span") {
    const spans = new Map<string, { service: string; times: number; seconds: number }>();
    for (const o of seen.latest) {
      const was = spans.get(o.span);
      spans.set(o.span, { service: o.service, times: (was?.times ?? 0) + 1, seconds: Math.max(was?.seconds ?? 0, o.seconds) });
    }
    const named = [...spans].slice(0, 4).map(([span, s]) => `${span} (${s.service}, ${plural(s.times, "time")}, up to ${s.seconds} s)`);
    lines.push(`The spans it failed: ${named.join("; ")}${spans.size > named.length ? `; and ${spans.size - named.length} more` : ""}.`);
  } else {
    lines.push(`It was logged by hosts: ${[...new Set(seen.latest.map((o) => o.host))].join(", ")}.`);
  }
  if (grew) {
    const ran = grew.again.filter((a) => a.runs);
    const carried = [
      `${seen.latest[0]!.host} made ${plural(grew.spans, "span")}${grew.errors ? ` and ${grew.errors} ended in error` : ", none ending in error"}`,
      ...ran.map((a) => `${a.span} ran ${plural(a.runs, "time")}${a.errors ? ` and ${a.errors} ended in error` : " without one"}`),
    ];
    lines.push(`The host carried on: in the hour after the last one, ${carried.join("; ")}.`);
  }
  return lines;
}

/** What the judge is told of when a candidate's error was seen and what ran since: the lines, or null. */
async function history(sql: Sql, alert: Alert, atNow: number): Promise<string[] | null> {
  const seen = await seens(sql, alert);
  if (!seen) return null;
  const grew = await after(sql, seen, atNow);
  return seenLines(seen, grew, atNow);
}

/** How long before a candidate began, in seconds, the releases and device updates the judge is told of start. */
const BEFORE = 1800;

// Queries edge releases and device updates from `BEFORE` seconds before `alert.since` until now, returning
// relative-timed lines for the judge. Returns `null` if the query fails.
async function took(sql: Sql, alert: Alert, atNow = now()): Promise<string[] | null> {
  const seconds = Math.min(86_400, Math.max(BEFORE, atNow - alert.since + BEFORE));
  const traceLookback = Math.min(86_400, seconds + 14_400);
  try {
    const traceRows = (
      await sql(`WITH trace_events AS (
  SELECT
    CASE WHEN span_name = 'POST /relay/released' AND service_name = 'one-edge' AND http_status_code = 200 THEN 'edge_released'
         WHEN service_name = 'one-edge' AND service_version IS NOT NULL THEN 'edge_ver'
         ELSE 'device_ver' END AS kind,
    host_name,
    coalesce(service_version, CAST(date_bin(INTERVAL '2 minutes', timestamp) AS VARCHAR)) AS ver,
    min(timestamp) AS first
  FROM opentelemetry_traces
  WHERE timestamp > now() - INTERVAL '${traceLookback} seconds'
    AND (service_version IS NOT NULL OR (service_name = 'one-edge' AND span_name = 'POST /relay/released' AND http_status_code = 200))
  GROUP BY kind, host_name, ver),
ranked AS (
  SELECT kind, host_name, ver, first,
    row_number() OVER (PARTITION BY kind, host_name ORDER BY first) AS rn
  FROM trace_events)
SELECT kind, host_name, ver, to_unixtime(first) AS at
FROM ranked
WHERE first > now() - INTERVAL '${seconds} seconds'
  AND (kind <> 'device_ver' OR rn > 1)
ORDER BY at`)
    ).results[0]?.rows ?? [];
    const logRows = (
      await sql(`SELECT
  CASE WHEN body = 'one.client.updated' THEN 'client_updated' ELSE 'core_deployed' END AS kind,
  host_name, service_name,
  CASE WHEN body = 'one.client.updated' THEN json_get_str(resource_attributes, 'service.version')
       ELSE regexp_replace(body, '^.*at the core''s ', '') END AS build,
  json_get_str(log_attributes, 'one.build.previous') AS prev,
  to_unixtime(min(timestamp)) AS at
FROM opentelemetry_logs
WHERE timestamp > now() - INTERVAL '${seconds} seconds'
  AND (body = 'one.client.updated' OR (service_name = 'one-edge' AND body LIKE '%is deployed for the network at the core%'))
GROUP BY kind, host_name, service_name, build, prev
ORDER BY at`)
    ).results[0]?.rows ?? [];

    const events: ReleaseEvent[] = [
      ...traceRows.flatMap(([kind, host, ver, at]): ReleaseEvent[] => {
        const ts = number(at);
        if (ts === null) return [];
        const k = String(kind) as ReleaseEvent["kind"];
        return [{ kind: k, host: String(host ?? ""), build: k === "edge_released" ? undefined : String(ver ?? ""), at: Math.trunc(ts) }];
      }),
      ...logRows.flatMap(([kind, host, svc, build, prev, at]): ReleaseEvent[] => {
        const ts = number(at);
        if (ts === null) return [];
        const k = String(kind) as ReleaseEvent["kind"];
        return [
          {
            kind: k,
            host: String(host ?? ""),
            service: svc ? String(svc) : undefined,
            build: build ? String(build) : undefined,
            previous: prev ? String(prev) : undefined,
            at: Math.trunc(ts),
          },
        ];
      }),
    ];
    return formatReleaseContext(alert, events, atNow);
  } catch {
    return null;
  }
}

// A candidate judged, and the verdict taken where it's still that claim's, in one transaction with the candidate kept.
async function judgeOne(db: ActorStorage, env: Events, sql: Sql | null, rule: RuleRow, key: string, alert: Alert, lately: readonly number[]) {
  const atNow = now();
  const [context, seen] = sql ? await Promise.all([took(sql, alert, atNow), history(sql, alert, atNow)]) : [null, null];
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
      took: context,
      evidence: seen,
    },
    { releases: lately, now: atNow },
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
