---
name: greptimedb
description: Read when someone asks what's failing, slow or broken in their network, how long something took, what AI cost, or to read a trace; and before looking into a bug or a slow tool.
metadata:
  title: "GreptimeDB"
  subtitle: "The network's telemetry, in SQL"
  about: "Keeps what your network's servers, apps and devices did, how long it took and how it ended, for 14 days, for agents to ask in SQL. It keeps names and timings, never what anyone wrote."
  category: Developer tools
---

The network's telemetry flows from its servers, clients and the edge, as OTLP, into GreptimeDB: a container of this
app that runs beside the network's active server (`server/image/`). The runtime holds each batch a minute, writes it
there while its server is the active one, and has the alert rules evaluated on it. It sleeps with its server, so a
network asleep takes no telemetry until a call wakes it. Queries read what it wrote a minute or two ago, and it keeps
14 days (the database `public`'s `ttl`).

    one greptimedb sql --sql "SELECT count(*) FROM opentelemetry_traces"

`ptc greptimedb sql` for PTC's network. The answer is `results`, one per statement, each `columns` and `rows`, and
`took_ms`. Queries run in GreptimeDB's SQL (DataFusion): a time bucket is `date_bin(INTERVAL '1 hour', timestamp)`, a
percentile `approx_percentile_cont(x, 0.95)`, a time in seconds `to_unixtime(timestamp)`, and a log's attribute
`json_get_string(log_attributes, '["event.name"]')`. Non-owners read `opentelemetry_traces`, `opentelemetry_logs` and
the metric tables by those names (`scope.ts`), only the rows of the apps they see or about them, with `users/<name>`
redacted to `users/…`.

## Tables

- `opentelemetry_traces`: a span a row. `timestamp`, `timestamp_end`, `duration_nano`, `trace_id`, `span_id`,
  `parent_span_id`, `span_kind`, `span_name`, `span_status_code`, `span_status_message`, `service_name`, and each span's
  and each resource's attribute as a column of its own: `"span_attributes.one.tool"`, `"span_attributes.one.app"`,
  `"span_attributes.one.outcome"`, `"span_attributes.http.response.status_code"`, `"resource_attributes.host.name"`,
  `"resource_attributes.service.version"`. `span_events` and `span_links` are JSON.
- `opentelemetry_logs`: `timestamp`, `observed_timestamp`, `trace_id`, `span_id`, `severity_number`, `severity_text`,
  `body`, `event_name`, `service_name`, and `log_attributes` and `resource_attributes`, JSON, whose keys are read with
  `json_get_string(log_attributes, '["one.app"]')`.
- One table per metric, named for it with `.` and `-` as `_`: `one_relay_devices`, `one_tool_duration_milliseconds_count`.
  Each has `greptime_timestamp`, `greptime_value`, `le` for a histogram's buckets, and its resource attributes as columns
  (`host_name`, `one_app`, `one_tool`, `one_outcome`, `one_for`, `one_device`).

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

A server's memory over a day, by the hour, in MB:

    SELECT date_bin(INTERVAL '1 hour', greptime_timestamp) AS hour, host_name, max(greptime_value) / 1e6 AS mb
    FROM process_runtime_beam_memory_usage_bytes
    WHERE process_runtime_beam_memory_type = 'total' AND greptime_timestamp > now() - INTERVAL '1 day'
    GROUP BY hour, host_name ORDER BY hour

Whether a server was short of CPU, by the busiest minute of each hour (schedulers' share, and the machine's load):

    SELECT date_bin(INTERVAL '1 hour', greptime_timestamp) AS hour, host_name, max(greptime_value) AS busiest
    FROM process_runtime_beam_scheduler_utilization_ratio
    WHERE greptime_timestamp > now() - INTERVAL '1 day' GROUP BY hour, host_name ORDER BY hour

Database take-overs, each with how long it took to catch up from the bucket, and why it moved (the counter says why):

    SELECT timestamp, "resource_attributes.host.name" AS server, "span_attributes.one.app" AS app,
      duration_nano / 1e6 AS catch_up_ms, "span_attributes.one.outcome" AS outcome
    FROM opentelemetry_traces WHERE span_name = 'database catch up' AND timestamp > now() - INTERVAL '1 day'
    ORDER BY catch_up_ms DESC LIMIT 20

    SELECT one_app, one_reason, sum(greptime_value) AS moves FROM one_database_lease_moves_total
    WHERE greptime_timestamp > now() - INTERVAL '1 day' GROUP BY one_app, one_reason ORDER BY moves DESC

Every request the servers sent to the edge, the bucket and other sites, by host, and how long each took on average, over
a day (a request that failed has `error_type`, and a status of 500 or more is the other side's failing):

    SELECT server_address AS host, http_request_method AS method, sum(greptime_value) AS requests
    FROM http_client_request_duration_seconds_count WHERE greptime_timestamp > now() - INTERVAL '1 day'
    GROUP BY host, method ORDER BY requests DESC LIMIT 20

    SELECT server_address AS host, sum(greptime_value) / (SELECT sum(greptime_value) FROM http_client_request_duration_seconds_count
      WHERE greptime_timestamp > now() - INTERVAL '1 day' AND server_address = s.server_address) AS avg_seconds
    FROM http_client_request_duration_seconds_sum s WHERE greptime_timestamp > now() - INTERVAL '1 day' GROUP BY server_address

The ones a call made, slowest first, with the call:

    SELECT "span_attributes.server.address" AS host, span_name AS method, duration_nano / 1e6 AS ms, trace_id
    FROM opentelemetry_traces WHERE span_kind = 'SPAN_KIND_CLIENT' AND "span_attributes.server.address" IS NOT NULL
      AND timestamp > now() - INTERVAL '1 day' ORDER BY ms DESC LIMIT 20

Which apps are slow to answer hooks, and which didn't:

    SELECT "span_attributes.one.app" AS app, "span_attributes.one.hook" AS hook, count(*) AS runs,
      approx_percentile_cont(duration_nano, 0.95) / 1e6 AS p95_ms,
      count(*) FILTER (WHERE span_status_message = 'timeout') AS timed_out
    FROM opentelemetry_traces WHERE span_name LIKE 'hook %' AND timestamp > now() - INTERVAL '1 day'
    GROUP BY app, hook ORDER BY p95_ms DESC LIMIT 20

When and where each app's version started (a restart, an update, a deploy), newest first:

    SELECT timestamp, json_get_string(resource_attributes, '["host.name"]') AS server, log_attributes FROM opentelemetry_logs
    WHERE body LIKE '%: version %' AND timestamp > now() - INTERVAL '1 day' ORDER BY timestamp DESC LIMIT 20

How much telemetry costs, in rows a minute:

    SELECT date_bin(INTERVAL '1 hour', timestamp) AS hour, count(*) / 60.0 AS spans_a_minute
    FROM opentelemetry_traces WHERE timestamp > now() - INTERVAL '1 day' GROUP BY hour ORDER BY hour

What AI used and cost, per model per day:

    SELECT date_bin(INTERVAL '1 day', greptime_timestamp) AS day, gen_ai_request_model, gen_ai_token_type,
      sum(greptime_value) AS tokens
    FROM gen_ai_client_token_usage_sum WHERE greptime_timestamp > now() - INTERVAL '7 days'
    GROUP BY day, gen_ai_request_model, gen_ai_token_type ORDER BY day DESC

    SELECT date_bin(INTERVAL '1 day', greptime_timestamp) AS day, gen_ai_request_model, sum(greptime_value) AS usd
    FROM gen_ai_client_cost_sum GROUP BY day, gen_ai_request_model ORDER BY day DESC

## Alerts

Alert rules work as Prometheus's do: a rule (`set_alert_rule`) is one SELECT whose rows are what's wrong now, the
threshold in the query, each row an alert by its columns but `value` and `detail` (keep those to names, never a time or a
count; `detail` is text the judge and the event carry, as what the last error said). The server running GreptimeDB
runs every rule each minute (`evaluate` runs them once). A row that has shown for `for` seconds is a candidate, which is judged once per
incident (an alert is its rule and its labels, so another host's or kind's is another alert): a decision model (Jev, through AI Gateway's `decisions`)
answers narrow yes/no questions about it (a crash loop? backups? a build or release? one user's own?) and code combines
the probabilities (`alert_candidates` keeps each answer; `alert_judge` says the model, `set_alert_judge`
changes it). A candidate that began just after a server or device took a build waits until the release has settled and
its value has stopped rising, and is judged only if its row still shows: what a release cuts stops by itself, and a
cut call that stops rising is quiet, so you needn't write that into a rule.
One worth sending is the event `greptimedb.alert_firing`, with the judge's `kind` and one-line `reason`, and once its row
has been gone `keep_firing_for` seconds, `greptimedb.alert_resolved`; one that isn't stays quiet until it's over. A
network with no AI key the judge can use sends every candidate, saying so in its reason. So write rules that find
candidates broadly and cheaply, and leave the judging to the judge: put what's normal in the rule's description.

    one greptimedb alert_rules                      every rule, its alerts now, and why its query last failed
    one greptimedb alert_candidates --hours 24      every candidate and its verdict, kept 30 days, to tune rules by
    one events subscribe --name greptimedb.alert_firing --name greptimedb.alert_resolved \
      --url-from <file> --secret-from <file>        a webhook sent each one, as Standard Webhooks says
    one events subscribe --device --name greptimedb.alert_firing --name greptimedb.alert_resolved \
      --url-from <file>                             wakes an agent on this computer instead (Agent Board's skill says how)

Where no server answers, the edge answers a device's poll for these two events itself, with the alerts it raised (`network down`, `telemetry not arriving`): a device hears them while the network is down, and a webhook is sent them too.

## Sampling

Everything is kept: every span, metric and log line a server or client gathers. A span, with its metrics and logs, costs
about 500 bytes on disk, and PTC's servers make 125 to 250 spans a minute (60 to 180 MB a day, so 1 to 2.5 GB over the
14 days kept), which its bucket holds, so nothing is sampled. When the rows a minute (the question above) say
that costs too much, each server's SDK takes OpenTelemetry's standard sampler
settings from its environment, the same on every server of a network, so the rate is the network's:
`OTEL_TRACES_SAMPLER=parentbased_traceidratio` and `OTEL_TRACES_SAMPLER_ARG=0.25` keeps a quarter of traces, whole, and
follows the decision of a caller's trace (`traceparent`), so a trace from a client or another server is kept or dropped
as one. That is head sampling, which decides before a span ends, so it can't keep every error and slow span: tail
sampling does, in an OpenTelemetry Collector, which this network doesn't run. Metrics aren't sampled: a tool's duration
histogram counts every call, so rates and percentiles stay exact when traces are thinned.

## Recording

An app records with `env.TELEMETRY.record(records)`, through the runtime's OpenTelemetry SDK, which exports it with
the rest. Each record has a `name`, in OpenTelemetry's dotted lowercase and following its conventions where it has
some (`gen_ai.client.token.usage`), and `attributes`: names, sizes and outcomes, never what anyone wrote, was given or
answered, and never a secret. With a `value` it's a number, a histogram's by its name and attributes; with `took`, in
milliseconds, it's something that ended now, a span under the call, with an `error` if it failed; and otherwise a log
line of the call, an error if it has one.
