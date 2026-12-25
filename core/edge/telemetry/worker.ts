// Telemetry edge Worker (`network-telemetry`):
// 1. Ingests Cloudflare Logpush (`POST /telemetry`) for all edge Workers, turns each request/log/exception into
//    structured rows and sends them to Basin Pipelines (`ONE_TRACES`, `ONE_LOGS`). Tracks `network unreachable`
//    outages in its `Batch` Durable Object and emits an outage span when servers return.
// 2. Ingests server batches (`POST /telemetry/ingest`, signed by a network server) and internal edge/client batches
//    (`POST /telemetry/client`, header `one-internal-telemetry: 1`), decoding OTLP protobuf when needed (`otlp.ts`)
//    and forwarding to Basin Pipelines (`ONE_TRACES`, `ONE_LOGS`, `ONE_METRICS`).
// 3. Runs read-only SQL queries against the network's Iceberg telemetry tables via Cloudflare Basin SQL
//    (`POST /telemetry/query`, header `one-internal-telemetry: 1`).
import { DurableObject, env } from "cloudflare:workers";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { ROOT_CONTEXT, SeverityNumber, SpanKind, SpanStatusCode, trace, type Context } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor, type ReadableLogRecord } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type IdGenerator, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { verifiedKey } from "../../../core/edge/ask.ts";
import { decodeOtlp } from "./otlp.ts";

interface PipelineStream {
  send(records: Record<string, unknown>[]): Promise<void>;
}

export interface PipelineBatch {
  traces?: Record<string, unknown>[];
  logs?: Record<string, unknown>[];
  metrics?: Record<string, unknown>[];
}

declare global {
  namespace Cloudflare {
    interface Env {
      BATCH: DurableObjectNamespace<Batch>;
      NETWORK?: { servers(): Promise<string[]> };
      ONE_TRACES?: PipelineStream;
      ONE_LOGS?: PipelineStream;
      ONE_METRICS?: PipelineStream;
      /** What Logpush shows to say a request is its own (`core/edge/deployer/deploy.ts`). */
      LOGPUSH_SECRET: string;
      /** Cloudflare account id and R2 bucket holding the Iceberg telemetry tables, for Basin SQL queries. */
      ACCOUNT_ID?: string;
      TELEMETRY_BUCKET?: string;
      /** Read-only Cloudflare token with Workers R2 SQL Read + R2 Data Catalog Read + R2 Storage Read. */
      BASIN_SQL_TOKEN?: string;
    }
  }
}

/** What a Worker says of a request, in a line `{"telemetry": …}` of its log. */
interface LogLine {
  traceparent?: string;
  parent?: string;
  attributes?: Record<string, string | number | boolean>;
  error?: string;
  /** The stack of an error that's about to be thrown again (`core/edge/ask.ts`'s `failing`). */
  stack?: string;
  start?: number;
  end?: number;
  name?: string;
  events?: { name: string; time: number; attributes?: Record<string, string | number | boolean> }[];
}

/** What Logpush says of one Worker's event (`workers_trace_events`). */
interface Pushed {
  Event?: { Request?: { URL: string; Method: string }; Response?: { Status: number }; RPCMethod?: string } & Record<string, unknown>;
  EventTimestampMs?: number;
  EventType?: string;
  /** An uncaught exception, which Logpush reports by its name, message and time: a stack is the Worker's own to log. */
  Exceptions?: { Name: string; Message: string; TimestampMs: number }[];
  Logs?: { Level: string; Message: unknown[]; TimestampMs: number }[];
  Outcome?: string;
  ScriptName?: string;
  Entrypoint?: string;
  WallTimeMs?: number;
}

const ROUTINE = /^\/(ping|relay|telemetry)$|\.[a-z0-9]+$/;

interface Reach {
  start: number;
  end: number;
  error?: string;
}

const route = (path: string) => path.replace(/^\/(link|apps)\/.*/, "/$1/*");

const next: { trace?: string; span?: string } = {};
const random: IdGenerator = {
  generateTraceId: () => bytesToHex(randomBytes(16)),
  generateSpanId: () => bytesToHex(randomBytes(8)),
};
const ids: IdGenerator = {
  generateTraceId: () => next.trace ?? random.generateTraceId(),
  generateSpanId: () => next.span ?? random.generateSpanId(),
};

