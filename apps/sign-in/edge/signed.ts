// A person's proof of what they asked, which a server only passes on: their device signs each tool call it makes
// (`client::signed`), and whatever acts as them because of it, a server asking this edge or one of their devices, checks
// that it's one of their own devices that signed it, recently, and that it wasn't seen before. A server holds no key of
// theirs, so a hacked one can pass on, hold up or drop what they asked, and forge or replay nothing. A browser or an
// assistant holds no key of its own, so this edge, which knows whose each is, signs their calls for them (`attest`),
// saying whose and which it is, with a key no server holds.
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils.js";
import { env } from "cloudflare:workers";
import { DB, secret } from "./auth.ts";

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

/** The call a payload is, and whose and which browser or assistant's, where this edge signed it for one (`attest`). */
interface Call {
  name: string;
  arguments: Record<string, unknown>;
  at: number;
  nonce: string;
  who?: string;
  device?: string;
}

/** An Ed25519 private key's PKCS #8, before its 32 bytes (RFC 8410). */
const PKCS8 = hexToBytes("302e020100300506032b657004220420");

/** The key this edge signs the calls of browsers and assistants with: from its database's secret, which no server holds. */
let signing: Promise<{ key: CryptoKey; public: string }> | undefined;
export const edgeKey = () =>
  (signing ??= (async () => {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(await secret()), "HKDF", false, ["deriveBits"]);
    const info = new TextEncoder().encode("one/edge-signs/1");
    const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info }, base, 256));
    const key = (await crypto.subtle.importKey("pkcs8", new Uint8Array([...PKCS8, ...seed]), "Ed25519", true, ["sign"])) as CryptoKey;
    const { x } = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
    return { key, public: bytesToHex(Uint8Array.from(atob(x!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))) };
  })());

/** A tool call that the browser or assistant `device`, which is `who`'s (`users/<name>`), makes, signed by this edge for it. */
export async function attest(who: string, device: string, name: string, args: Record<string, unknown>): Promise<Signed> {
  const { key, public: by } = await edgeKey();
  const payload = JSON.stringify({ name, arguments: args, at: Date.now(), nonce: bytesToHex(randomBytes(16)), who, device });
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(SIGNED + payload))));
  return { by, payload, signature };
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
 * not where it doesn't. Its nonce is kept until it's stale, so it proves nothing again. Where it's for `device`, it's
 * that device that signed it, or the browser or assistant this edge signed it for.
 */
export async function proves(signed: unknown, user: { id: string; name: string }, name: string, asked: Record<string, unknown>, device?: string): Promise<string | null> {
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
  if (by === (await edgeKey()).public) {
    if (call.who !== `users/${user.name}`) return "It isn't signed for a browser or assistant of theirs.";
    if (device !== undefined && call.device !== device) return "It was signed for another device.";
  } else {
    const theirs = await DB.prepare(`select 1 from device where id = ? and "userId" = ? and kind = 'app'`).bind(by, user.id).first();
    if (!theirs) return "It isn't signed by a device of theirs.";
    if (device !== undefined && by !== device) return "It names another device.";
  }
  // Seen once, in one statement, so two at once can't both be the first.
  const [, seen] = await DB.batch([
    DB.prepare(`delete from "signedNonce" where at < ?`).bind(now - 2 * FRESH),
    DB.prepare(`insert into "signedNonce" (nonce, at) values (?, ?) on conflict do nothing`).bind(`${by}/${call.nonce}`, now),
  ]);
  return seen.meta.changes === 1 ? null : "It was shown before.";
}

/**
 * The network's servers that a person's keys are handed to: those its owners put on its list here (`add_server`), which
 * only this edge changes, as many as are still on the network's list (`remove_server` takes one off there). A server
 * may hold the bucket's keys, so what the bucket's list says it alone could change. Where none was kept yet, as before
 * there was this list, the network's servers as they are then are kept, once.
 */
export async function servers(): Promise<string[]> {
  const [listed, { results }] = await Promise.all([env.NETWORK.servers(), DB.prepare("select key from server").all<{ key: string }>()]);
  if (!results.length) {
    await DB.batch(listed.map((key) => DB.prepare(`insert into server (key, "createdAt") values (?, ?) on conflict do nothing`).bind(key, new Date().toISOString())));
    return listed;
  }
  const kept = new Set(results.map(({ key }) => key));
  return listed.filter((key) => kept.has(key));
}

/**
 * The network's owners, `users/<name>`, as this edge keeps them, which only an owner's signed call changes (`add_owner`,
 * `remove_owner`), the first as the network is made (`inviteOwner`): who may add a server, which is handed their
 * people's keys, so no server may say who they are. Where none was kept yet, as before there was this list, the
 * owners the network's bucket names then are kept, once.
 */
export async function owners(): Promise<string[]> {
  const kept = async () => (await DB.prepare(`select "user".name from owner join "user" on "user".id = owner."userId"`).all<{ name: string }>()).results.map(({ name }) => `users/${name}`);
  const now = await kept();
  if (now.length) return now;
  const named = (await env.NETWORK.owners()).map((owner) => owner.replace(/^users\//, ""));
  await DB.batch(named.map((name) => DB.prepare(`insert into owner ("userId", "createdAt") select id, ? from "user" where name = ? on conflict do nothing`).bind(new Date().toISOString(), name)));
  return kept();
}

/** Makes the user whose ID is `id` one of the network's owners (`owners`). */
export async function addOwner(id: string) {
  await DB.prepare(`insert into owner ("userId", "createdAt") values (?, ?) on conflict do nothing`).bind(id, new Date().toISOString()).run();
}

/** Puts the server whose key is `key` on the list of those a person's keys are handed to (`servers`). */
export async function addServer(key: string) {
  await DB.prepare(`insert into server (key, "createdAt") values (?, ?) on conflict do nothing`).bind(key, new Date().toISOString()).run();
}

/**
 * The apps of whoever the app whose key is `device` is, by their keys, who may ask their devices for something, the
 * key this edge signs their browsers' and assistants' calls with, the grants they made, and the network's servers their
 * keys are handed to.
 */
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
    edge: (await edgeKey()).public,
    grants: grants.results.map(({ arguments: given, ...grant }) => ({ ...grant, arguments: JSON.parse(given) })),
    // The servers its person's keys are handed to.
    servers: await servers(),
  };
}
