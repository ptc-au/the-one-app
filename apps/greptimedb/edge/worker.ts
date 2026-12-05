// GreptimeDB's edge function: where Cloudflare's Logpush sends what the network's Workers did (`core/edge/edge.js`),
// at `/telemetry`, a minute's worth at a time, as one request. Each request one of them handled for the network becomes
// a span, kept with what servers recorded, so a request that failed or
// hung at the edge, and one that never reached a server, is in the network's telemetry too. A span has the request's route, status,
// duration and outcome, and what the Worker said of it in a line of its own, `{"telemetry": …}`: its `traceparent`,
// which a server it reached carried on, the `parent` it came in with, `attributes` such as `one.server`, an
// `error`, and the `start` and `end` of what it did, where that's less than the Worker's whole run. A line with a
// `name` is a span of that name, kept whatever ran it, as the network's updater says each step of an update. Nothing else of a
// request is kept: no query, header, cookie or body.
//
// Cloudflare bills a Tail Worker's invocation as a request, one for each invocation of every Worker of the network
// (25,000 an hour on the personal network, 5 Dec), and Logpush $0.05 a million, 10 million a month included, with
// nothing of its own to run.
//
// What a Worker logged (`console.log`, `.warn`, `.error`) and what it threw are logs under the request's span, as
// OpenTelemetry's log data model has them: severity from the console's level, and the Worker's name. Its
// `{"telemetry": …}` lines aren't, as they're what makes its spans.
//
// Each span and log is made with OpenTelemetry's own SDK, with the trace and span ids the Worker said it carried on,
// and is gathered a minute at a time in a Durable Object as OTLP's protobuf, which OpenTelemetry's own serializer
// writes. A minute is kept, for each signal, as one blob of the app's own artifact for the network,
// `otlp/<day>/<hour>/<to>-edge-<bytes>.<signal>`, which a server sends on to GreptimeDB each minute
// (`GreptimeDB.edge/1`): protobuf's messages one after another are one message, so it's one export request.
//
// What's watched from outside is whether the network's servers answer: each call the edge passes on either reaches one
// or says none of them answered (`core/edge/origin.ts`). While none does, nothing on a server records or alerts,
// so the Durable Object holds the outage, from the first request no server answered to the first a server answered or
// a ready server said it's here, and keeps it then as a span of its own, `network unreachable`, that the first server
// back sends on.
import { DurableObject, env } from "cloudflare:workers";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";
import { ROOT_CONTEXT, SeverityNumber, SpanKind, SpanStatusCode, trace, type Context } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { ProtobufLogsSerializer, ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type IdGenerator } from "@opentelemetry/sdk-trace";
import { minute, SIGNALS, type Minute, type Signal } from "./minute.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      BATCH: DurableObjectNamespace<Batch>;
      OWN: { write(name: string, data: Uint8Array): Promise<boolean> };
      /** What Logpush shows to say a request is its own, which `core/edge/deployer/deploy.ts` gives it and its job (`Authorization: Bearer <it>`). */
      LOGPUSH_SECRET: string;
    }
  }
}

/** What a Worker says of a request, in a line `{"telemetry": …}` of its log. */
interface LogLine {
  traceparent?: string;
  parent?: string;
  attributes?: Record<string, string | number | boolean>;
  error?: string;
  /** When what the span is of began and ended, in milliseconds since 1970, where the Worker ran on past it. */
  start?: number;
  end?: number;
  /** What the span is called, where it's of something else than the request: such a span is never routine. */
  name?: string;
  /** What happened within it, each at its time in milliseconds since 1970, as a decision's inputs (OpenTelemetry's span events). */
  events?: { name: string; time: number; attributes?: Record<string, string | number | boolean> }[];
}

/**
 * What Logpush says of one Worker's event (the `workers_trace_events` dataset, which `core/edge/deployer/deploy.ts`'s job asks for these
 * fields of): what a Tail Worker is told of an event, but for the request's headers, the model it ran in and its CPU time.
 */
