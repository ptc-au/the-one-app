---
name: greptimedb
description: Read when someone asks what's failing, slow or broken in their network, how long something took, what AI cost, or to read a trace; and before looking into a bug or a slow tool.
metadata:
  title: "GreptimeDB"
  subtitle: "The network's telemetry, in SQL"
  about: "Keeps what your network's servers, apps and devices did, how long it took and how it ended, for 14 days, for agents to ask in SQL. It keeps names and timings, never what anyone wrote."
  category: Developer tools
---

The network's telemetry is in GreptimeDB, on the one server its service runs on (`GreptimeDB.Server`, installed with
`install_service`), with its data in a bucket of its own: the network's Vault item "GreptimeDB bucket", switched on
for greptimedb, with the bucket's S3 address (`bucket`, `https://<account>.r2.cloudflarestorage.com/<name>`) and an
`access_key_id` and `secret_access_key` for that bucket alone. Until it's there, `services` says GreptimeDB lacks it. Every server sends what its OpenTelemetry SDK gathered once a minute, each device what it gathered
of itself (stamped `one.device` and `one.for`, as its request proved), and the edge a span for each request it handled,
a minute at a time, even one that never reached a server. It's kept 14 days. It holds names, sizes, durations and
outcomes, never what anyone wrote, was given or answered. Nothing of it is open outside that machine: it's read
through the tool `sql`. The network's owners read all of it. Anyone else in the network reads how the apps they see
are doing, and who did something only where it was them:

- `opentelemetry_traces` and `opentelemetry_logs`, only the rows of those apps or about them, and the metric tables
  that have `one_app`, by those names (not `public.<name>`). Any other table is refused.
- In someone else's rows, what says who (`one.for`, a device, a machine's name, the logs' `log_attributes` and
  `resource_attributes`) is empty (in their own, the logs' are JSON text, which `parse_json` reads), and `users/<name>` in text is `users/…`. The logs have `"log_attributes.one.app"`
  for which app a row is of.
- One `SELECT` (or `WITH`) at a time, besides `SHOW TABLES` and `DESC`.

The server makes that so, not the caller: their query runs behind views of those tables, and GreptimeDB's own plan of it
must read nothing else (`GreptimeDB.Scope`).

    one greptimedb sql --sql "SELECT count(*) FROM opentelemetry_traces"

`ptc greptimedb sql` for PTC's network. The answer is `results`, one per statement, each `columns` and `rows`, and
`took_ms`. It's GreptimeDB's SQL (DataFusion's, MySQL-like): `now() - INTERVAL '6 hours'`, `date_bin(INTERVAL '1 hour',
timestamp)`, `approx_percentile_cont(x, 0.95)`, `json_get_string(json, 'path')`. `SHOW TABLES` and `DESC <table>` say
what's there.

## Tables

- `opentelemetry_traces`: a span a row. `timestamp` (its start, nanoseconds), `duration_nano`, `trace_id`, `span_id`,
  `parent_span_id`, `span_name`, `span_kind`, `span_status_code` (`STATUS_CODE_ERROR` where it failed),
  `span_status_message`, `service_name` (`one-server`, `one-edge`, a client's), `span_events` (JSON: each `name`,
  `time`, `attributes`), and a column for each attribute, quoted: `"span_attributes.one.app"`,
  `"span_attributes.one.tool"`, `"span_attributes.one.outcome"` (`ok`, `error`, `refused`: a refused call is the
  caller's mistake, not an error), `"resource_attributes.host.name"` (the server's machine, or `edge`),
  `"resource_attributes.one.device"`.
  A tool call is a span `<app> <tool>`; the edge's are `<method> <route>` (`POST /mcp`), and `network unreachable`
  while no server answered it. A call one server passed to another is one trace.
- `opentelemetry_logs`: warnings, errors and crashes, and records (`record`): `timestamp`, `severity_number` (13 a
  warning, 17 an error, as OpenTelemetry numbers them), `severity_text`, `body`,
  `log_attributes` (JSON), `resource_attributes` (JSON), `trace_id`.
- A table per metric, as Prometheus names them: a histogram is `<name>_bucket` (with `le`), `_count` and `_sum`, its
  attributes and every resource attribute label columns (`one_app`, `one_tool`, `host_name`), `greptime_timestamp`
  and `greptime_value`, each a minute's change. `one_tool_duration_milliseconds` (how long each tool took),
  `one_database_lease_moves_total`, `gen_ai_client_token_usage` (`gen_ai_token_type` `input` or `output`, by
  `gen_ai_request_model`) and `gen_ai_client_cost` (US dollars, where the endpoint says, as OpenRouter does).
  `greptimedb_memory_bytes` and `greptimedb_disk_bytes` are GreptimeDB's own resident memory and data on disk, measured
  each minute. `SHOW TABLES` lists them: a metric's table is made the first time it's sent, so one nothing has
  recorded yet (`gen_ai_client_*` until an app records what AI used) isn't there.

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
    WHERE "span_attributes.one.tool" IS NOT NULL AND timestamp > now() - INTERVAL '1 day'
    GROUP BY span_name ORDER BY p95_ms DESC LIMIT 20

One trace, every span of it in order, across servers, devices and the edge:

    SELECT timestamp, duration_nano / 1e6 AS ms, "resource_attributes.host.name" AS host, span_name,
      span_status_message, span_id, parent_span_id
    FROM opentelemetry_traces WHERE trace_id = '<id>' ORDER BY timestamp

A metric over time, calls of one tool an hour:

    SELECT date_bin(INTERVAL '1 hour', greptime_timestamp) AS hour, sum(greptime_value) AS calls
    FROM one_tool_duration_milliseconds_count
    WHERE one_app = 'backups' AND one_tool = 'now' AND greptime_timestamp > now() - INTERVAL '2 days'
    GROUP BY hour ORDER BY hour

What AI used and cost, per model per day:

    SELECT date_bin(INTERVAL '1 day', greptime_timestamp) AS day, gen_ai_request_model, gen_ai_token_type,
      sum(greptime_value) AS tokens
    FROM gen_ai_client_token_usage_sum WHERE greptime_timestamp > now() - INTERVAL '7 days'
    GROUP BY day, gen_ai_request_model, gen_ai_token_type ORDER BY day DESC

    SELECT date_bin(INTERVAL '1 day', greptime_timestamp) AS day, gen_ai_request_model, sum(greptime_value) AS usd
    FROM gen_ai_client_cost_sum GROUP BY day, gen_ai_request_model ORDER BY day DESC

## Recording

An app that runs in the server's VM records with OpenTelemetry's API, as any Elixir library does
(`OpenTelemetry.Tracer`, `OpenTelemetryAPIExperimental.Histogram`, `Logger` for warnings and errors, and
`Logger.info(name, record?: true, attributes: %{...})` for a record), and the server's SDK exports it with the rest. An
untrusted app, in a VM of its own, uses `record`: `OneCore.Call.tool(call, "greptimedb", "record", %{"records" =>
records})`. Each record has a `name`, in OpenTelemetry's dotted lowercase and following its conventions where it has
some (`gen_ai.client.token.usage`), and `attributes`: names, sizes and outcomes, never what anyone wrote, was given or
answered, and never a secret. With a `value` it's a number, a histogram's by its name and attributes; with `took`, in
milliseconds, it's something that ended now, a span under the call, with an `error` if it failed; and otherwise a log
line of the call, an error if it has one.
