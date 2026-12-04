// A person's proof of what they asked, which a server only passes on: their device signs each tool call it makes
// (`client::signed`), and whatever acts as them because of it, a server asking this edge or one of their devices, checks
// that it's one of their own devices that signed it, recently, and that it wasn't seen before. A server holds no key of
// theirs, so a hacked one can pass on, hold up or drop what they asked, and forge or replay nothing.
import { hexToBytes } from "@noble/hashes/utils.js";
import { DB } from "./auth.ts";

/** How long a signed call proves anything for, either side of now: as long as the edge takes an ask's clock to be off by (`core/edge/ask.ts`). */
const FRESH = 15 * 60_000;

/** Whether `signature` is `key`'s over `message`, both as hex. */
async function signedBy(key: unknown, signature: unknown, message: string) {
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key) || typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) return false;
  try {
    const verifying = await crypto.subtle.importKey("raw", hexToBytes(key), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", verifying, hexToBytes(signature), new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

/** What a device signs, before the call it made, so its signature can't be taken for any other it makes (`one/ask/1`). */
export const SIGNED = "one/signed/1\n";

/** A call, as a device signed it: its `payload` is the call's JSON, `{name, arguments, at, nonce}`, as it was signed. */
export interface Signed {
  by: string;
  payload: string;
  signature: string;
}

/** The call a payload is. */
interface Call {
  name: string;
  arguments: Record<string, unknown>;
  at: number;
  nonce: string;
}

/** Whether `a` and `b` are the same JSON. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a as object);
  return keys.length === Object.keys(b as object).length && keys.every((key) => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
};

/**
 * Whether `signed` proves that `user` asked for `name` with `asked` (each of which its arguments say the same of): one of
 * their own apps signed it, within `FRESH` of now, and it's the first time it's shown. `null` where it does, and why
 * not where it doesn't. Its nonce is kept until it's stale, so it proves nothing again.
 */
export async function proves(signed: unknown, user: { id: string }, name: string, asked: Record<string, unknown>): Promise<string | null> {
  const { by, payload, signature } = (signed ?? {}) as Partial<Signed>;
  if (typeof payload !== "string" || !(await signedBy(by, signature, SIGNED + payload))) return "It isn't signed by the device it names.";
  let call: Call;
  try {
    call = JSON.parse(payload);
  } catch {
    return "What was signed isn't a call.";
  }
  if (call.name !== name || typeof call.arguments !== "object" || call.arguments === null) return `What was signed isn't ${name}.`;
  for (const [key, value] of Object.entries(asked)) if (!same(call.arguments[key], value)) return `What was signed doesn't say this ${key}.`;
  const now = Date.now();
  if (!(Math.abs(now - Number(call.at)) <= FRESH) || typeof call.nonce !== "string" || call.nonce.length < 16) return "It was signed too long ago.";
  const theirs = await DB.prepare(`select 1 from device where id = ? and "userId" = ? and kind = 'app'`).bind(by, user.id).first();
  if (!theirs) return "It isn't signed by a device of theirs.";
  // Seen once, in one statement, so two at once can't both be the first.
  const [, seen] = await DB.batch([
    DB.prepare(`delete from "signedNonce" where at < ?`).bind(now - 2 * FRESH),
    DB.prepare(`insert into "signedNonce" (nonce, at) values (?, ?) on conflict do nothing`).bind(`${by}/${call.nonce}`, now),
  ]);
  return seen.meta.changes === 1 ? null : "It was shown before.";
}

/** The apps of whoever the app whose key is `device` is, by their keys, who may ask their devices for something, and the grants they made. */
export async function mine(device: string) {
  const { results } = await DB.prepare(
    `select mine.id, user.name from device asking join device mine on mine."userId" = asking."userId" join user on user.id = asking."userId"
     where asking.id = ? and asking.kind = 'app' and mine.kind = 'app'`,
  )
    .bind(device)
    .all<{ id: string; name: string }>();
  if (!results.length) return null;
  const grants = await DB.prepare(`select "grant".id, "grant".device, "grant".tool, "grant".arguments from "grant" join device on device."userId" = "grant"."userId" where device.id = ?`)
    .bind(device)
    .all<{ id: string; device: string; tool: string; arguments: string }>();
  return {
    who: `users/${results[0].name}`,
    devices: results.map(({ id }) => id),
    grants: grants.results.map(({ arguments: given, ...grant }) => ({ ...grant, arguments: JSON.parse(given) })),
  };
}
