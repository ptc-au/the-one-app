// Decodes OTLP protobuf export requests (traces, logs, metrics) from native clients into Cloudflare Basin Pipelines
// JSON rows (`opentelemetry_traces`, `opentelemetry_logs`, `opentelemetry_metrics`), stamping verified `one.for` and
// `one.device` on every row. Zero external dependencies: walks standard OpenTelemetry protobuf wire field numbers.

const utf8 = new TextDecoder();

const SPAN_KINDS = ["SPAN_KIND_UNSPECIFIED", "SPAN_KIND_INTERNAL", "SPAN_KIND_SERVER", "SPAN_KIND_CLIENT", "SPAN_KIND_PRODUCER", "SPAN_KIND_CONSUMER"] as const;
const STATUS_CODES = ["STATUS_CODE_UNSET", "STATUS_CODE_OK", "STATUS_CODE_ERROR"] as const;

interface WireField {
  readonly number: number;
  readonly wire: number;
  readonly varint: bigint;
  readonly fixed64: DataView | null;
  readonly body: Uint8Array | null;
}

function readVarint(bytes: Uint8Array, at: number): [bigint, number] {
  let value = 0n;
  let shift = 0n;
  for (;;) {
    const b = bytes[at++];
    if (b === undefined) throw new Error("OTLP truncated varint");
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [value, at];
    shift += 7n;
  }
}

function readFields(bytes: Uint8Array): WireField[] {
  const out: WireField[] = [];
  let at = 0;
  while (at < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, at);
    const wire = Number(tag & 7n);
    const number = Number(tag >> 3n);
    at = afterTag;
    let varint = 0n;
    let fixed64: DataView | null = null;
    let body: Uint8Array | null = null;
    if (wire === 0) {
      [varint, at] = readVarint(bytes, at);
    } else if (wire === 1) {
      if (at + 8 > bytes.length) throw new Error("OTLP truncated fixed64");
      fixed64 = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
      at += 8;
    } else if (wire === 2) {
      const [len, afterLen] = readVarint(bytes, at);
      const n = Number(len);
      if (afterLen + n > bytes.length) throw new Error("OTLP truncated bytes");
      body = bytes.subarray(afterLen, afterLen + n);
      at = afterLen + n;
    } else if (wire === 5) {
      if (at + 4 > bytes.length) throw new Error("OTLP truncated fixed32");
      at += 4;
    } else {
      throw new Error(`OTLP unsupported wire type ${wire}`);
    }
    out.push({ number, wire, varint, fixed64, body });
  }
  return out;
}