interface Pushed {
  Event?: { Request?: { URL: string; Method: string }; Response?: { Status: number }; RPCMethod?: string };
  EventTimestampMs?: number;
  /** `fetch`, `scheduled`, `alarm`, `queue`, `email`, `worker_rpc` or `hibernatable_web_socket`. */
  EventType?: string;
  Exceptions?: { Name: string; Message: string; TimestampMs: number }[];
  Logs?: { Level: string; Message: unknown[]; TimestampMs: number }[];
  /** `ok`, `canceled`, `exception` or `unknown`, and what else Cloudflare ends one with (`exceededCpu`, `loadShed`). */
  Outcome?: string;
  ScriptName?: string;
  /** The class a Durable Object's or an entrypoint's event ran in, empty for the Worker's own handlers. */
  Entrypoint?: string;
  WallTimeMs?: number;
}

/**
 * What's noise on its own, and kept only when it fails: iroh's relay and its pings, who's on, a file such as a page's
 * script, what a Durable Object does, and any call between Workers but the relay's `forward`. What servers ask the
 * presigner is kept, as a server's storage reads wait on it.
 */
const ROUTINE = /^\/(ping|relay|telemetry)$|\.[a-z0-9]+$/;
/** How long a minute's spans wait to be kept, in milliseconds. */
const EVERY = 60_000;

/** A request that reached none of the network's servers (`error`), or one that reached one, from `start` to `end`. */
interface Reach {
  start: number;
  end: number;
  error?: string;
}

/** A path as a route: what names a sharing link or a session in it isn't kept. */
const route = (path: string) => path.replace(/^\/(link|apps)\/.*/, "/$1/*");

/** The ids the next span is given: those the Worker carried on, so a server's span it reached is under it. */
const next: { trace?: string; span?: string } = {};
const random: IdGenerator = {
  generateTraceId: () => bytesToHex(randomBytes(16)),
  generateSpanId: () => bytesToHex(randomBytes(8)),
};
const ids: IdGenerator = {
  generateTraceId: () => next.trace ?? random.generateTraceId(),
  generateSpanId: () => next.span ?? random.generateSpanId(),
};

// Spans and logs say who they're of as one resource, as a server's do: `host.name` is `edge`.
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
/** A `traceparent`'s span as a context, or none. */
const under = (traceparent?: string): Context => (traceparent ? propagator.extract(ROOT_CONTEXT, { traceparent }, getter) : ROOT_CONTEXT);

