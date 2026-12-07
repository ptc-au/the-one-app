// A person's proof of what they asked, which a server only passes on: their device signs each tool call it makes
// (`client::signed`), and whatever acts as them because of it, a server asking this edge or one of their devices, checks
// that it's one of their own devices that signed it, recently, and that it wasn't seen before. A server holds no key of
// theirs, so a hacked one can pass on, hold up or drop what they asked, and forge or replay nothing. A browser or an
// assistant holds no key of its own, so this edge, which knows whose each is, signs their calls for them (`attest`),
// saying whose and which it is, with a key no server holds.
import { Aes256Gcm, CipherSuite, HkdfSha256 } from "@hpke/core";
import { XWing } from "@hpke/hybridkem-x-wing";
import { bytesToHex, hexToBytes, randomBytes } from "@noble/hashes/utils.js";
import { env } from "cloudflare:workers";
import { DB, secret } from "./auth.ts";
/** How long a signed call proves anything for, either side of now: as long as the edge takes an ask's clock to be off by. */
import { FRESH } from "../../../core/edge/ask.ts";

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

/** Domain prefix for edge-signed peer grants allowing one device to call another directly over iroh. */
export const PEER_GRANT = "one/peer-grant/1\n";

/** Peer grant lifetime in ms (revocations also invalidate earlier grants immediately via the R2 access stamp). */
const PEER_GRANT_TTL = 5 * 60_000;

/** What this edge signs before a D1 snapshot's JSON payload (`signSnapshot`), so it can't be taken for a call or key. */
export const SNAPSHOT = "one/sign-in/snapshot/1\n";

/** Domain prefix for signing the recovery-key-wrapped edge secret backup (`edge-secret.json`). */
export const EDGE_SECRET_PREFIX = "one/sign-in/edge-secret/1\n";

/** A D1 snapshot as `keep` writes it to the bucket: signed by this edge's key (`edgeKey`), which no server holds. */
export interface Snapshot {
  version: 1;
  edge: string;
  payload: string;
  signature: string;
}

/** Signs `payload` (the JSON of the kept D1 tables) with this edge's key (`edgeKey`), which no server holds. */
export async function signSnapshot(payload: string): Promise<Snapshot> {
  const { key, public: edge } = await edgeKey();
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", key, text(SNAPSHOT + payload))));
  return { version: 1, edge, payload, signature };
}

/**
 * Parses and verifies `raw` (a snapshot from the bucket) against `expectedEdge`, returning its tables if valid or
 * `null` if unsigned, malformed, signed by another key, or tampered with.
 */
export async function verifySnapshot(raw: string, expectedEdge: string): Promise<Record<string, Record<string, unknown>[]> | null> {
  let parsed: Partial<Snapshot>;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    parsed.version !== 1 ||
    typeof parsed.edge !== "string" ||
    parsed.edge.toLowerCase() !== expectedEdge.toLowerCase() ||
    typeof parsed.payload !== "string" ||
    typeof parsed.signature !== "string"
  ) {
    return null;
  }
  if (!(await signedBy(parsed.edge.toLowerCase(), parsed.signature.toLowerCase(), SNAPSHOT + parsed.payload))) return null;
  let tables: unknown;
  try {
    tables = JSON.parse(parsed.payload);
  } catch {
    return null;
  }
  if (typeof tables !== "object" || tables === null || Array.isArray(tables)) return null;
  for (const rows of Object.values(tables as Record<string, unknown>)) {
    if (!Array.isArray(rows) || rows.some((row) => typeof row !== "object" || row === null || Array.isArray(row))) return null;
  }
  return tables as Record<string, Record<string, unknown>[]>;
}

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

/**
 * The key this edge signs the calls of browsers and assistants with: from its database's secret, which no server holds.
 * It, and the keys below, are kept once made, not as a promise: a promise settles only in the request that made it, so
 * another request awaiting it never gets an answer if that one ended first. A request that comes before it's kept makes its own.
 */
let signing: { key: CryptoKey; public: string } | undefined;
export const edgeKey = async () =>
  (signing ??= await (async () => {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(await secret()), "HKDF", false, ["deriveBits"]);
    const info = new TextEncoder().encode("one/edge-signs/1");
    const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info }, base, 256));
    const key = (await crypto.subtle.importKey("pkcs8", new Uint8Array([...PKCS8, ...seed]), "Ed25519", true, ["sign"])) as CryptoKey;
    const { x } = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
    return { key, public: bytesToHex(Uint8Array.from(atob(x!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))) };
  })());

