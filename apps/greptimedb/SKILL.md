---
name: greptimedb
description: Read when someone asks what's failing, slow or broken in their network, how long something took, what AI cost, or to read a trace; and before looking into a bug or a slow tool.
metadata:
  title: "Telemetry"
  subtitle: "The network's telemetry, in SQL"
  about: "Keeps what your network's servers, apps and devices did, how long it took and how it ended, in R2 Iceberg tables queried via Cloudflare Basin SQL. It keeps names and timings, never what anyone wrote."
  category: Developer tools
---

The network's telemetry flows from the edge (Logpush), clients and servers through Cloudflare Basin Pipelines into
Apache Iceberg tables in the network's R2 bucket (`telemetry.opentelemetry_traces`, `telemetry.opentelemetry_logs`,
`telemetry.opentelemetry_metrics`), partitioned by `hour(timestamp)` with a 60-second pipeline roll (~90 s end-to-end
visibility). Queries run via Cloudflare Basin SQL on Workers, and alert rules evaluate in a Durable Object alarm on each
rule's window cadence — no server or GreptimeDB container is needed.

    one greptimedb sql --sql "SELECT count(*) FROM opentelemetry_traces WHERE timestamp > now() - INTERVAL '1 hour'"

`ptc greptimedb sql` for PTC's network. The answer is `results`, one per statement, each `columns` and `rows`, plus
`took_ms`, `bytes_scanned`, and `files_scanned`. Queries run in Cloudflare Basin SQL (DataFusion, read-only, UTC
timestamps):

- **Always bound `timestamp`** (`WHERE timestamp > now() - INTERVAL '...'`) on every table reference and join so Basin
  SQL prunes to the matching hour partitions instead of scanning all history (Basin SQL bills by bytes scanned).

- Bare table names (`opentelemetry_traces`, `opentelemetry_logs`, `opentelemetry_metrics`) are automatically aliased to
  `telemetry.opentelemetry_*`.
- Time bucket: `date_bin(INTERVAL '1 hour', timestamp)` or `date_trunc('hour', timestamp)`.
- Percentile: `approx_percentile_cont(x, 0.95)`.
- Unix seconds: `to_unixtime(timestamp)`.
- JSON attribute lookup: `json_get_str(col, 'key')`, `json_get_int(col, 'key')`, `json_get_float(col, 'key')`,
  `json_get_bool(col, 'key')` (note: pass the plain key name `'event.name'`, **not** `'["event.name"]'`).
- Non-owners read `opentelemetry_traces`, `opentelemetry_logs` and `opentelemetry_metrics` by those names (`scope.ts`),
  only the rows of the apps they see or about them, with `users/<name>` redacted to `users/…`.

## Tables (what changed from GreptimeDB)

1. **`opentelemetry_traces`** (a span per row):
   - Top-level columns: `timestamp`, `timestamp_end`, `duration_nano`, `trace_id`, `span_id`, `parent_span_id`,
     `span_kind`, `span_name`, `span_status_code`, `span_status_message`, `service_name`, `host_name`,
     `service_version`, `os_type`, `one_app`, `one_tool`, `one_outcome`, `one_for`, `one_device`, `one_server`,
     `http_status_code`.
   - JSON columns: `span_attributes`, `resource_attributes`, `span_events`. Read extra attributes with
     `json_get_str(span_attributes, 'server.address')`, `json_get_str(span_attributes, 'one.hook')`, etc.
   - Replaces GreptimeDB's dotted columns like `"span_attributes.one.app"` → `one_app`,
     `"resource_attributes.host.name"` → `host_name`, `"resource_attributes.service.version"` → `service_version`,
     `"span_attributes.http.response.status_code"` → `http_status_code`.
