// What someone who isn't one of the network's owners reads of its telemetry: how each app they can see is doing (its
// spans, errors, durations and metrics), and who did something only where it's them.
//
// Their query runs with a CTE view in front of each Iceberg table (`opentelemetry_traces`, `opentelemetry_logs`,
// `opentelemetry_metrics`), shadowing it: only the rows of the apps they see or about them, open columns for everyone,
// private columns (`host_name`, `one_for`, `one_device`, raw JSON attributes) only in their own rows, and `users/<name>`
// redacted to `users/…` in text columns.
//
// What they read is verified in Basin SQL's own execution plan (`EXPLAIN`): every `DataSourceExec` must carry a
// non-constant filter referencing a random 32-hex `nonce` made for that query alone, so no query can bypass the views
// (e.g. by reading `telemetry.opentelemetry_traces` directly). Basin SQL is read-only.
import { RefusedError } from "one";

interface TableSpec {
  readonly open: readonly string[];
  readonly private: readonly string[];
  readonly nonceCol: string;
}

const words = (list: string) => list.split(/\s+/).filter(Boolean);

const TABLES: Record<string, TableSpec> = {
  opentelemetry_traces: {
    open: words(`timestamp timestamp_end duration_nano trace_id span_id parent_span_id span_kind span_name
      span_status_code span_status_message service_name service_version os_type one_app one_tool one_outcome
      http_status_code`),
    private: words(`host_name one_for one_device one_server span_attributes resource_attributes span_events`),
    nonceCol: "span_name",
  },
  opentelemetry_logs: {
    open: words(`timestamp observed_timestamp trace_id span_id severity_number severity_text body event_name
      service_name one_app`),
    private: words(`host_name one_for one_device log_attributes resource_attributes`),
    nonceCol: "body",
  },
  opentelemetry_metrics: {
    open: words(`timestamp metric_name value le service_name one_app one_tool one_outcome`),
    private: words(`host_name one_for one_device attributes`),
    nonceCol: "metric_name",
  },
};

// Text columns that may name someone in a path (`users/<name>`).
const TEXT = new Set(["span_name", "span_status_message", "body"]);

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

/**
 * The query to run for a non-owner reader: `sql` with scoped CTE views in front of each Iceberg telemetry table.
 * `apps` is the names of the apps they see, `me` who they are (`users/<name>`, or null), and `nonce` a random value.
 */
export function query(sql: string, apps: readonly string[], me: string | null, nonce: string): string {
  const trimmed = sql.trim().replace(/;+$/, "");
  if (trimmed.includes(";")) throw new RefusedError("One statement at a time: you read your telemetry with one SELECT");
  if (/\btelemetry\s*\./i.test(trimmed)) {
    throw new RefusedError("Read opentelemetry_traces, opentelemetry_logs and opentelemetry_metrics without the telemetry. prefix");
  }
  const named = trimmed.toLowerCase();
  const views = Object.entries(TABLES)
    .filter(([table]) => named.includes(table))
    .map(([table, spec]) => view(table, spec, apps, me, nonce));
  if (views.length === 0) return trimmed;
  return /^\s*with\s/i.test(trimmed) ? `WITH ${views.join(", ")}, ${trimmed.replace(/^\s*with\s/i, "")}` : `WITH ${views.join(", ")} ${trimmed}`;
}

/**
 * Refuses a query whose Basin SQL `EXPLAIN` plan scans any data source without this query's `nonce` predicate.
 */
export function check(rows: readonly (readonly unknown[])[], nonce: string) {
  const plan = rows.map((r) => String(r[0] ?? "")).join("\n");
  if (!plan.trim()) throw new RefusedError("Telemetry SQL didn't plan that as one query");
  for (const line of plan.split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("PlaceholderRowExec")) {
      throw new RefusedError("You read opentelemetry_traces, opentelemetry_logs and opentelemetry_metrics by those names, for the apps you see");
    }
    if (!trimmed.startsWith("DataSourceExec:")) continue;
    if (!trimmed.includes(nonce)) {
      const table = trimmed.replace(/^DataSourceExec:\s*/, "").split(/\s/)[0];
      throw new RefusedError(
        `${table} is only for the network's owners. You read opentelemetry_traces, opentelemetry_logs and opentelemetry_metrics by those names, for the apps you see`,
      );
    }
  }
}

function view(table: string, spec: TableSpec, apps: readonly string[], me: string | null, nonce: string): string {
  const mine = me ? `one_for = ${literal(me)}` : null;
  const openCols = spec.open.map((col) =>
    TEXT.has(col) ? `regexp_replace(${col}, 'users/[^/ "'']+', 'users/…', 'g') AS ${col}` : col,
  );
  const privCols = spec.private.map((col) => (mine ? `CASE WHEN ${mine} THEN ${col} END AS ${col}` : `NULL AS ${col}`));
  const rows = [apps.length > 0 ? `one_app IN (${apps.map(literal).join(", ")})` : null, mine].filter((r): r is string => !!r);
  const scope = rows.length ? rows.join(" OR ") : "false";
  // Non-constant column predicate so DataFusion keeps `nonce` on `DataSourceExec` in `EXPLAIN`.
  return `${table} AS (SELECT ${[...openCols, ...privCols].join(", ")} FROM telemetry.${table} WHERE (${scope}) AND coalesce(${spec.nonceCol}, '') != ${literal(nonce)})`;
}
