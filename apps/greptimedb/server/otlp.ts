// OTLP export requests, as protobuf bytes: stamping the resources of one with attributes its sender can't say of
// itself (which device, which person), without decoding more than the three levels that hold them. Field numbers are
// OpenTelemetry's: a request's repeated `resource_spans`, `resource_metrics` or `resource_logs` is field 1, each one's
// `resource` is field 1, its repeated `attributes` field 1 (a `KeyValue`: `key` 1, `value` 2, an `AnyValue`'s
// `string_value` 1).

const text = new TextEncoder();
const reading = new TextDecoder();

interface Field {
  readonly number: number;
  readonly wire: number;
  /** The bytes of the field as they were, tag included. */
  readonly raw: Uint8Array;
  /** What a length-delimited field holds. */
  readonly body: Uint8Array | null;
}

function varint(bytes: Uint8Array, at: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (;;) {
    const byte = bytes[at++];
    if (byte === undefined) throw new Error("OTLP request cut short");
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, at];
    shift += 7;
  }
}

function fields(bytes: Uint8Array): Field[] {
  const out: Field[] = [];
  let at = 0;
  while (at < bytes.length) {
    const start = at;
    const [tag, afterTag] = varint(bytes, at);
    const wire = tag & 7;
    at = afterTag;
    let body: Uint8Array | null = null;
    if (wire === 0) at = varint(bytes, at)[1];
    else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 2) {
      const [length, afterLength] = varint(bytes, at);
      body = bytes.subarray(afterLength, afterLength + length);
      at = afterLength + length;
    } else throw new Error(`OTLP request has wire type ${wire}`);
    if (at > bytes.length) throw new Error("OTLP request cut short");
    out.push({ number: tag >>> 3, wire, raw: bytes.subarray(start, at), body });
  }
  return out;
}

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  while (value >= 0x80) {
    out.push((value % 0x80) | 0x80);
    value = Math.floor(value / 0x80);
  }
  out.push(value);
  return out;
}

const concat = (parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const delimited = (number: number, body: Uint8Array) => concat([Uint8Array.from(encodeVarint((number << 3) | 2)), Uint8Array.from(encodeVarint(body.length)), body]);

/** An export request joined to the next: protobuf merges the repeated fields of messages put one after another. */
export const join = concat;

/** `otlp` with each of `attributes` on every resource, in place of any it said of the same name. */
export function stamp(otlp: Uint8Array, attributes: Readonly<Record<string, string>>): Uint8Array {
  const said = Object.entries(attributes).map(([key, value]) =>
    delimited(1, concat([delimited(1, text.encode(key)), delimited(2, delimited(1, text.encode(value)))])),
  );
  return concat(
    fields(otlp).map((request) => {
      if (request.number !== 1 || !request.body) return request.raw;
      const group = fields(request.body);
      const resource = group.find((f) => f.number === 1 && f.body);
      const own = resource?.body ? fields(resource.body) : [];
      const keptOwn = own.filter((a) => {
        if (a.number !== 1 || !a.body) return true;
        const name = fields(a.body).find((f) => f.number === 1 && f.body);
        return !(name?.body && attributes[reading.decode(name.body)] !== undefined);
      });
      const stamped = delimited(1, concat([...keptOwn.map((f) => f.raw), ...said]));
      const rest = group.filter((f) => f !== resource).map((f) => f.raw);
      return delimited(1, concat([stamped, ...rest]));
    }),
  );
}