2. **`opentelemetry_logs`**:
   - Top-level columns: `timestamp`, `observed_timestamp`, `trace_id`, `span_id`, `severity_number`, `severity_text`,
     `body`, `event_name`, `service_name`, `host_name`, `one_app`, `one_for`, `one_device`.
   - JSON columns: `log_attributes`, `resource_attributes`. Read extra keys with
     `json_get_str(log_attributes, 'one.destination')`, `json_get_int(log_attributes, 'one.backup.blobs')`.
3. **`opentelemetry_metrics`** (one unified table instead of one table per metric):
   - Columns: `timestamp`, `metric_name`, `value`, `le` (histogram bucket upper bound, or NULL), `service_name`,
     `host_name`, `one_app`, `one_tool`, `one_outcome`, `one_for`, `one_device`, `attributes` (JSON).
   - Filter by `metric_name`, e.g. `WHERE metric_name = 'one_relay_devices'` (emitted once a minute by the edge's
     `Presence` DO) or `WHERE metric_name = 'mcp_client_operation_duration_bucket'`.
   - Replaces `greptime_timestamp` → `timestamp` and `greptime_value` → `value`.

## Questions

Errors in the last 6 hours, each kind once, with the newest trace:

    SELECT span_name, span_status_message, count(*) AS times, max(timestamp) AS last, max(trace_id) AS a_trace
    FROM opentelemetry_traces
    WHERE span_status_code = 'STATUS_CODE_ERROR' AND timestamp > now() - INTERVAL '6 hours'
    GROUP BY span_name, span_status_message ORDER BY times DESC LIMIT 20

    SELECT severity_text, body, count(*) AS times FROM opentelemetry_logs
    WHERE severity_number >= 13 AND timestamp > now() - INTERVAL '6 hours'
    GROUP BY severity_text, body ORDER BY times DESC LIMIT 20

The slowest tools over a day, by their 95th percentile in milliseconds:

    SELECT span_name, count(*) AS calls, approx_percentile_cont(duration_nano, 0.95) / 1e6 AS p95_ms
    FROM opentelemetry_traces
    WHERE one_tool IS NOT NULL AND timestamp > now() - INTERVAL '1 day'
    GROUP BY span_name ORDER BY p95_ms DESC LIMIT 20

One trace, every span of it in order, across servers, devices and the edge:

    SELECT timestamp, duration_nano / 1e6 AS ms, host_name AS host, span_name,
      span_status_message, span_id, parent_span_id
    FROM opentelemetry_traces
    WHERE trace_id = '<id>' AND timestamp > now() - INTERVAL '1 day'
    ORDER BY timestamp

Connected devices over the last hour (emitted each minute by the edge):

    SELECT date_bin(INTERVAL '1 minute', timestamp) AS minute, max(value) AS devices
    FROM opentelemetry_metrics
    WHERE metric_name = 'one_relay_devices' AND timestamp > now() - INTERVAL '1 hour'
    GROUP BY minute ORDER BY minute

Client call latency over a day (histogram buckets):

    SELECT date_bin(INTERVAL '1 hour', timestamp) AS hour, sum(value) AS calls
    FROM opentelemetry_metrics
    WHERE metric_name = 'mcp_client_operation_duration_count' AND timestamp > now() - INTERVAL '1 day'
    GROUP BY hour ORDER BY hour

Outbound HTTP calls a call made, slowest first, with the trace:

    SELECT json_get_str(span_attributes, 'server.address') AS host, span_name AS method, duration_nano / 1e6 AS ms, trace_id
    FROM opentelemetry_traces
    WHERE span_kind = 'SPAN_KIND_CLIENT' AND json_get_str(span_attributes, 'server.address') IS NOT NULL
      AND timestamp > now() - INTERVAL '1 day'
    ORDER BY ms DESC LIMIT 20

Which apps are slow to answer hooks, and which timed out:

    SELECT one_app AS app, json_get_str(span_attributes, 'one.hook') AS hook, count(*) AS runs,
      approx_percentile_cont(duration_nano, 0.95) / 1e6 AS p95_ms,
      count(*) FILTER (WHERE span_status_message = 'timeout') AS timed_out
    FROM opentelemetry_traces WHERE span_name LIKE 'hook %' AND timestamp > now() - INTERVAL '1 day'
    GROUP BY app, hook ORDER BY p95_ms DESC LIMIT 20