const toHex = (bytes: Uint8Array | null) => (bytes ? [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") : "");
const toStr = (bytes: Uint8Array | null) => (bytes ? utf8.decode(bytes) : "");
const u64 = (f: WireField | undefined) => (f?.fixed64 ? f.fixed64.getBigUint64(0, true) : f ? f.varint : 0n);
const f64 = (f: WireField | undefined) => (f?.fixed64 ? f.fixed64.getFloat64(0, true) : 0);
const i64 = (f: WireField | undefined) => (f?.fixed64 ? Number(f.fixed64.getBigInt64(0, true)) : 0);
const nsToUs = (ns: bigint) => Number(ns / 1000n);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function decodeAnyValue(bytes: Uint8Array): unknown {
  for (const f of readFields(bytes)) {
    if (f.number === 1 && f.body) return utf8.decode(f.body); // string_value
    if (f.number === 2) return f.varint !== 0n; // bool_value
    if (f.number === 3) return Number(BigInt.asIntN(64, f.varint)); // int_value
    if (f.number === 4 && f.fixed64) return f.fixed64.getFloat64(0, true); // double_value
    if (f.number === 5 && f.body) return readFields(f.body).filter((e) => e.number === 1 && e.body).map((e) => decodeAnyValue(e.body!));
    if (f.number === 6 && f.body) return decodeAttributes(readFields(f.body).filter((e) => e.number === 1 && e.body).map((e) => e.body!));
  }
  return null;
}

function decodeAttributes(entries: Uint8Array[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const entry of entries) {
    let key = "";
    let val: unknown = null;
    for (const f of readFields(entry)) {
      if (f.number === 1 && f.body) key = utf8.decode(f.body);
      else if (f.number === 2 && f.body) val = decodeAnyValue(f.body);
    }
    if (key) out[key] = val;
  }
  return out;
}

function decodeResource(bytes: Uint8Array | null, owner: string, device: string | null): Record<string, unknown> {
  const attrs = bytes ? decodeAttributes(readFields(bytes).filter((f) => f.number === 1 && f.body).map((f) => f.body!)) : {};
  attrs["one.for"] = owner;
  if (device) attrs["one.device"] = device;
  return attrs;
}

function unb64(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Prometheus-style metric name normalization matching GreptimeDB (`mcp.client.operation.duration` -> `mcp_client_operation_duration`). */
const metricId = (name: string) => name.replaceAll(/[^a-zA-Z0-9_]/g, "_");

function readPackedDoubles(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 8 <= bytes.byteLength; i += 8) out.push(view.getFloat64(i, true));
  return out;
}

function readPackedU64(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out: number[] = [];
  for (let i = 0; i + 8 <= bytes.byteLength; i += 8) out.push(Number(view.getBigUint64(i, true)));
  return out;
}

export function decodeOtlp(
  items: readonly { signal: string; otlp: string }[],
  owner: string,
  device: string | null,
): { traces: Record<string, unknown>[]; logs: Record<string, unknown>[]; metrics: Record<string, unknown>[] } {
  const traces: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const metrics: Record<string, unknown>[] = [];

  for (const item of items) {
    if (typeof item?.otlp !== "string") continue;
    let bytes: Uint8Array;
    try {
      bytes = unb64(item.otlp);
    } catch {
      continue;
    }
    if (item.signal === "traces") {
      for (const rs of readFields(bytes).filter((f) => f.number === 1 && f.body)) {
        const rsFields = readFields(rs.body!);
        const res = decodeResource(rsFields.find((f) => f.number === 1)?.body ?? null, owner, device);
        const serviceName = str(res["service.name"]) ?? "one-client";
        for (const ss of rsFields.filter((f) => f.number === 2 && f.body)) {
          for (const sp of readFields(ss.body!).filter((f) => f.number === 2 && f.body)) {
            const sf = readFields(sp.body!);
            const startNs = u64(sf.find((f) => f.number === 7));
            const endNs = u64(sf.find((f) => f.number === 8));
            const spanAttrs = decodeAttributes(sf.filter((f) => f.number === 9 && f.body).map((f) => f.body!));
            spanAttrs["one.for"] = owner;
            if (device) spanAttrs["one.device"] = device;
            const statusField = sf.find((f) => f.number === 15 && f.body);
            let statusMsg = "";
            let statusCode = 0;
            if (statusField?.body) {
              for (const st of readFields(statusField.body)) {
                if (st.number === 2 && st.body) statusMsg = toStr(st.body);
                else if (st.number === 3) statusCode = Number(st.varint);
              }
            }
            const events = sf
              .filter((f) => f.number === 11 && f.body)
              .map((ev) => {
                const ef = readFields(ev.body!);
                return {
                  time: nsToUs(u64(ef.find((f) => f.number === 1))),
                  name: toStr(ef.find((f) => f.number === 2)?.body ?? null),
                  attributes: decodeAttributes(ef.filter((f) => f.number === 3 && f.body).map((f) => f.body!)),
                };
              });
            const kindIdx = Number(sf.find((f) => f.number === 6)?.varint ?? 0n);
            const httpStatus = num(spanAttrs["http.response.status_code"]);
            traces.push({
              timestamp: nsToUs(startNs),
              timestamp_end: nsToUs(endNs),
              duration_nano: Number(endNs >= startNs ? endNs - startNs : 0n),
              trace_id: toHex(sf.find((f) => f.number === 1)?.body ?? null),
              span_id: toHex(sf.find((f) => f.number === 2)?.body ?? null),
              parent_span_id: toHex(sf.find((f) => f.number === 4)?.body ?? null),
              span_kind: SPAN_KINDS[kindIdx] ?? "SPAN_KIND_INTERNAL",
              span_name: toStr(sf.find((f) => f.number === 5)?.body ?? null) || "span",
              span_status_code: STATUS_CODES[statusCode] ?? "STATUS_CODE_UNSET",
              span_status_message: statusMsg,
              service_name: serviceName,
              host_name: str(res["host.name"]),
              service_version: str(res["service.version"]),
              os_type: str(res["os.type"]),
              one_app: str(spanAttrs["one.app"]),
              one_tool: str(spanAttrs["one.tool"]),
              one_outcome: str(spanAttrs["one.outcome"]),
              one_for: owner,
              one_device: device,
              one_server: str(spanAttrs["one.server"]) ?? str(res["one.server"]),
              http_status_code: httpStatus !== null ? Math.trunc(httpStatus) : null,
              span_attributes: spanAttrs,
              resource_attributes: res,
              span_events: events,
            });
          }
        }
      }
    } else if (item.signal === "logs") {
      for (const rl of readFields(bytes).filter((f) => f.number === 1 && f.body)) {
        const rlFields = readFields(rl.body!);
        const res = decodeResource(rlFields.find((f) => f.number === 1)?.body ?? null, owner, device);
        const serviceName = str(res["service.name"]) ?? "one-client";
        for (const sl of rlFields.filter((f) => f.number === 2 && f.body)) {
          for (const lr of readFields(sl.body!).filter((f) => f.number === 2 && f.body)) {
            const lf = readFields(lr.body!);
            const timeNs = u64(lf.find((f) => f.number === 1));
            const obsNs = u64(lf.find((f) => f.number === 11)) || timeNs;
            const logAttrs = decodeAttributes(lf.filter((f) => f.number === 6 && f.body).map((f) => f.body!));
            logAttrs["one.for"] = owner;
            if (device) logAttrs["one.device"] = device;
            const bodyField = lf.find((f) => f.number === 5 && f.body);
            const bodyVal = bodyField?.body ? decodeAnyValue(bodyField.body) : "";
            logs.push({
              timestamp: nsToUs(timeNs || obsNs),
              observed_timestamp: nsToUs(obsNs),
              trace_id: toHex(lf.find((f) => f.number === 9)?.body ?? null),
              span_id: toHex(lf.find((f) => f.number === 10)?.body ?? null),
              severity_number: Number(lf.find((f) => f.number === 2)?.varint ?? 9n),
              severity_text: toStr(lf.find((f) => f.number === 3)?.body ?? null) || "INFO",
              body: typeof bodyVal === "string" ? bodyVal : bodyVal != null ? JSON.stringify(bodyVal) : "",
              event_name: str(logAttrs["event.name"]),
              service_name: serviceName,
              host_name: str(res["host.name"]),
              one_app: str(logAttrs["one.app"]),
              one_for: owner,
              one_device: device,
              log_attributes: logAttrs,
              resource_attributes: res,
            });
          }
        }
      }
    } else if (item.signal === "metrics") {
      for (const rm of readFields(bytes).filter((f) => f.number === 1 && f.body)) {
        const rmFields = readFields(rm.body!);
        const res = decodeResource(rmFields.find((f) => f.number === 1)?.body ?? null, owner, device);
        const serviceName = str(res["service.name"]) ?? "one-client";
        const hostName = str(res["host.name"]);
        for (const sm of rmFields.filter((f) => f.number === 2 && f.body)) {
          for (const m of readFields(sm.body!).filter((f) => f.number === 2 && f.body)) {
            const mf = readFields(m.body!);
            const baseName = metricId(toStr(mf.find((f) => f.number === 1)?.body ?? null));
            if (!baseName) continue;
            const emitPoint = (metricName: string, tsUs: number, value: number, le: number | null, attrs: Record<string, unknown>) => {
              metrics.push({
                timestamp: tsUs,
                metric_name: metricName,
                value,
                le,
                service_name: serviceName,
                host_name: hostName,
                one_app: str(attrs["one.app"]),
                one_tool: str(attrs["one.tool"]),
                one_outcome: str(attrs["one.outcome"]),
                one_for: owner,
                one_device: device,
                attributes: { ...res, ...attrs },
              });
            };
            // Gauge (#5) and Sum (#7)
            for (const container of mf.filter((f) => (f.number === 5 || f.number === 7) && f.body)) {
              for (const dp of readFields(container.body!).filter((f) => f.number === 1 && f.body)) {
                const df = readFields(dp.body!);
                const attrs = decodeAttributes(df.filter((f) => f.number === 7 && f.body).map((f) => f.body!));
                const tsUs = nsToUs(u64(df.find((f) => f.number === 3)));
                const dField = df.find((f) => f.number === 4);
                const iField = df.find((f) => f.number === 6);
                const value = dField ? f64(dField) : iField ? i64(iField) : 0;
                emitPoint(baseName, tsUs, value, null, attrs);
              }
            }
            // Histogram (#9)
            for (const hist of mf.filter((f) => f.number === 9 && f.body)) {
              for (const dp of readFields(hist.body!).filter((f) => f.number === 1 && f.body)) {
                const df = readFields(dp.body!);
                const attrs = decodeAttributes(df.filter((f) => f.number === 9 && f.body).map((f) => f.body!));
                const tsUs = nsToUs(u64(df.find((f) => f.number === 3)));
                const count = Number(u64(df.find((f) => f.number === 4)));
                const sumField = df.find((f) => f.number === 5);
                emitPoint(`${baseName}_count`, tsUs, count, null, attrs);
                if (sumField) emitPoint(`${baseName}_sum`, tsUs, f64(sumField), null, attrs);
                const bounds = df.filter((f) => f.number === 7).flatMap((f) => (f.body ? readPackedDoubles(f.body) : [f64(f)]));
                const counts = df.filter((f) => f.number === 6).flatMap((f) => (f.body ? readPackedU64(f.body) : [Number(u64(f))]));
                let cumulative = 0;
                for (let i = 0; i < counts.length; i++) {
                  cumulative += counts[i]!;
                  if (i < bounds.length) emitPoint(`${baseName}_bucket`, tsUs, cumulative, bounds[i]!, attrs);
                }
              }
            }
          }
        }
      }
    }
  }
  return { traces, logs, metrics };
}