const resource = resourceFromAttributes({ "service.name": "one-edge", "host.name": "edge" });
const exported = new InMemorySpanExporter();
const tracer = new TracerProvider({
  resource,
  idGenerator: ids,
  spanProcessors: [new SimpleSpanProcessor({ exporter: exported })],
}).getTracer("telemetry");
const logged = new InMemoryLogRecordExporter();
const logger = new LoggerProvider({ resource, processors: [new SimpleLogRecordProcessor({ exporter: logged })] }).getLogger("telemetry");
const severity = { error: SeverityNumber.ERROR, warn: SeverityNumber.WARN } as Record<string, SeverityNumber | undefined>;
const propagator = new W3CTraceContextPropagator();
const getter = { get: (carrier: Record<string, string>, key: string) => carrier[key], keys: (carrier: Record<string, string>) => Object.keys(carrier) };
const under = (traceparent?: string): Context => (traceparent ? propagator.extract(ROOT_CONTEXT, { traceparent }, getter) : ROOT_CONTEXT);

function span(item: Pushed): Reach | undefined {
  const request = item.Event?.Request;
  const rpcMethod = item.Event?.RPCMethod;
  const worker = (item.ScriptName ?? "").replace(/^network-/, "");
  const path = request ? route(new URL(request.URL).pathname) : null;
  const status = item.Event?.Response?.Status;
  const lines = (item.Logs ?? []).map(({ Level, Message, TimestampMs }) => ({ level: Level, message: Message, timestamp: TimestampMs }));
  const thrown_all = (item.Exceptions ?? []).map(({ Name, Message, TimestampMs }) => ({ name: Name, message: Message, timestamp: TimestampMs }));
  const record: LogLine = {};
  const within: LogLine[] = [];
  const telemetry = (text: unknown): text is string => typeof text === "string" && text.startsWith('{"telemetry"');
  for (const text of lines.flatMap(({ message }) => message).filter(telemetry)) {
    let line: LogLine;
    try {
      line = JSON.parse(text).telemetry;
    } catch {
      continue;
    }
    if (line.name && line.traceparent && line.parent) within.push(line);
    else Object.assign(record, line, { attributes: { ...record.attributes, ...line.attributes }, events: [...(record.events ?? []), ...(line.events ?? [])] });
  }
  for (const line of within) {
    const own = trace.getSpanContext(under(line.traceparent));
    Object.assign(next, { trace: own?.traceId, span: own?.spanId });
    const step = tracer.startSpan(line.name!, { kind: SpanKind.INTERNAL, startTime: line.start, attributes: line.attributes }, under(line.parent));
    delete next.trace, delete next.span;
    for (const event of line.events ?? []) step.addEvent(event.name, event.attributes, event.time);
    if (line.error) step.setStatus({ code: SpanStatusCode.ERROR, message: line.error.slice(0, 1000) });
    step.end(line.end);
  }
  // Both open a WebSocket, whose request ends as `unknown` (the link opened every hour, 18 of 21 in 6 h), not as a failure.
  const upgraded = path === "/relay" || path === "/relay/link";
  // A deploy resets the Durable Objects on the code before it, and Workers records the call it ended as an exception:
  // it's what a release does (`durable.ts`), not a failure.
  const reset = thrown_all.length > 0 && thrown_all.every(({ message }) => message === "Durable Object reset because its code was updated.");
  const exceptions = (upgraded && item.Outcome === "loadShed") || reset ? [] : thrown_all;
  const thrown = exceptions[0];
  const error =
    record.error ||
    (thrown && `${thrown.name}: ${thrown.message}`) ||
    (!upgraded && !reset && item.Outcome !== "canceled" && item.Outcome !== "ok" && `It ended ${item.Outcome}`) ||
    (status !== undefined && status >= 500 && `It answered ${status}`) ||
    undefined;
  const kind = item.EventType;
  const name =
    record.name ??
    (request
      ? `${request.Method} ${path}`
      : rpcMethod
        ? [worker, rpcMethod].filter(Boolean).join(" ")
        : record.traceparent
          ? worker
          : error
            ? [worker, item.Entrypoint, kind].filter(Boolean).join(" ")
            : null);
  const durable = item.EventType === "alarm" || (!!item.Entrypoint && !!request);
  const routine = !record.name && !record.traceparent && (durable || (path ? ROUTINE.test(path) : rpcMethod !== "forward"));
  const now = Date.now();
  const start = Math.min(record.start ?? item.EventTimestampMs ?? now, now);
  const end = Math.min(record.end ?? start + (item.WallTimeMs ?? 0), now);
  const a = record.attributes ?? {};
  const reach: Reach | undefined =
    a["one.server_ready"] === true || (a["one.servers"] !== undefined && a["one.server"] !== undefined)
      ? { start, end }
      : a["one.servers"] !== undefined && record.error
        ? { start, end, error: record.error }
        : undefined;
  const attributes = {
    ...(worker && { "one.worker": worker }),
    ...(typeof a["one.app"] === "string" && { "one.app": a["one.app"] }),
    ...(typeof a["one.for"] === "string" && { "one.for": a["one.for"] }),
    ...(typeof a["one.device"] === "string" && { "one.device": a["one.device"] }),
  };
  const logs = (context: Context) => {
    for (const { timestamp, level, message } of lines.filter(({ message }) => !message.some(telemetry))) {
      const number = severity[level] ?? SeverityNumber.INFO;
      const body = message.map((part: unknown) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
      logger.emit({ timestamp, context, severityNumber: number, severityText: SeverityNumber[number], body: body.slice(0, 1000), attributes });
    }
    for (const { timestamp, name, message } of exceptions) {
      const body = `${name}: ${message}`.slice(0, 1000);
      logger.emit({
        timestamp,
        context,
        severityNumber: SeverityNumber.ERROR,
        severityText: "ERROR",
        body,
        attributes: { ...attributes, "exception.type": name, ...(record.stack && { "exception.stacktrace": record.stack }) },
      });
    }
  };
  if (!name || (!error && routine)) {
    logs(under(record.traceparent));
    return reach;
  }

  const own = trace.getSpanContext(under(record.traceparent));
  const parent = trace.getSpanContext(under(record.parent));
  Object.assign(next, { trace: own?.traceId, span: own?.spanId });
  const span = tracer.startSpan(
    name,
    {
      kind: SpanKind.SERVER,
      startTime: start,
      attributes: {
        ...(worker && { "one.worker": worker }),
        ...(item.Entrypoint && { "cloudflare.entrypoint": item.Entrypoint }),
        ...(kind && { "cloudflare.event_type": kind }),
        ...(item.Outcome && { "cloudflare.outcome": item.Outcome }),
        // Without a request, the event's own details are all that says which call this was.
        ...(!request && item.Event && { "cloudflare.event": JSON.stringify(item.Event).slice(0, 1000) }),
        ...(request && { "http.request.method": request.Method, "http.route": path! }),
        ...(status !== undefined && { "http.response.status_code": status }),
        ...record.attributes,
        ...(record.stack && { "exception.stacktrace": record.stack }),
      },
    },
    own && parent?.traceId === own.traceId ? under(record.parent) : ROOT_CONTEXT,
  );
  delete next.trace, delete next.span;
  for (const event of record.events ?? []) span.addEvent(event.name, event.attributes, event.time);
  if (error) span.setStatus({ code: SpanStatusCode.ERROR, message: error.slice(0, 1000) });
  span.end(end);
  logs(trace.setSpan(ROOT_CONTEXT, span));
  return reach;
}

const SPAN_KINDS = ["SPAN_KIND_INTERNAL", "SPAN_KIND_SERVER", "SPAN_KIND_CLIENT", "SPAN_KIND_PRODUCER", "SPAN_KIND_CONSUMER"] as const;
const STATUS_CODES = ["STATUS_CODE_UNSET", "STATUS_CODE_OK", "STATUS_CODE_ERROR"] as const;
const hrUs = ([s, ns]: [number, number]) => Math.round(s * 1_000_000 + ns / 1_000);
const hrNs = ([s, ns]: [number, number]) => Math.round(s * 1_000_000_000 + ns);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function spanRow(s: ReadableSpan): Record<string, unknown> {
  const ctx = s.spanContext();
  const a = s.attributes as Record<string, unknown>;
  const r = s.resource.attributes as Record<string, unknown>;
  const startUs = hrUs(s.startTime);
  const endUs = hrUs(s.endTime);
  const status = num(a["http.response.status_code"]);
  return {
    timestamp: startUs,
    timestamp_end: endUs,
    duration_nano: hrNs(s.duration),
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    parent_span_id: s.parentSpanContext?.spanId ?? "",
    span_kind: SPAN_KINDS[s.kind] ?? "SPAN_KIND_INTERNAL",
    span_name: s.name,
    span_status_code: STATUS_CODES[s.status.code] ?? "STATUS_CODE_UNSET",
    span_status_message: s.status.message ?? "",
    service_name: str(r["service.name"]) ?? "one-edge",
    host_name: str(r["host.name"]) ?? "edge",
    service_version: str(r["service.version"]) ?? null,
    os_type: str(r["os.type"]) ?? null,
    one_app: str(a["one.app"]) ?? null,
    one_tool: str(a["one.tool"]) ?? null,
    one_outcome: str(a["one.outcome"]) ?? null,
    one_for: str(a["one.for"]) ?? str(r["one.for"]) ?? null,
    one_device: str(a["one.device"]) ?? str(r["one.device"]) ?? null,
    one_server: str(a["one.server"]) ?? str(r["one.server"]) ?? null,
    http_status_code: status !== undefined ? Math.trunc(status) : null,
    span_attributes: a,
    resource_attributes: r,
    span_events: s.events.map((e) => ({ name: e.name, time: hrUs(e.time), attributes: e.attributes })),
  };
}

function logRow(l: ReadableLogRecord): Record<string, unknown> {
  const a = l.attributes as Record<string, unknown>;
  const r = l.resource.attributes as Record<string, unknown>;
  return {
    timestamp: hrUs(l.hrTime),
    observed_timestamp: hrUs(l.hrTimeObserved),
    trace_id: l.spanContext?.traceId ?? "",
    span_id: l.spanContext?.spanId ?? "",
    severity_number: l.severityNumber ?? 9,
    severity_text: l.severityText ?? "INFO",
    body: typeof l.body === "string" ? l.body : l.body != null ? JSON.stringify(l.body) : "",
    event_name: str(a["event.name"]) ?? null,
    service_name: str(r["service.name"]) ?? "one-edge",
    host_name: str(r["host.name"]) ?? "edge",
    one_app: str(a["one.app"]) ?? null,
    one_for: str(a["one.for"]) ?? str(r["one.for"]) ?? null,
    one_device: str(a["one.device"]) ?? str(r["one.device"]) ?? null,
    log_attributes: a,
    resource_attributes: r,
  };
}

async function sendToPipelines(batch: PipelineBatch): Promise<boolean> {
  const tasks: Promise<void>[] = [];
  if (batch.traces?.length && env.ONE_TRACES) tasks.push(env.ONE_TRACES.send(batch.traces));
  if (batch.logs?.length && env.ONE_LOGS) tasks.push(env.ONE_LOGS.send(batch.logs));
  if (batch.metrics?.length && env.ONE_METRICS) tasks.push(env.ONE_METRICS.send(batch.metrics));
  if (!tasks.length) return false;
  await Promise.all(tasks);
  return true;
}

function taken(): PipelineBatch {
  const spans = exported.getFinishedSpans();
  const records = logged.getFinishedLogRecords();
  exported.reset();
  logged.reset();
  return {
    traces: spans.length ? spans.map(spanRow) : undefined,
    logs: records.length ? records.map(logRow) : undefined,
  };
}

async function pushed(request: Request): Promise<boolean> {
  const [shown, expected] = [request.headers.get("authorization") ?? "", `Bearer ${env.LOGPUSH_SECRET}`].map((text) => new TextEncoder().encode(text));
  return shown.length === expected.length && crypto.subtle.timingSafeEqual(shown, expected);
}

const TELEMETRY_TABLES = ["opentelemetry_traces", "opentelemetry_logs", "opentelemetry_metrics"] as const;

/** Splits `;`-separated SQL statements while respecting single/double-quoted strings and `--` line comments. */
function splitStatements(sql: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (inComment) {
      if (ch === "\n") inComment = false;
    } else if (inSingle) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inSingle = false;
      }
    } else if (inDouble) {
      if (ch === '"') {
        if (sql[i + 1] === '"') i++;
        else inDouble = false;
      }
    } else if (ch === "-" && sql[i + 1] === "-") {
      inComment = true;
      i++;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === ";") {
      const piece = sql.slice(start, i).trim();
      if (piece) parts.push(piece);
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Strips leading `--` line comments so keyword checks see the statement's actual first keyword. */
const stripLeadingComments = (s: string) => s.replace(/^(?:\s|--[^\n]*\n)*/g, "");

/** Qualifies unqualified telemetry table names for Basin SQL (whose tables live in the `telemetry` namespace). */
function prepareSql(raw: string): string {
  const trimmed = stripLeadingComments(raw).trim();
  if (/^show\s+tables\s*$/i.test(trimmed)) return "SHOW TABLES IN telemetry";
  const desc = /^desc(?:ribe)?\s+(?:table\s+)?(?:"?(opentelemetry_(?:traces|logs|metrics))"?)\s*$/i.exec(trimmed);
  if (desc) return `DESCRIBE telemetry.${desc[1]!.toLowerCase()}`;
  const explain = /^explain\s+/i.exec(trimmed);
  if (explain) return `EXPLAIN ${prepareSql(trimmed.slice(explain[0].length))}`;
  // Add CTE aliases for any telemetry table referenced bare (not already defined as a CTE or qualified with `telemetry.`).
  const aliases = TELEMETRY_TABLES.filter(
    (t) => new RegExp(`(?<!telemetry\\.)\\b${t}\\b`, "i").test(trimmed) && !new RegExp(`\\b${t}\\s+as\\s*\\(`, "i").test(trimmed),
  ).map((t) => `${t} AS (SELECT * FROM telemetry.${t})`);
  if (!aliases.length) return trimmed;
  if (/^with\s+/i.test(trimmed)) return `WITH ${aliases.join(", ")}, ${trimmed.replace(/^with\s+/i, "")}`;
  return `WITH ${aliases.join(", ")} ${trimmed}`;
}

/** Runs one or more read-only SQL statements via Cloudflare Basin SQL and returns `{ took_ms, results }`. */
async function runBasinSql(sql: string, account?: string, bucket?: string): Promise<Response> {
  const accountId = env.ACCOUNT_ID ?? account;
  const bucketName = env.TELEMETRY_BUCKET ?? bucket;
  if (!accountId || !bucketName || !env.BASIN_SQL_TOKEN) {
    return Response.json({ error: "Telemetry SQL isn't configured on this network's edge (missing ACCOUNT_ID, TELEMETRY_BUCKET or BASIN_SQL_TOKEN)" }, { status: 503 });
  }
  const statements = splitStatements(sql);
  if (!statements.length) return Response.json({ took_ms: 0, results: [] });
  const started = Date.now();
  const endpoint = `https://api.sql.cloudflarestorage.com/api/v1/accounts/${accountId}/basin-sql/query/${bucketName}`;
  const results: { columns: string[]; rows: unknown[][] }[] = [];
  let bytesScanned = 0;
  let filesScanned = 0;
  for (const statement of statements) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${env.BASIN_SQL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ query: prepareSql(statement) }),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      result?: {
        schema?: { name: string }[];
        rows?: Record<string, unknown>[];
        metrics?: { bytes_scanned?: number; files_scanned?: number };
      };
      errors?: { code?: number; message?: string }[];
    } | null;
    if (!response.ok || !body?.success || !body.result) {
      const msg = body?.errors?.map((e) => e.message).filter(Boolean).join("; ") || `Basin SQL answered ${response.status}`;
      return Response.json({ error: msg }, { status: response.status >= 400 && response.status < 500 ? 400 : 502 });
    }
    bytesScanned += body.result.metrics?.bytes_scanned ?? 0;
    filesScanned += body.result.metrics?.files_scanned ?? 0;
    const columns = (body.result.schema ?? []).map((c) => c.name);
    const rows = (body.result.rows ?? []).map((r) => columns.map((c) => (c in r ? r[c] : null)));
    results.push({ columns, rows });
  }
  return Response.json({ took_ms: Date.now() - started, bytes_scanned: bytesScanned, files_scanned: filesScanned, results });
}

