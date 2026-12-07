// Git's smart HTTP protocol helpers (gitprotocol-http): pkt-line encoding/decoding, receive-pack command parsing,
// ref advertisements, and report-status/side-band-64k response formatting.
import { RefusedError } from "one";
import { ZERO } from "./artifacts.ts";

const CAPS = "report-status delete-refs ofs-delta side-band-64k";
const text = new TextEncoder();
const reading = new TextDecoder();

export const concat = (parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const pkt = (line: Uint8Array | string) => {
  const bytes = typeof line === "string" ? text.encode(line) : line;
  return concat([text.encode((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
};

/** Decodes pkt-lines, omitting flush (`0000`) and delimiter (`0001`) packets. */
export function pktLines(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at + 4 <= data.length) {
    const size = reading.decode(data.subarray(at, at + 4));
    at += 4;
    if (size === "0000" || size === "0001" || size === "0002") continue;
    const length = Number.parseInt(size, 16) - 4;
    if (!Number.isInteger(length) || length < 0 || at + length > data.length) break;
    out.push(data.subarray(at, at + length));
    at += length;
  }
  return out;
}

export interface Answer {
  readonly type: string;
  readonly body: Uint8Array;
}

/** What a push is told first: the refs, and what this end of it can do. */
export function advertise(refs: Readonly<Record<string, string>>): Answer {
  const entries = Object.entries(refs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const lines =
    entries.length === 0
      ? [`${ZERO} capabilities^{}\0${CAPS}\n`]
      : entries.map(([ref, sha], i) => (i === 0 ? `${sha} ${ref}\0${CAPS}\n` : `${sha} ${ref}\n`));
  return {
    type: "application/x-git-receive-pack-advertisement",
    body: concat([pkt("# service=git-receive-pack\n"), text.encode("0000"), ...lines.map(pkt), text.encode("0000")]),
  };
}

export interface Command {
  readonly old: string;
  readonly new: string;
  readonly ref: string;
}

/** A push's request: its commands, the capabilities git asked for with the first, and its pack, which may be empty. */
export function commands(body: Uint8Array): { commands: Command[]; caps: string[]; pack: Uint8Array } {
  const read: Command[] = [];
  let caps: string[] = [];
  let at = 0;
  while (at < body.length) {
    const size = reading.decode(body.subarray(at, at + 4));
    if (size === "0000") return { commands: read, caps, pack: body.subarray(at + 4) };
    const length = Number.parseInt(size, 16) - 4;
    if (!Number.isInteger(length) || length < 0) throw new RefusedError("That isn't a push git made.");
    let line = reading.decode(body.subarray(at + 4, at + 4 + length));
    at += 4 + length;
    if (line.startsWith("shallow ")) continue;
    line = line.replace(/\n$/, "");
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      caps = line.slice(nul + 1).split(" ").filter(Boolean);
      line = line.slice(0, nul);
    }
    const [old, next, ref] = [line.slice(0, 40), line.slice(41, 81), line.slice(82)];
    read.push({ old: old!, new: next!, ref });
  }
  return { commands: read, caps, pack: new Uint8Array() };
}

export type Result = "ok" | { readonly no: string };

/** What a push is told back: each ref ok or not, and, where git asked for side-band-64k (`caps`), each line of `said` for its person. */
export function report(results: readonly (readonly [string, Result])[], caps: readonly string[] = [], said: readonly string[] = []): Answer {
  const lines = results.map(([ref, result]) => pkt(result === "ok" ? `ok ${ref}\n` : `ng ${ref} ${result.no}\n`));
  const status = concat([pkt("unpack ok\n"), ...lines, text.encode("0000")]);
  const type = "application/x-git-receive-pack-result";
  if (!caps.includes("side-band-64k")) return { type, body: status };
  return {
    type,
    body: concat([
      ...said.map((line) => pkt(concat([Uint8Array.of(2), text.encode(line), text.encode("\n")]))),
      pkt(concat([Uint8Array.of(1), status])),
      text.encode("0000"),
    ]),
  };
}