How much telemetry is landing, in spans a minute:

    SELECT date_bin(INTERVAL '1 hour', timestamp) AS hour, count(*) / 60.0 AS spans_a_minute
    FROM opentelemetry_traces WHERE timestamp > now() - INTERVAL '1 day' GROUP BY hour ORDER BY hour

What AI used and cost, per model per day:

    SELECT date_bin(INTERVAL '1 day', timestamp) AS day,
      json_get_str(attributes, 'gen_ai.request.model') AS model,
      json_get_str(attributes, 'gen_ai.token.type') AS token_type,
      sum(value) AS tokens
    FROM opentelemetry_metrics
    WHERE metric_name = 'gen_ai_client_token_usage_sum' AND timestamp > now() - INTERVAL '7 days'
    GROUP BY day, model, token_type ORDER BY day DESC

## Alerts

Alert rules work as Prometheus's do: a rule (`set_alert_rule`) is one Basin SQL `SELECT` whose rows are what's wrong
now, the threshold in the query, each row an alert by its columns other than `value` and `detail` (keep labels to
names, never a time or a count; `detail` is text the judge and the event carry).

**For rule authors (changes from GreptimeDB):**
- Rules run in a Durable Object alarm on Workers (even while PTC's server is asleep), each evaluated on its window's
  cadence (`interval`, or derived from its smallest lookback `INTERVAL`: 5m / 15m / 30m / 60m; 60s while an alert is
  pending/judging). Always bound every table scan and join on `timestamp` and avoid referencing the same table CTE
  multiple times (DataFusion inlines CTEs, multiplying bytes scanned).
- Pipeline roll interval is 60 s (~90 s end-to-end), so a new incident shows up ~1.5–2.5 minutes after it starts.
- Use top-level columns (`host_name`, `one_app`, `one_for`, `one_outcome`, `http_status_code`, `service_version`,
  `event_name`) and `json_get_str(col, 'key')` / `json_get_int(col, 'key')` (plain key names, no `'["..."]'`).
- Metrics all live in `opentelemetry_metrics` filtered by `metric_name = '...'` with `timestamp`, `value`, `le`.
- `NOT IN` on nullable columns is unsupported in Basin SQL — use `NOT EXISTS` or `coalesce(...)`.

A row that has shown for `for` seconds is a candidate, judged once per incident by a decision model through AI Gateway's
`decisions` (`alert_candidates` keeps every answer; `alert_judge` / `set_alert_judge` control the model). Candidates
that began right after a release wait until the release settles and the value stops rising. One worth sending emits
`greptimedb.alert_firing`, and once gone `keep_firing_for` seconds, `greptimedb.alert_resolved`.

    one greptimedb alert_rules                      every rule, its alerts now, and why its query last failed
    one greptimedb alert_candidates --hours 24      every candidate and its verdict, kept 30 days, to tune rules by
    one events subscribe --name greptimedb.alert_firing --name greptimedb.alert_resolved \
      --url-from <file> --secret-from <file>        a webhook sent each one, as Standard Webhooks says
    one events subscribe --device --name greptimedb.alert_firing --name greptimedb.alert_resolved \
      --url-from <file>                             wakes an agent on this computer instead (Agent Board's skill says how)

Where no server answers, the edge answers a device's poll for these two events itself, with both its own alerts
(`network down`, `telemetry not arriving`) and Workers-evaluated alerts.

## Recording

An app records with `env.TELEMETRY.record(records)` (sent to Basin Pipelines directly on Workers, or via `/telemetry/ingest`
from a server). Each record has a `name` (OpenTelemetry dotted lowercase) and `attributes` (names, sizes and outcomes
only, never user content or secrets): with `value` it's a metric point, with `took` (ms) it's a span, otherwise a log line.
