// What someone who isn't one of the network's owners reads of its telemetry: how each app they can see is doing (its
// spans, errors, durations and metrics), and who did something only where it's them.
//
// Their query runs with a view in front of each table they may read, a common table expression of the table's own name,
// which shadows it: only the rows of the apps they see or about them, each column that says how something went, and
// each that may say who (`one.for`, a device, a machine's name, the rest) only in their own rows. Text that may name
// someone (`users/<name>`) is cut to `users/…`. A table they may not read has no view.
//
// GreptimeDB has no row-level security in its open-source edition, so what they read is checked in the plan GreptimeDB
// itself makes of the query (`EXPLAIN VERBOSE`'s `initial_logical_plan`), never by parsing it apart from GreptimeDB: every
// table it scans must be scanned by one of these views, whose filter holds a random value (`nonce`) made for that query
// alone, which nothing they wrote can say. They run as a read-only user, so nothing they send writes.
import { RefusedError } from "one";

export interface Column {
  readonly table: string;
  readonly column: string;
  readonly type: string;
}

const words = (list: string) => list.split(/\s+/).filter(Boolean);

// What each table tells of anyone's rows: how something went, never who.
const OPEN: Record<string, readonly string[]> = {
  opentelemetry_traces: words(`timestamp timestamp_end duration_nano trace_id span_id parent_span_id span_kind span_name span_status_code
    span_status_message trace_state scope_name scope_version service_name span_attributes.one.app
    span_attributes.one.tool span_attributes.one.outcome span_attributes.one.task span_attributes.one.forwarded
    span_attributes.mcp.method.name span_attributes.http.request.method span_attributes.http.route
    span_attributes.http.response.status_code resource_attributes.service.version resource_attributes.os.type`),
  opentelemetry_logs: words(`timestamp trace_id span_id severity_text severity_number body trace_flags service_name scope_name scope_version
    event_name observed_timestamp`),
};
const OPEN_METRIC = words("greptime_timestamp greptime_value le one_app one_tool one_outcome one_reason one_task");
// And of attributes named by OpenTelemetry's conventions for AI, which say what model and how much.
const OPEN_PREFIXES = ["span_attributes.gen_ai.", "gen_ai_"];
// Text that may name someone, in a path: `users/<name>`.
const TEXT = new Set(["span_name", "span_status_message", "body"]);

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;
const coalesce = (list: readonly string[]) => (list.length === 0 ? null : list.length === 1 ? list[0]! : `coalesce(${list.join(", ")})`);

/**
 * The query to run for a reader: `sql` with a view in front of each table it names that they may read. `apps` is the
 * names of the apps they see, `me` who they are (`users/<name>`, or null), and `nonce` the query's random value.
 */
export function query(sql: string, columns: readonly Column[], apps: readonly string[], me: string | null, nonce: string): string {
  const named = sql.toLowerCase();
  const tables = Map.groupBy(columns, (c) => c.table);
  const views = [...tables]
    .filter(([table]) => named.includes(table))
    .map(([table, cols]) => view(table, cols, apps, me, nonce))
    .filter((v): v is string => v !== null);
  if (views.length === 0) return sql;
  return /^\s*with\s/i.test(sql) ? `WITH ${views.join(", ")}, ${sql.replace(/^\s*with\s/i, "")}` : `WITH ${views.join(", ")} ${sql}`;
}

/**
 * Refuses a query whose plan, as `EXPLAIN VERBOSE` answered it (each step's `[name, plan]`), scans a table other than
 * through a view of this query's `nonce`.
 */