/** HPKE as the encryption app's `cipher` has it: X-Wing, HKDF-SHA256 and AES-256-GCM. */
const kem = new XWing();
const kdf = new HkdfSha256();
const aead = new Aes256Gcm();
const xWing = new CipherSuite({ kem, kdf, aead });
/** An X-Wing public key's size, and its encapsulated key's, in bytes. */
const X_WING_KEY = kem.publicKeySize;
const ENCAPPED = kem.encSize;
/** What's encrypted with X-Wing starts with: its HPKE suite's IDs, two bytes each, then its encapsulated key. */
const X_WING = [kem.id, kdf.id, aead.id].flatMap((id) => [id >> 8, id & 0xff]);
const text = (what: string) => new TextEncoder().encode(what);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unbase64 = (what: string) => Uint8Array.from(atob(what), (char) => char.charCodeAt(0));

/**
 * This edge's X-Wing key, which a device encrypts what it sends it by way of a server to (`client::resolve`'s `edge`),
 * so the server passes it on and reads nothing of it: from its database's secret, which no server holds, as its
 * signing key is, and published as a machine publishes its own (`client::sealed::x_wing`), signed by that key.
 */
let opening: { seed: Uint8Array; published: string } | undefined;
const edgeXWing = async () =>
  (opening ??= await (async () => {
    const base = await crypto.subtle.importKey("raw", text(await secret()), "HKDF", false, ["deriveBits"]);
    const seed = new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text("one/edge-x-wing/1") }, base, 256));
    const { publicKey } = await kem.generateKeyPairDerand(seed);
    const key = new Uint8Array(await kem.serializePublicKey(publicKey));
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", (await edgeKey()).key, new Uint8Array([...text("one/encryption/2/x-wing\n"), ...key])));
    return { seed, published: base64(new Uint8Array([...key, ...signature])) };
  })());

/** What a device encrypted to this edge (`edgeXWing`) for what `about` says, or null where it isn't that. */
export async function opened(sealed: string, about: string): Promise<Uint8Array | null> {
  try {
    const bytes = unbase64(sealed);
    if (bytes.length <= X_WING.length + ENCAPPED || !X_WING.every((byte, at) => bytes[at] === byte)) return null;
    const recipientKey = await xWing.kem.deserializePrivateKey((await edgeXWing()).seed.slice().buffer);
    const enc = bytes.slice(X_WING.length, X_WING.length + ENCAPPED);
    return new Uint8Array(await xWing.open({ recipientKey, enc, info: text(about) }, bytes.slice(X_WING.length + ENCAPPED)));
  } catch {
    return null;
  }
}

/** `data` encrypted with AES-256-GCM by the key `key` (base64) for what `about` says: its 12-byte nonce, then that. */
export async function sealedWith(key: string, about: string, data: string) {
  const aes = await crypto.subtle.importKey("raw", unbase64(key), "AES-GCM", false, ["encrypt"]);
  const iv = randomBytes(12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: text(about) }, aes, text(data)));
  return base64(new Uint8Array([...iv, ...sealed]));
}

/** A tool call that the browser or assistant `device`, which is `who`'s (`users/<name>`), makes, signed by this edge for it. */
export async function attest(who: string, device: string, name: string, args: Record<string, unknown>): Promise<Signed> {
  const { key, public: by } = await edgeKey();
  const payload = JSON.stringify({ name, arguments: args, at: Date.now(), nonce: bytesToHex(randomBytes(16)), who, device });
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(SIGNED + payload))));
  return { by, payload, signature };
}

/** Signs a short-lived peer grant authorizing `caller` to invoke device tools on `target` over iroh. */
export async function peerGrant(caller: string, target: string, who: string, stamp: string): Promise<Signed> {
  const { key, public: by } = await edgeKey();
  const at = Date.now();
  const payload = JSON.stringify({ caller, target, who, stamp, at, exp: at + PEER_GRANT_TTL, nonce: bytesToHex(randomBytes(16)) });
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(PEER_GRANT + payload))));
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
 * The machines a person's keys are handed to: this edge alone, which hands an artifact's to a server for a call of its
 * owner's (`keysOpened`). No server changes it, so a device hands none to a server, whatever a server says.
 */
