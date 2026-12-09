// How a piece of the edge knows which key is asking: a server or client signs what it asks with its key (Ed25519,
// the key it's reached by). The server signs the same bytes in `core/runtime/src/bindings/edge.rs`.

import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { problem } from "./status.ts";

export const hex = { encode: bytesToHex, decode: hexToBytes };

/** The network's own prefix. A server on its list reaches every user's and group's blobs. */
export const NETWORK = "network/";

export const isKey = (key: unknown): key is string => typeof key === "string" && /^[0-9a-f]{64}$/.test(key);

const utf8 = new TextEncoder();

/**
 * The keys that have signed something, imported, so a key that asks again isn't imported again. A key is kept only
 * once what it signed checked out, and the list starts again when it's long: anyone can make keys.
 */
const imported = new Map<string, CryptoKey>();
const KEPT = 1000;

/** Whether `signature` (hex) is `key`'s (hex) over `message` (text or bytes). */
export async function signedBy(key: unknown, signature: unknown, message: string | Uint8Array): Promise<boolean> {
  if (!isKey(key) || typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) return false;
  const bytes = typeof message === "string" ? utf8.encode(message) : message;
  try {
    const verifying = imported.get(key) ?? (await crypto.subtle.importKey("raw", hex.decode(key), "Ed25519", false, ["verify"]));
    const signed = await crypto.subtle.verify("Ed25519", verifying, hex.decode(signature), bytes);
    if (signed) {
      if (imported.size >= KEPT) imported.clear();
      imported.set(key, verifying);
    }
    return signed;
  } catch {
    // Not a point on the curve: nobody's key.
    return false;
  }
}

/**
 * How far an ask's clock may be from ours: 15 minutes, as AWS's Signature Version 4 allows. A server signs an ask
 * before it waits its turn to send it, and one starting under heavy load waited
 * more than a minute for its turn. An ask seen on the wire is no use to anyone after this.
 */
export const FRESH = 15 * 60_000;

/**
 * The answer to `request`, which isn't `verifiedKey`'s, as S3 answers one it refuses: by S3's code, which says
 * whether its clock was too far from ours (`RequestTimeTooSkewed`) or what it signed isn't its key's
 * (`SignatureDoesNotMatch`), and with our time in `Date`. A signer refused for its clock corrects it by that and
 * asks again (`core/runtime/src/bindings/edge.rs`).
 */
export function unsigned(request: Request): Response {
  const skewed = !(Math.abs(Date.now() - Number(request.headers.get("one-at"))) <= FRESH);
  const [error, code] = skewed
    ? ["Sign what you ask by a clock within 15 minutes of the right time", "RequestTimeTooSkewed"]
    : ["Sign what you ask with your key", "SignatureDoesNotMatch"];
  return problem(401, error, { code }, { date: new Date().toUTCString() });
}

const joined = (a: Uint8Array, b: Uint8Array) => {
  const both = new Uint8Array(a.length + b.length);
  both.set(a);
  both.set(b, a.length);
  return both;
};

/**
 * The key that signed `request`, whose body is `body` (text, or bytes as they came), or null. An ask carries `one-key`, `one-at` (ms) and
 * `one-signature`, over its path, when it was made and its body.
 */
export async function verifiedKey(request: Request, body: string | Uint8Array): Promise<string | null> {
  const key = request.headers.get("one-key");
  const at = request.headers.get("one-at");
  if (!(Math.abs(Date.now() - Number(at)) <= FRESH)) return null;
  const head = `one/ask/1\n${new URL(request.url).pathname}\n${at}\n`;
  const message = typeof body === "string" ? head + body : joined(utf8.encode(head), body);
  return (await signedBy(key, request.headers.get("one-signature"), message)) ? key : null;
}

const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/**
 * Says in the Worker's log what failed, and its stack. Logpush reports an exception's name, message and time and no
 * stack (`workers_trace_events`), so the telemetry Worker takes the stack from this line.
 */
export function failing(error: unknown) {
  const stack = error instanceof Error ? error.stack : undefined;
  console.log(JSON.stringify({ telemetry: { error: String(error), ...(stack && { stack }) } }));
}

/** Emits a child telemetry span under `parent` (`traceparent`) for the logpush pipeline. */
export function step(parent: string | undefined, name: string, start: number, attributes: Record<string, string | number | boolean> = {}, error?: string) {
  const trace = TRACE.exec(parent ?? "")?.[1];
  if (!trace) return;
  const traceparent = `00-${trace}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  console.log(JSON.stringify({ telemetry: { name, traceparent, parent, start, end: Date.now(), attributes, ...(error && { error }) } }));
}