export default {
  /**
   * Logpush's request (`POST /telemetry`), a network server's telemetry batch (`POST /telemetry/ingest`, signed by its
   * key), an internal client/edge batch (`POST /telemetry/client`), or an internal Basin SQL query (`POST /telemetry/query`).
   */
  async fetch(request: Request) {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/telemetry/query") {
      if (request.method !== "POST" || request.headers.get("one-internal-telemetry") !== "1") {
        return new Response("Forbidden", { status: 403 });
      }
      let payload: { sql?: unknown; account?: unknown; bucket?: unknown };
      try {
        payload = (await request.json()) as typeof payload;
      } catch {
        return Response.json({ error: "What was sent isn't JSON" }, { status: 400 });
      }
      if (typeof payload.sql !== "string") return Response.json({ error: "sql must be a string" }, { status: 400 });
      return runBasinSql(
        payload.sql,
        typeof payload.account === "string" ? payload.account : undefined,
        typeof payload.bucket === "string" ? payload.bucket : undefined,
      );
    }
    if (pathname === "/telemetry/client") {
      if (request.method !== "POST" || request.headers.get("one-internal-telemetry") !== "1") {
        return new Response("Forbidden", { status: 403 });
      }
      let payload: PipelineBatch & { otlp?: { signal: string; otlp: string }[]; owner?: string; device?: string | null };
      try {
        payload = (await request.json()) as typeof payload;
      } catch {
        return new Response("What was sent isn't JSON", { status: 400 });
      }
      const decoded = payload.otlp?.length ? decodeOtlp(payload.otlp, payload.owner ?? "link", payload.device ?? null) : null;
      const batch: PipelineBatch = {
        traces: [...(payload.traces ?? []), ...(decoded?.traces ?? [])],
        logs: [...(payload.logs ?? []), ...(decoded?.logs ?? [])],
        metrics: [...(payload.metrics ?? []), ...(decoded?.metrics ?? [])],
      };
      const ok = await sendToPipelines(batch);
      return new Response(null, { status: ok ? 204 : 503 });
    }
    if (pathname === "/telemetry/ingest") {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "POST" || !(await pushed(request))) return new Response("Only Cloudflare's Logpush says what the Workers did", { status: 403 });
    const body = request.headers.get("content-encoding") === "gzip" ? request.body!.pipeThrough(new DecompressionStream("gzip")) : request.body!;
    const items = (await new Response(body).text())
      .split("\n")
      .filter(Boolean)
      .map((line): Pushed => JSON.parse(line))
      .filter((item) => item.EventType);
    const reached = items.map(span).filter((reach) => reach !== undefined);
    const batch = taken();
    await sendToPipelines(batch).catch((err) => console.warn("pipeline send failed:", err instanceof Error ? err.message : String(err)));
    if (reached.length) await env.BATCH.get(env.BATCH.idFromName("edge")).record(reached);
    return new Response(null, { status: 204 });
  },
} satisfies ExportedHandler;