export async function holders() {
  return [(await edgeKey()).public];
}

/**
 * The network's owners, `users/<name>`, as this edge keeps them, which only an owner's signed call changes (`add_owner`,
 * `remove_owner`), the first as the network is made (`inviteOwner`): who may add a server, so no server may say who
 * they are.
 */
export async function owners(): Promise<string[]> {
  const { results } = await DB.prepare(`select "user".name from owner join "user" on "user".id = owner."userId"`).all<{ name: string }>();
  return results.map(({ name }) => `users/${name}`);
}

/** Makes the user whose ID is `id` one of the network's owners (`owners`). */
export async function addOwner(id: string) {
  await DB.prepare(`insert into owner ("userId", "createdAt") values (?, ?) on conflict do nothing`).bind(id, new Date().toISOString()).run();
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
    // What a device encrypts to this edge with, by way of a server (`edgeXWing`).
    x_wing: (await edgeXWing()).published,
    grants: grants.results.map(({ arguments: given, ...grant }) => ({ ...grant, arguments: JSON.parse(given) })),
    // The machines its person's keys are handed to (`holders`).
    servers: await holders(),
  };
}

/** Who signed a call: the person (`users/<name>`) and their device, an app's key or the browser or assistant this edge signed it for. */
export interface Signer {
  who: string;
  device: string;
}

/**
 * What a signed call says of whoever asked: `why` it doesn't show `owner` asking, or null where it does, who signed
 * it (`signer`), and, where it names what it may use (`uses`, `one/signed/1`'s bound form), that and the call's own
 * name for spending each once (`call`: its device and nonce).
 */
export interface Asking {
  why: string | null;
  signer?: Signer;
  uses?: unknown[];
  call?: string;
}

/** Why a network item's use was signed by a member who isn't an owner: `vaultFetch` allows it only where they're the subject. */
export const NOT_AN_OWNER = "it was signed by someone who isn't an owner";

/**
 * Whether `signed` shows whoever `owner` is (`users/<name>`, `network` or `groups/<name>`) asking just now: a call one
 * of their own apps signed, or this edge for a browser or assistant of theirs, within `FRESH` of now. The network's is
 * its owners' to ask, and a group's any person's here: whether they're in it is the Vault's edge's to ask a server
 * (`vaultFetch`), as this edge doesn't know who is in a group. It isn't spent as `proves` spends it, since one call may
 * use a secret as often as it needs, unless it names what it may use (`uses`), each of which its route spends once.
 */
async function asking(signed: unknown, owner: string): Promise<Asking> {
  const { by, payload, signature } = (signed ?? {}) as Partial<Signed>;
  if (typeof payload !== "string" || !(await signedBy(by, signature, SIGNED + payload))) return { why: "nothing a device signed says it was asked" };
  let call: Call & { uses?: unknown };
  try {
    call = JSON.parse(payload);
  } catch {
    return { why: "what was signed isn't a call" };
  }
  if (!(Math.abs(Date.now() - Number(call.at)) <= FRESH)) return { why: "it was signed too long ago" };
  const bound = Array.isArray(call.uses) && typeof call.nonce === "string" && call.nonce.length >= 16 ? { uses: call.uses, call: `${by}/${call.nonce}` } : {};
  // In a network being built, which its edge alone knows, one device acts as each of its people (`ONE_AS`).
  if (env.BUILDING === true) return { why: null, ...bound };
  const people = owner.startsWith("users/") ? [owner] : owner === "network" ? await owners() : null;
  let signer: Signer;
  if (by === (await edgeKey()).public) {
    if (typeof call.who !== "string" || typeof call.device !== "string") return { why: "it isn't signed for a browser or assistant" };
    signer = { who: call.who, device: call.device };
  } else {
    const { results } = await DB.prepare(`select "user".name from device join "user" on "user".id = device."userId" where device.id = ? and device.kind = 'app'`)
      .bind(by)
      .all<{ name: string }>();
    if (!results.length) return { why: "it isn't signed by a person's device" };
    signer = { who: `users/${results[0].name}`, device: by! };
  }
  if (people === null || people.includes(signer.who)) return { why: null, signer, ...bound };
  return { why: owner === "network" ? NOT_AN_OWNER : "it was signed by someone else", signer, ...bound };
}

