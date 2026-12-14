// Child spans of the request a Worker is answering. Each is a log line the telemetry Worker turns into a span
// (`telemetry/worker.ts`). A Worker's clock moves only on I/O, so a span's time is the time spent waiting on it.
import { AsyncLocalStorage } from "node:async_hooks";
import { hex } from "./ask.ts";

const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

type Attributes = Record<string, string | number | boolean>;
type Span = { name: string; start: number; end: number; attributes: Attributes; error?: string };

function write(parent: string, { name, start, end, attributes, error }: Span) {
  const trace = TRACE.exec(parent)?.[1];
  if (!trace) return;
  const traceparent = `00-${trace}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  console.log(JSON.stringify({ telemetry: { name, traceparent, parent, start, end, attributes, ...(error && { error }) } }));
}

/** Emits a child span under `parent` (a `traceparent`) that started at `start` and ends now. */
export function step(parent: string | undefined, name: string, start: number, attributes: Attributes = {}, error?: string) {
  if (parent) write(parent, { name, start, end: Date.now(), attributes, error });
}

type Trace = { parent?: string; held: Span[] };
const traces = new AsyncLocalStorage<Trace>();

/** Runs `fn` collecting the spans `timed` records. They're written once the request's traceparent is known. */
export const withSpans = <T>(fn: () => Promise<T>, parent?: string): Promise<T> => traces.run({ parent, held: [] }, fn);

/** Sets the current request's traceparent and writes the spans recorded before it was known. */
export function spansUnder(parent: string) {
  const trace = traces.getStore();
  if (!trace || trace.parent) return;
  trace.parent = parent;
  for (const span of trace.held) write(parent, span);
  trace.held = [];
}

/** The current request's traceparent, if it has one yet. */
export const currentTrace = () => traces.getStore()?.parent;

/** Runs `work` as a child span `name` (or what `name()` says once it's done) of the current request. Outside a request
 * it just runs `work`. */
export async function timed<T>(name: string | (() => string), work: () => Promise<T>, attributes: Attributes = {}): Promise<T> {
  const trace = traces.getStore();
  if (!trace) return work();
  const start = Date.now();
  let error: string | undefined;
  try {
    return await work();
  } catch (thrown) {
    error = String(thrown).slice(0, 1000);
    throw thrown;
  } finally {
    const span = { name: typeof name === "string" ? name : name(), start, end: Date.now(), attributes, error };
    if (trace.parent) write(trace.parent, span);
    else trace.held.push(span);
  }
}