export function check(steps: readonly (readonly unknown[])[], nonce: string) {
  const plan = steps.find((s) => s[0] === "initial_logical_plan")?.[1];
  if (typeof plan !== "string") throw new RefusedError("GreptimeDB didn't plan that as one query");
  const lines = plan.split("\n");
  const ours = `Utf8("${nonce}") = Utf8("${nonce}")`;
  const indent = (line: string) => line.length - line.trimStart().length;
  lines.forEach((line, i) => {
    if (!line.trimStart().startsWith("TableScan:")) return;
    const above = lines[i - 1];
    const viewed = above !== undefined && indent(above) === indent(line) - 2 && above.trimStart().startsWith("Filter:") && above.includes(ours);
    if (viewed) return;
    const table = line.trimStart().replace(/^TableScan: /, "").split(" ")[0];
    throw new RefusedError(
      `${table} is only for the network's owners. You read opentelemetry_traces, opentelemetry_logs and the metric tables with one_app, by those names, for the apps you see`,
    );
  });
}

// A table's view, or null where the reader may read none of it: a table that says neither which app nor who.
function view(table: string, columns: readonly Column[], apps: readonly string[], me: string | null, nonce: string): string | null {
  const [app, self] = about(table, columns.map((c) => c.column));
  if (!app && !self) return null;
  const open = OPEN[table] ?? OPEN_METRIC;
  const mine = self && me ? `${self} = ${literal(me)}` : null;
  let shown = columns.map((c) => show(c.column, c.type, open, mine)).filter((s): s is string => s !== null);
  if (table === "opentelemetry_logs") shown = [...shown, `${app} AS "log_attributes.one.app"`];
  const rows = [app && apps.length > 0 ? `${app} IN (${apps.map(literal).join(", ")})` : null, mine].filter((r): r is string => !!r);
  return (
    `${ident(table)} AS (SELECT ${shown.join(", ")} FROM public.${ident(table)} ` +
    `WHERE (${rows.length ? rows.join(" OR ") : "false"}) AND ${literal(nonce)} = ${literal(nonce)})`
  );
}

// Which app a table's row is of, and whom it's about, as SQL, each null where the table doesn't say.
function about(table: string, columns: readonly string[]): [string | null, string | null] {
  if (table === "opentelemetry_traces") {
    const fors = ["span_attributes.one.for", "resource_attributes.one.for"].filter((c) => columns.includes(c)).map(ident);
    return [columns.includes("span_attributes.one.app") ? ident("span_attributes.one.app") : null, coalesce(fors)];
  }
  if (table === "opentelemetry_logs") {
    const get = (json: string, key: string) => `json_get_string(${json}, '["${key}"]')`;
    return [get("log_attributes", "one.app"), coalesce([get("log_attributes", "one.for"), get("resource_attributes", "one.for")])];
  }
  if (table.startsWith("opentelemetry_") || table === "greptime_physical_table") return [null, null];
  return [columns.includes("one_app") ? "one_app" : null, columns.includes("one_for") ? "one_for" : null];
}

// A column as the reader sees it: as it is, with names in its text cut, or only in their own rows, or not at all.
function show(column: string, type: string, open: readonly string[], mine: string | null): string | null {
  if (open.includes(column) || OPEN_PREFIXES.some((p) => column.startsWith(p))) {
    return TEXT.has(column) ? `regexp_replace(${ident(column)}, 'users/[^/ "'']+', 'users/…', 'g') AS ${ident(column)}` : ident(column);
  }
  // GreptimeDB answers JSON that went through a CASE as its bytes, so it's given as text, which `parse_json` reads.
  if (mine && type === "json") return `CASE WHEN ${mine} THEN json_to_string(${ident(column)}) END AS ${ident(column)}`;
  if (mine) return `CASE WHEN ${mine} THEN ${ident(column)} END AS ${ident(column)}`;
  return null;
}

/**
 * Rewrites `sql` for a non-owner reader against DuckDB's three Iceberg telemetry views (`opentelemetry_traces`,
 * `opentelemetry_logs`, `opentelemetry_metrics`), shadowing each referenced table with a scoped CTE carrying `nonce`.
 */