/**
 * Whether `key` (a bound call's use, or a server's request's nonce) is spent here for the first time, so it's spent
 * once: kept until it's stale, as `proves` keeps a nonce.
 */
export async function spent(key: string): Promise<boolean> {
  const now = Date.now();
  const [, seen] = await DB.batch([
    DB.prepare(`delete from "signedNonce" where at < ?`).bind(now - 2 * FRESH),
    DB.prepare(`insert into "signedNonce" (nonce, at) values (?, ?) on conflict do nothing`).bind(key, now),
  ]);
  return seen.meta.changes === 1;
}

/** Whether one of `owner`'s people granted the network's servers the use of the Vault item `artifact` while nobody asks (`grant`). */
async function granted(owner: string, artifact: string) {
  const people = owner.startsWith("users/") ? [owner] : owner === "network" ? await owners() : [];
  if (!people.length) return false;
  const names = people.map((person) => person.replace(/^users\//, ""));
  const found = await DB.prepare(
    `select 1 from "grant" join "user" on "user".id = "grant"."userId" where "grant".tool = 'vault_use' and json_extract("grant".arguments, '$.item') = ? and "user".name in (${names.map(() => "?").join(", ")})`,
  )
    .bind(artifact, ...names)
    .first();
  return found !== null;
}

/** What a Vault item's field is sealed for, to this edge (`vaultSealed`): the item's artifact, and the field. */
const vaultAbout = (artifact: string, field: string) => `one/vault/1/field\n${artifact}\n${field}`;
/** Whose a Vault item is, by its artifact (`<owner>/made/vault/<id>`). */
export const vaultOwner = (artifact: string) => artifact.match(/^((?:users|groups)\/[^/]+|network)\/made\/vault\/[^/]+$/)?.[1] ?? null;

/**
 * A Vault item's field's value, for the websites `hosts` alone, encrypted to this edge, which alone opens it
 * (`vaultOpened`): `made` where this edge made it just now, as a sign-in's tokens, which says when.
 */
export async function vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number) {
  const { published } = await edgeXWing();
  const recipientPublicKey = await xWing.kem.deserializePublicKey(unbase64(published).slice(0, X_WING_KEY).buffer);
  const sealed = await xWing.seal({ recipientPublicKey, info: text(vaultAbout(artifact, field)) }, text(JSON.stringify({ value, hosts, ...(made && { made }) })));
  return base64(new Uint8Array([...X_WING, ...new Uint8Array(sealed.enc), ...new Uint8Array(sealed.ct)]));
}

/** What a server's environment value is sealed for, to this edge: its name (`environmentSealed`). */
const environmentAbout = (name: string) => `one/edge/environment/1\n${name}`;

/** A value of the servers' environment, encrypted to this edge, which alone opens it (`environmentOpened`), for the one name. */
export async function environmentSealed(name: string, value: string) {
  const { published } = await edgeXWing();
  const recipientPublicKey = await xWing.kem.deserializePublicKey(unbase64(published).slice(0, X_WING_KEY).buffer);
  const sealed = await xWing.seal({ recipientPublicKey, info: text(environmentAbout(name)) }, text(value));
  return base64(new Uint8Array([...X_WING, ...new Uint8Array(sealed.enc), ...new Uint8Array(sealed.ct)]));
}

/** A value `environmentSealed` sealed for `name`, or `null` where it isn't that. */
export async function environmentOpened(name: string, sealed: string) {
  const bytes = await opened(sealed, environmentAbout(name));
  return bytes ? new TextDecoder().decode(bytes) : null;
}

/** Returns whether `artifact` is grandfathered in `vaultWaiting` (used unsigned before the edge began refusing unsigned calls). */
async function waiting(artifact: string) {
  return (await DB.prepare(`select 1 from "vaultWaiting" where artifact = ?`).bind(artifact).first()) !== null;
}

/** How long freshly issued OAuth tokens can be moved to their target item without a device signature (browser callback has no device). */
const MOVED = 10 * 60_000;

/**
 * Unseals a Vault item field for a signed owner call or a `vault_use` grant.
 * Unproven calls are refused unless the item is in `vaultWaiting` (opened with `unproven` until the owner answers)
 * or it is a `network` item signed by a non-owner member (`NOT_AN_OWNER`, where callers verify the signer matches the subject/actor).
 * When `moving` is true, tokens minted by this edge within `MOVED` can be re-sealed to their item without a signature.
 */
export async function vaultOpened(
  artifact: string,
  field: string,
  sealed: string,
  signed: unknown,
  moving = false,
): Promise<({ value: string; hosts: string[]; unproven?: string } & Omit<Asking, "why">) | { error: string; unproven?: string }> {
  const owner = vaultOwner(artifact);
  if (!owner) return { error: "That isn't a Vault item." };
  // Device-tier items are end-to-end encrypted to the user's devices; the edge holds no key for them and refuses to open them.
  if (sealed.trimStart().startsWith("{")) {
    return { error: "This item is stored on your devices alone and can't be opened by the edge." };
  }
  const opened_ = await opened(sealed, vaultAbout(artifact, field));
  if (!opened_) return { error: `That isn't ${field} of that item, sealed to this edge.` };
  const { value, hosts, made } = JSON.parse(new TextDecoder().decode(opened_)) as { value: string; hosts: string[]; made?: number };
  if (moving && typeof made === "number" && Date.now() - made <= MOVED) return { value, hosts };
  const { why, ...said } = signed === undefined || signed === null ? { why: "nothing a device signed says it was asked" } : await asking(signed, owner);
  if (!why || (await granted(owner, artifact))) return { value, hosts, ...said };
  if (why === NOT_AN_OWNER || (await waiting(artifact))) return { value, hosts, unproven: why, ...said };
  return { error: "Its person hasn't allowed it to be used while they're away.", unproven: why };
}

/**
 * Unwraps a secret field transferred from a person's device when moving an item from device tier to cloud tier.
 * Requires a fresh owner-signed call; only opens ciphertext bound to `one/vault/2/to-cloud\n<artifact>\n<field>`.
 */
export async function vaultToCloud(
  artifact: string,
  field: string,
  transferSealed: string,
  signed: unknown,
): Promise<{ value: string; hosts: string[] } | { error: string }> {
  const owner = vaultOwner(artifact);
  if (!owner) return { error: "That isn't a Vault item." };
  const { why } = signed === undefined || signed === null ? { why: "nothing a device signed says it was asked" } : await asking(signed, owner);
  if (why) return { error: `Moving to Cloud requires a signed call from one of your devices (${why}).` };
  const opened_ = await opened(transferSealed, `one/vault/2/to-cloud\n${artifact}\n${field}`);
  if (!opened_) return { error: `That wasn't encrypted to this edge for moving ${field} to Cloud.` };
  const parsed = JSON.parse(new TextDecoder().decode(opened_)) as { value?: unknown; hosts?: unknown };
  if (typeof parsed.value !== "string") return { error: "Invalid transfer payload." };
  const hosts = Array.isArray(parsed.hosts) ? parsed.hosts.filter((h): h is string => typeof h === "string") : [];
  return { value: parsed.value, hosts };
}

/**
 * What a device encrypted to this edge as its person typed it (`client::resolve`'s `edge`), opened only where the call
 * that carried it is theirs: what they signed has it among its arguments. `null` where it isn't.
 */
export async function typedOpened(sealed: string, signed: unknown, owner: string): Promise<{ value: string; unproven?: string } | null> {
  const opened_ = await opened(sealed, "one/edge/1");
  if (!opened_) return null;
  const value = new TextDecoder().decode(opened_);
  const { payload } = (signed ?? {}) as Partial<Signed>;
  const carried = typeof payload === "string" && payload.includes(JSON.stringify(sealed));
  const why = !carried ? "what was signed doesn't carry it" : (await asking(signed, owner)).why;
  return why ? { value, unproven: why } : { value };
}

/** `data`, encrypted to the device `device` with the X-Wing key it published (`x_wing`), which it's checked to have signed, for what `about` says. */
export async function sealedTo(device: string, published: string, about: string, data: string | Uint8Array) {
  const bytes = unbase64(published);
  const key = bytes.slice(0, X_WING_KEY);
  if (!(await verifiesXWing(device, key, bytes.slice(X_WING_KEY)))) throw new Error("That isn't an X-Wing key that device published.");
  const recipientPublicKey = await xWing.kem.deserializePublicKey(key.slice().buffer);
  const sealed = await xWing.seal({ recipientPublicKey, info: text(about) }, typeof data === "string" ? text(data) : data);
  return base64(new Uint8Array([...X_WING, ...new Uint8Array(sealed.enc), ...new Uint8Array(sealed.ct)]));
}

/** How long a device's token lasts, in ms: it asks for its next one as it ends. */
const TOKEN = 60 * 60 * 1000;

/**
 * A token saying `device` is one of the network's own until an hour from now, signed by this edge's key, which the edge
 * admits it by (`admits` in `core/edge/network.ts`): base64url of `{list, by, until, signature}`.
 */
export async function token(device: string) {
  const { key, public: by } = await edgeKey();
  const [list, until] = ["network/", Date.now() + TOKEN];
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", key, text(`one/token/1\n${device}\n${list}\n${until}`))));
  return base64(text(JSON.stringify({ list, by, until, signature }))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** This edge as a machine is encrypted to: its key and the X-Wing key it published (`edgeXWing`). */
export async function machine() {
  return { edge: (await edgeKey()).public, x_wing: (await edgeXWing()).published };
}

/** What an encrypted artifact's keys are encrypted to a machine for, as the encryption app's `cipher::for_server` says. */
const keysAbout = (keyed: string, machine: string) => `one/encryption/1/keys\n${keyed}\n${machine}`;

/**
 * An encrypted artifact's keys, which a server that held them encrypted to this edge (`slot`), encrypted again to the
 * server `server` with the X-Wing key it published, for it to hold for a call of the artifact's owner's (`asking`)
 * alone. Whose it is is the name its keys were made under, `keyed`, which `slot` is bound to. It says who signed the
 * call (`signer`), for the encryption app's edge to ask whether they're in a group now. Asked for nobody's call,
 * it says why in `unproven`, which the encryption app's edge reports, until no server asks so (expand, by
 * `core/protocol.json`).
 */
export async function keysOpened(keyed: string, slot: string, server: string, published: string, signed: unknown) {
  const owner = keyed.match(/^((?:users|groups)\/[^/]+|network)\//)?.[1];
  const keys = owner ? await opened(slot, keysAbout(keyed, (await edgeKey()).public)) : null;
  if (!keys) return { error: "Those aren't an artifact's keys, encrypted to this edge for it." };
  const { why, signer } = signed === undefined || signed === null ? { why: "nothing a device signed says it was asked" } : await asking(signed, owner!);
  const sealed = await sealedTo(server, published, keysAbout(keyed, server), keys);
  return why && !(await keysGranted(owner!, keyed)) ? { sealed, unproven: why, signer } : { sealed, signer };
}

/**
 * Whether what `owner`'s people granted covers the keys of the artifact `keyed` while nobody asks: a Vault's own
 * database (`<owner>/made/vault/items`), which a job that uses one of its items reads that item from, where they
 * granted the use of one of them (`granted`), or one waits for their answer (`waiting`).
 */
async function keysGranted(owner: string, keyed: string) {
  if (keyed !== `${owner}/made/vault/items`) return false;
  const people = owner.startsWith("users/") ? [owner] : owner === "network" ? await owners() : [];
  if (!people.length) return false;
  const names = people.map((person) => person.replace(/^users\//, ""));
  const found = await DB.prepare(
    `select 1 from "grant" join "user" on "user".id = "grant"."userId" where "grant".tool = 'vault_use' and json_extract("grant".arguments, '$.item') like ? and "user".name in (${names.map(() => "?").join(", ")})
     union all select 1 from "vaultWaiting" where artifact like ? limit 1`,
  )
    .bind(`${owner}/made/vault/%`, ...names, `${owner}/made/vault/%`)
    .first();
  return found !== null;
}

/** What a device encrypts a secret its person typed to a machine for, as the encryption app's `cipher::for_secret` says. */
const secretAbout = (machine: string) => `one/encryption/1/secret\n${machine}`;

/**
 * A secret a device encrypted to this edge as its person typed it into an input of the format `secret` (`sealed`, as
 * `device.rs`'s `secret` seals one to each machine that opens what it's kept in), encrypted again to the server
 * `server`, for a call of `owner`'s (`asking`) alone, as servers no longer open what it's kept in and this edge does.
 * Asked for nobody's call, it says why in `unproven`, which the encryption app's edge reports (expand, by
 * `core/protocol.json`).
 */
export async function secretOpened(sealed: string, server: string, published: string, signed: unknown, owner: string) {
  const secret = await opened(sealed, secretAbout((await edgeKey()).public));
  if (!secret) return { error: "That isn't a secret a device encrypted to this edge." };
  const { why, signer } = signed === undefined || signed === null ? { why: "nothing a device signed says it was asked" } : await asking(signed, owner);
  const resealed = await sealedTo(server, published, secretAbout(server), secret);
  return why ? { sealed: resealed, unproven: why, signer } : { sealed: resealed, signer };
}

/** Verifies that `signature` is `signer`'s Ed25519 signature over the owner recovery X-Wing public key. */
async function verifiesOwnerXWing(signer: string, key: Uint8Array, signature: Uint8Array) {
  if (!/^[0-9a-f]{64}$/.test(signer) || signature.length !== 64) return false;
  try {
    const verifying = await crypto.subtle.importKey("raw", hexToBytes(signer), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", verifying, signature, new Uint8Array([...text("one/encryption/1/owner-x-wing\n"), ...key]));
  } catch {
    return false;
  }
}

/**
 * Wraps the current edge wrapping secret (`secret()`) to the network recovery key's X-Wing public key,
 * returning an edge-signed envelope suitable for R2 backup (`network/own/sign-in/edge-secret.json`).
 * Never exposes the plaintext secret; includes only the first 16 hex chars of its SHA-256 for verification.
 */
export async function wrapEdgeSecret(recoveryXWing: string, signer: string, check: string): Promise<Snapshot> {
  const bytes = unbase64(recoveryXWing);
  if (bytes.length !== X_WING_KEY + 64) throw new Error("Recovery X-Wing key has an invalid length.");
  const pubKey = bytes.slice(0, X_WING_KEY);
  const sig = bytes.slice(X_WING_KEY);
  if (!(await verifiesOwnerXWing(signer.toLowerCase(), pubKey, sig))) {
    throw new Error("Recovery X-Wing key signature did not verify against signer.");
  }
  const currentSecret = await secret();
  const edge = await edgeKey();
  const recipientPublicKey = await xWing.kem.deserializePublicKey(pubKey.slice().buffer);
  const info = text(`${EDGE_SECRET_PREFIX}${edge.public}`);
  const sealed = await xWing.seal({ recipientPublicKey, info }, text(currentSecret));
  const sealedB64 = base64(new Uint8Array([...X_WING, ...new Uint8Array(sealed.enc), ...new Uint8Array(sealed.ct)]));
  const hash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", text(currentSecret)))).slice(0, 16);
  const payload = JSON.stringify({
    version: 1,
    edge: edge.public,
    check,
    signer: signer.toLowerCase(),
    sha256: hash,
    sealed: sealedB64,
  });
  const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", edge.key, text(EDGE_SECRET_PREFIX + payload))));
  return { version: 1, edge: edge.public, payload, signature };
}

/** Reports which source (`worker_secret` or `d1`) supplies `secret()`, plus public edge key and secret SHA-256 prefix (never the secret itself). */
export async function secretInfo(): Promise<{ source: "worker_secret" | "d1"; edge: string; sha256: string }> {
  const currentSecret = await secret();
  const edge = (await edgeKey()).public;
  const sha256 = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", text(currentSecret)))).slice(0, 16);
  return { source: env.EDGE_SECRET ? "worker_secret" : "d1", edge, sha256 };
}

/** Whether `signature` is the machine `device`'s over its X-Wing key `key`, as `client::sealed::x_wing` signs it. */
async function verifiesXWing(device: string, key: Uint8Array, signature: Uint8Array) {
  if (!/^[0-9a-f]{64}$/.test(device) || signature.length !== 64) return false;
  try {
    const verifying = await crypto.subtle.importKey("raw", hexToBytes(device), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", verifying, signature, new Uint8Array([...text("one/encryption/2/x-wing\n"), ...key]));
  } catch {
    return false;
  }
}