/** An outage: since when no server answered, until the last request none answered, how many and what the last said. */
interface Outage {
  start: number;
  end: number;
  requests: number;
  error: string;
}

/** Tracks an ongoing server outage across Logpush batches and emits a `network unreachable` span when servers answer again. */
export class Batch extends DurableObject {
  async record(reached: Reach[]) {
    let outage = await this.ctx.storage.get<Outage>("outage");
    const was = outage;
    for (const reach of reached.sort((a, b) => a.end - b.end)) {
      if (reach.error) outage = { start: outage?.start ?? reach.start, end: reach.end, requests: (outage?.requests ?? 0) + 1, error: reach.error };
      else if (outage && reach.end >= outage.end) {
        const span = tracer.startSpan("network unreachable", {
          kind: SpanKind.INTERNAL,
          startTime: outage.start,
          attributes: { "one.requests": outage.requests },
        });
        span.setStatus({ code: SpanStatusCode.ERROR, message: `None of the network's servers answered the edge, in ${outage.requests} requests: ${outage.error}`.slice(0, 1000) });
        span.end(reach.end);
        outage = undefined;
      }
    }
    const endedBatch = taken();
    if (endedBatch.traces?.length || endedBatch.logs?.length) {
      await sendToPipelines(endedBatch).catch((err) => console.warn("pipeline send failed:", err instanceof Error ? err.message : String(err)));
    }
    if (outage !== was) await (outage ? this.ctx.storage.put("outage", outage) : this.ctx.storage.delete("outage"));
  }
}