export function duckdbQuery(sql: string, apps: readonly string[], me: string | null, nonce: string): string {
  const named = sql.toLowerCase();
  const appFilter = apps.length > 0 ? `one_app IN (${apps.map(literal).join(", ")})` : null;
  const mine = me ? `one_for = ${literal(me)}` : null;
  const rows = [appFilter, mine].filter((r): r is string => !!r).join(" OR ") || "false";
  const redact = (col: string) => `regexp_replace(${col}, 'users/[^/ "'']+', 'users/…', 'g') AS ${col}`;
  const own = (col: string) => (mine ? `CASE WHEN ${mine} THEN ${col} END AS ${col}` : `NULL AS ${col}`);
  const views: string[] = [];
  if (named.includes("opentelemetry_traces")) {
    views.push(
      `opentelemetry_traces AS (SELECT timestamp, timestamp_end, duration_nano, trace_id, span_id, parent_span_id, span_kind, ` +
        `${redact("span_name")}, span_status_code, ${redact("span_status_message")}, service_name, ${own("host_name")}, ` +
        `service_version, os_type, one_app, one_tool, one_outcome, ${own("one_for")}, ${own("one_device")}, ${own("one_server")}, ` +
        `http_status_code, ${own("span_attributes")}, ${own("resource_attributes")}, ${own("span_events")} ` +
        `FROM main.opentelemetry_traces WHERE (${rows}) AND ${literal(nonce)} = ${literal(nonce)})`,
    );
  }
  if (named.includes("opentelemetry_logs")) {
    views.push(
      `opentelemetry_logs AS (SELECT timestamp, observed_timestamp, trace_id, span_id, severity_number, severity_text, ` +
        `${redact("body")}, event_name, service_name, ${own("host_name")}, one_app, ${own("one_for")}, ${own("one_device")}, ` +
        `${own("log_attributes")}, ${own("resource_attributes")} ` +
        `FROM main.opentelemetry_logs WHERE (${rows}) AND ${literal(nonce)} = ${literal(nonce)})`,
    );
  }
  if (named.includes("opentelemetry_metrics")) {
    views.push(
      `opentelemetry_metrics AS (SELECT timestamp, metric_name, value, le, service_name, ${own("host_name")}, ` +
        `one_app, one_tool, one_outcome, ${own("one_for")}, ${own("one_device")}, ${own("attributes")} ` +
        `FROM main.opentelemetry_metrics WHERE (${rows}) AND ${literal(nonce)} = ${literal(nonce)})`,
    );
  }
  if (!views.length) return sql;
  return /^\s*with\s/i.test(sql) ? `WITH ${views.join(", ")}, ${sql.replace(/^\s*with\s/i, "")}` : `WITH ${views.join(", ")} ${sql}`;
}

/**
 * Refuses a DuckDB query whose `EXPLAIN (FORMAT JSON)` plan contains any scan (`ICEBERG_SCAN`, `READ_PARQUET`, `SEQ_SCAN`,
 * or table function) not guarded by a filter carrying `nonce`.
 */
export function checkDuckdb(planJson: string, nonce: string) {
  let nodes: unknown;
  try {
    nodes = JSON.parse(planJson);
  } catch {
    throw new RefusedError("DuckDB didn't plan that as one query");
  }
  const checkNode = (node: unknown, guarded: boolean) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) checkNode(item, guarded);
      return;
    }
    const obj = node as Record<string, unknown>;
    const name = String(obj.name ?? obj.operator_name ?? "").toUpperCase();
    const extra = JSON.stringify(obj.extra_info ?? "");
    const nowGuarded = guarded || (name.includes("FILTER") && extra.includes(nonce));
    const isScan = name.includes("SCAN") || name.includes("ICEBERG") || name.includes("PARQUET") || name.includes("CSV") || name.includes("JSON");
    if (isScan && !nowGuarded) {
      throw new RefusedError(
        "You may only read opentelemetry_traces, opentelemetry_logs, and opentelemetry_metrics by those names for the apps you see",
      );
    }
    if (obj.children) checkNode(obj.children, nowGuarded);
  };
  checkNode(nodes, false);
}