/** Makes the span for one Worker's event, unless it's routine and went well, and gives whether it reached a server. */
function span(item: Pushed): Reach | undefined {
  const request = item.Event?.Request;
  const rpcMethod = item.Event?.RPCMethod;
  const worker = (item.ScriptName ?? "").replace(/^network-/, "");
  const path = request ? route(new URL(request.URL).pathname) : null;
  const status = item.Event?.Response?.Status;
  const lines = (item.Logs ?? []).map(({ Level, Message, TimestampMs }) => ({ level: Level, message: Message, timestamp: TimestampMs }));
  const thrown_all = (item.Exceptions ?? []).map(({ Name, Message, TimestampMs }) => ({ name: Name, message: Message, timestamp: TimestampMs }));
  const record: LogLine = {};
  // A line with a `name` and ids of its own under another span is a span within what the Worker did, as each step of
  // a call the edge passes on is (`core/edge/origin.ts`).
  const within: LogLine[] = [];
  const telemetry = (text: unknown): text is string => typeof text === "string" && text.startsWith('{"telemetry"');
  for (const text of lines.flatMap(({ message }) => message).filter(telemetry)) {
    // Logpush keeps 16,384 characters of an event's logs and exceptions together, so a line may be cut short: one that is
    // isn't JSON, and what it said is lost with the rest of what was cut.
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
  // The relay's WebSocket, which Logpush says nothing more of than its path.
  const upgraded = path === "/relay";
  // Cloudflare ends a WebSocket a Worker holds when it sheds load from a machine (`loadShed`, thrown in the Worker as
  // "internal error; reference = …"), as the relay's endpoints saw about six times an hour (18 Nov), and its endpoint
  // connects again at once, as iroh's does: that's Cloudflare's, not a failure.
  const exceptions = upgraded && item.Outcome === "loadShed" ? [] : thrown_all;
  const thrown = exceptions[0];
  const error =
    record.error ||
    (thrown && `${thrown.name}: ${thrown.message}`) ||
    // A WebSocket ends when either end leaves, a request when whoever sent it hangs up, as a browser that leaves the
    // page does, and a call between Workers when its caller does, as a client that disconnects mid-request: none is a
    // failure here, as OpenTelemetry has an HTTP server's span.
    (!upgraded && item.Outcome !== "canceled" && item.Outcome !== "ok" && `It ended ${item.Outcome}`) ||
    (status !== undefined && status >= 500 && `It answered ${status}`) ||
    undefined;
  // As OpenTelemetry names an HTTP server's span, and a call between Workers by the Worker and its method.
  // What ran with no request, call or trace (a cron trigger, a Durable Object's alarm, a queue) is named by its Worker and
  // the kind of event it was, so what it threw isn't lost with it.
  const kind = item.EventType;
  const name =
    record.name ??
    (request ? `${request.Method} ${path}` : rpcMethod ? [worker, rpcMethod].filter(Boolean).join(" ") : record.traceparent ? worker : error ? [worker, kind].filter(Boolean).join(" ") : null);
  // What carried a trace on to a server, as the relay's Durable Object does as it passes a call on, is that trace's.
  // What a Durable Object does is an alarm, a call of its methods (`worker_rpc`, routine but for `forward`, below) or a request to its class, which a Worker's own handler (no `Entrypoint`) isn't.
  const durable = item.EventType === "alarm" || (!!item.Entrypoint && !!request);
  const routine = !record.name && !record.traceparent && (durable || (path ? ROUTINE.test(path) : rpcMethod !== "forward"));
  // Cloudflare's times for a request that ended `unknown` aren't to be believed (one dated 9 days ahead): nothing here
  // ends after the Worker is told of it.
  const now = Date.now();
  const start = Math.min(record.start ?? item.EventTimestampMs ?? now, now);
  const end = Math.min(record.end ?? start + (item.WallTimeMs ?? 0), now);
  // A call passed on says how many servers it tried (`one.servers`), and the one it reached, if any; a server says
  // whether it's ready as it says what it is.
  const a = record.attributes ?? {};
  const reach: Reach | undefined =
    a["one.server_ready"] === true || (a["one.servers"] !== undefined && a["one.server"] !== undefined)
      ? { start, end }
      : a["one.servers"] !== undefined && record.error
        ? { start, end, error: record.error }
        : undefined;
  // What it logged and threw is kept under its span, where it has one, and otherwise under the trace it carried on.
  const attributes = worker ? { "one.worker": worker } : {};
  const logs = (context: Context) => {
    for (const { timestamp, level, message } of lines.filter(({ message }) => !message.some(telemetry))) {
      const number = severity[level] ?? SeverityNumber.INFO;
      const body = message.map((part: unknown) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
      logger.emit({ timestamp, context, severityNumber: number, severityText: SeverityNumber[number], body: body.slice(0, 1000), attributes });
    }
    for (const { timestamp, name, message } of exceptions) {
      const body = `${name}: ${message}`.slice(0, 1000);
      logger.emit({ timestamp, context, severityNumber: SeverityNumber.ERROR, severityText: "ERROR", body, attributes: { ...attributes, "exception.type": name } });
    }
  };
  if (!name || (!error && routine)) {
    logs(under(record.traceparent));
    return reach;
  }

  // Its own ids are those it carried on, and it's under the span it came in with where that's of the same trace.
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
        ...(request && { "http.request.method": request.Method, "http.route": path! }),
        ...(status !== undefined && { "http.response.status_code": status }),
        ...record.attributes,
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

/** The spans and logs made since the last were taken, each as an OTLP export request, if any. */
function taken(): Exports {
  const spans = exported.getFinishedSpans();
  const records = logged.getFinishedLogRecords();
  exported.reset();
  logged.reset();
  // The serializer's bytes are a view of a buffer it uses again, so what's sent on is a copy of them.
  return {
    traces: spans.length ? ProtobufTraceSerializer.serializeRequest(spans)?.slice() : undefined,
    logs: records.length ? ProtobufLogsSerializer.serializeRequest(records)?.slice() : undefined,
  };
}

/** What was made, as OTLP, for each signal. */
type Exports = Partial<Record<Signal, Uint8Array>>;

/** Whether `request` shows the secret Logpush's job is made with (`core/edge/deployer/deploy.ts`), as every byte of it. */
async function pushed(request: Request): Promise<boolean> {
  const [shown, expected] = [request.headers.get("authorization") ?? "", `Bearer ${env.LOGPUSH_SECRET}`].map((text) => new TextEncoder().encode(text));
  return shown.length === expected.length && crypto.subtle.timingSafeEqual(shown, expected);
}

export default {
  /**
   * Logpush's request, a POST of what the network's Workers did since its last, one JSON object a line, gzipped. Cloudflare
   * asks one of `{"content":"test"}` as the job is made, which has no event in it.
   */
  async fetch(request: Request) {
    if (request.method !== "POST" || !(await pushed(request))) return new Response("Only Cloudflare's Logpush says what the Workers did", { status: 403 });
    const body = request.headers.get("content-encoding") === "gzip" ? request.body!.pipeThrough(new DecompressionStream("gzip")) : request.body!;
    const items = (await new Response(body).text())
      .split("\n")
      .filter(Boolean)
      .map((line): Pushed => JSON.parse(line))
      .filter((item) => item.EventType);
    const reached = items.map(span).filter((reach) => reach !== undefined);
    const made = taken();
    if (Object.values(made).some(Boolean) || reached.length) await env.BATCH.get(env.BATCH.idFromName("edge")).add(made, reached);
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

/** A minute's spans and logs, kept once it's over, and the outage there is, if any. */
export class Batch extends DurableObject {
  async add(made: Exports, reached: Reach[] = []) {
    let outage = await this.ctx.storage.get<Outage>("outage");
    const was = outage;
    // By when each ended, as one Tail Worker's events may arrive after another's: a server that answered before the
    // last request none answered doesn't end the outage.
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
    const ended = taken();
    if (outage !== was) await (outage ? this.ctx.storage.put("outage", outage) : this.ctx.storage.delete("outage"));
    // One write, so what one Tail Worker event made is kept whole or not at all.
    const kept = Object.fromEntries(
      SIGNALS.flatMap((signal) => [made[signal], ended[signal]].filter((otlp) => otlp).map((otlp) => [`otlp/${Date.now()}/${bytesToHex(randomBytes(4))}.${signal}`, otlp])),
    );
    if (Object.keys(kept).length) {
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + EVERY);
      await this.ctx.storage.put(kept);
    }
  }

  /**
   * Keeps the minute's spans, and its logs, each as one blob. The minute is chosen once (`minute.ts`) and kept here
   * before the bucket is written, and its keys go with it in one write, so an alarm run again where it threw, after
   * it wrote, as Cloudflare runs one (at least once), writes the same blob, which the bucket has, rather than another
   * of the same exports. What's added meanwhile is the next minute's, with the alarm that adding set.
   */
  async alarm() {
    for (const signal of SIGNALS) await this.keep(signal);
  }

  async keep(signal: Signal) {
    let kept = await this.ctx.storage.get<Minute>(`minute.${signal}`);
    if (!kept) {
      const listed = await this.ctx.storage.list<Uint8Array>({ prefix: "otlp/" });
      kept = minute([...listed].filter(([key]) => key.endsWith(`.${signal}`)).map(([key, otlp]) => [key, otlp.length]), Date.now(), signal);
      await this.ctx.storage.put(`minute.${signal}`, kept);
    }
    // Storage reads at most 128 keys a call.
    const exports: Uint8Array[] = [];
    for (let from = 0; from < kept.keys.length; from += 128) {
      const read = await this.ctx.storage.get<Uint8Array>(kept.keys.slice(from, from + 128));
      exports.push(...kept.keys.slice(from, from + 128).map((key) => new Uint8Array(read.get(key)!)));
    }
    const data = new Uint8Array(exports.reduce((sum, otlp) => sum + otlp.length, 0));
    exports.reduce((at, otlp) => (data.set(otlp, at), at + otlp.length), 0);
    if (data.length) await env.OWN.write(kept.name, data);
    // Deletes with no await between them are one write; storage deletes at most 128 keys a call.
    const gone = [...kept.keys, ...kept.gone, `minute.${signal}`];
    const deleted: Promise<unknown>[] = [];
    for (let from = 0; from < gone.length; from += 128) deleted.push(this.ctx.storage.delete(gone.slice(from, from + 128)));
    await Promise.all(deleted);
  }
}
