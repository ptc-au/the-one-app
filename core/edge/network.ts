// Edge network helpers and WorkerEntrypoints (`Network` and `Own`) bound to app edge Workers,
// plus device token verification (`admits`) and direct R2 bucket reads/writes.
import { WorkerEntrypoint } from "cloudflare:workers";
import { AwsClient } from "aws4fetch";
import * as bucket from "./bucket.ts";
import { bumpAccessStamp, currentAccessStamp, onAccessChange, syncAccessStamp, withAccessScope } from "./access.ts";
import { durable } from "./durable.ts";
import { front } from "./mcp/front.ts";
import { originOf } from "./platform.ts";
import { presence } from "./relay/common.ts";
import { verifiedKey, unsigned, isKey, signedBy, hex, NETWORK } from "./ask.ts";

const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

const isBlob = (key: unknown, start = false): key is string =>
  typeof key === "string" &&
  key.split("/").every((part, at, parts) => /^[^.]/.test(part) || (start && part === "" && at === parts.length - 1));

interface Token {
  list?: string;
  by?: string;
  until?: number;
  signature?: string;
}

function claims(token: string): Token {
  try {
    return JSON.parse(atob(token.replace(/-/g, "+").replace(/_/g, "/"))) ?? {};
  } catch {
    return {};
  }
}

/** Internal network helper passed to built-in edge pieces (`vault`). */
export function networkOf(env: Env) {
  return {
    forward: (message: string) => forwardTraced(env, message),
    verifiedKey: (url: string, headers: HeadersInit, body: string) => verifiedKey(new Request(url, { headers }), body),
    unsigned: (url: string, headers: HeadersInit) => Promise.resolve(unsigned(new Request(url, { headers }))),
  };
}

/** Dispatches an internal JSON-RPC request directly through the edge front door (`front`). */
async function forwardTraced(env: Env, message: string) {
  const start = Date.now();
  const call = JSON.parse(message);
  const meta = call.params?._meta ?? {};
  const parent: string | undefined = meta.traceparent;
  const traceparent = `00-${TRACE.exec(parent ?? "")?.[1] ?? hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  try {
    const from =
      typeof meta.link === "string"
        ? { link: meta.link }
        : typeof meta.device === "string"
          ? { device: meta.device, user: (await cachedDevice(env, await originOf(env), meta.device))?.who ?? null }
          : null;
    if (!from) return null;
    const answer = await front(env, { call: { id: call.id, method: call.method, params: call.params }, from, meta, traceparent, message });
    return answer !== null ? { answer } : null;
  } finally {
    console.log(JSON.stringify({ telemetry: { traceparent, parent, start, end: Date.now() } }));
  }
}

/** Service binding exposed to app edge Workers. */
export class Network extends WorkerEntrypoint<Env> {
  admits(key: string, token: string | null): Promise<Admitted | null> {
    return withAccessScope(() => admits(this.env, key, token));
  }

  forward(message: string) {
    return withAccessScope(() => forwardTraced(this.env, message));
  }

  presence(keys: string[]) {
    return presence(this.env, keys);
  }

  verifiedKey(url: string, headers: HeadersInit, body: string): Promise<string | null> {
    return verifiedKey(new Request(url, { headers }), body);
  }

  unsigned(url: string, headers: HeadersInit): Response {
    return unsigned(new Request(url, { headers }));
  }

  /** Advances the global access stamp after a Sign-In change, drops removed device sockets, and notifies active peers. */
  async accessChanged(revoked?: { devices?: string[] }): Promise<void> {
    const nextStamp = await bumpAccessStamp(this.env);
    const devices = revoked?.devices?.filter((d): d is string => typeof d === "string" && d.length > 0) ?? [];
    const removed = new Set(devices);
    const linked = await durable(this.env.PRESENCE, "network", (presence) => presence.linkedIds()).catch(() => [] as string[]);
    const remaining = linked.filter((device) => !removed.has(device));
    await Promise.allSettled([
      ...devices.map((device) => durable(this.env.LINK, device, (link) => link.disconnect(device))),
      ...(devices.length ? [durable(this.env.RELAY, "network", (relay) => relay.disconnect(devices))] : []),
      ...remaining.map((device) => durable(this.env.LINK, device, (link) => link.accessChanged(nextStamp, devices))),
    ]);
  }
}

/** Scoped R2 access for an app's edge Worker under `network/own/<app>/`. */
export class Own extends WorkerEntrypoint<Env, { app: string }> {
  async write(name: string, data: BodyInit): Promise<boolean> {
    const body = typeof data === "string" ? data : await new Response(data).arrayBuffer();
    return (await this.env.R2.put(this.key(name), body, { onlyIf: { etagDoesNotMatch: "*" } })) !== null;
  }

  async update(name: string, change: (was: string | null) => string | null | Promise<string | null>): Promise<string | null> {
    const key = this.key(name);
    for (;;) {
      const got = await this.env.R2.get(key);
      const was = got ? await got.text() : null;
      const now = await change(was);
      if (now === was || now === null) return now;
      if (await this.env.R2.put(key, now, { onlyIf: got ? { etagMatches: got.etag } : { etagDoesNotMatch: "*" } })) return now;
    }
  }

  read(name: string, range?: string): Promise<Response | null> {
    return bucket.response(this.env, this.key(name), range);
  }

  remove(name: string): Promise<void> {
    return bucket.remove(this.env, this.key(name));
  }

  key(name: string) {
    if (!isBlob(name)) throw new Error("That isn't a blob's name");
    return `${NETWORK}own/${this.ctx.props.app}/${name}`;
  }
}

export async function getKept(env: Env, key: string): Promise<ArrayBuffer | null> {
  const got = await env.R2.get(key);
  return got && got.arrayBuffer();
}

export async function putKept(env: Env, key: string, body: ArrayBuffer): Promise<void> {
  await env.R2.put(key, body);
}

export async function readBlob(env: Env, key: string): Promise<{ text: string; tag: string } | null> {
  const got = await env.R2.get(key);
  return got && { text: await got.text(), tag: got.etag };
}

export async function writeBlob(env: Env, key: string, body: string, tag: string | null): Promise<boolean> {
  return (await env.R2.put(key, body, { onlyIf: tag === null ? { etagDoesNotMatch: "*" } : { etagMatches: tag } })) !== null;
}

/** A blob's S3 URL, which `presigner` signs into a link a browser uses. */
export const blob = (env: Env, key: string) => `${env.BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;

type Admitted = { until: number };

/** Verifies an edge-signed device token (with optional per-run attestation) and checks the device is still active. */
export async function admits(env: Env, key: string, shown: string | null): Promise<Admitted | null> {
  const [token, device = key, attestation] = (shown ?? "").split(".");
  const { list, by, until, signature } = claims(token);
  if (!isKey(key) || by === undefined) return null;
  if (!(until !== undefined && until > Date.now())) return null;
  if (device !== key && !(await signedBy(device, attestation, `one/run/1\n${key}`))) return null;
  if (!(await signedBy(by, signature, `one/token/1\n${device}\n${list}\n${until}`))) return null;
  if (by !== (await edgeKey(env))) return null;
  if (env.WHO?.device && !(await cachedDevice(env, await originOf(env), device))) return null;
  return { until };
}

let signer: string | undefined;
const edgeKey = async (env: Env) => (signer ??= (await env.WHO?.machine?.())?.edge);

/** Settled-value isolate caches (never caching Promises, avoiding cross-request I/O errors),
 * validated on every request against the globally consistent R2 access stamp (`access.ts`). */
type CachedWho = { device: string; who: string; challenge?: string; session?: string; apps?: string; cookies?: string[] };
type ListedWhoDevice = { id: string; who: string; name: string; command: string | null };

const DEVICE_TTL = 5 * 60_000;
const LIST_TTL = 5 * 60_000;
const CACHE_CAP = 500;

const deviceCache = new Map<string, { value: CachedWho; until: number }>();
let ownersCache: { value: string[]; until: number } | undefined;
const devicesCache = new Map<string, { value: ListedWhoDevice[]; until: number }>();
const deviceBlobCache = new Map<string, { value: Record<string, unknown>; until: number }>();

onAccessChange(() => {
  deviceCache.clear();
  ownersCache = undefined;
  devicesCache.clear();
});

function prune<V>(map: Map<string, { value: V; until: number }>, now: number) {
  if (map.size <= CACHE_CAP) return;
  for (const [k, v] of map) if (v.until <= now) map.delete(k);
  if (map.size > CACHE_CAP) map.clear();
}

/** Looks up which user owns `device` via `WHO.device`, cached per isolate while the global access stamp matches. */
export async function cachedDevice(env: Env, origin: string, device: string): Promise<CachedWho | null> {
  if (!env.WHO?.device) return null;
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  const key = `${origin}\0${device}`;
  if (stamp !== null) {
    const hit = deviceCache.get(key);
    if (hit && hit.until > now) return hit.value;
  }
  const found = await env.WHO.device(origin, device);
  if (found && stamp !== null && currentAccessStamp() === stamp) {
    prune(deviceCache, now);
    deviceCache.set(key, { value: found, until: now + DEVICE_TTL });
  }
  return found;
}

/** Returns network owners via `WHO.owners`, cached per isolate while the global access stamp matches. */
export async function cachedOwners(env: Env): Promise<string[]> {
  if (!env.WHO?.owners) return [];
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  if (stamp !== null && ownersCache && ownersCache.until > now) return ownersCache.value;
  const found = (await env.WHO.owners()) ?? [];
  if (stamp !== null && currentAccessStamp() === stamp) {
    ownersCache = { value: found, until: now + LIST_TTL };
  }
  return found;
}

/** Returns app devices via `WHO.devices`, cached per isolate while the global access stamp matches. */
export async function cachedDevices(env: Env, user?: string): Promise<ListedWhoDevice[]> {
  if (!env.WHO?.devices) return [];
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  const key = user ?? "";
  if (stamp !== null) {
    const hit = devicesCache.get(key);
    if (hit && hit.until > now) return hit.value;
  }
  const found = (await env.WHO.devices(user)) ?? [];
  if (stamp !== null && currentAccessStamp() === stamp) {
    prune(devicesCache, now);
    devicesCache.set(key, { value: found, until: now + LIST_TTL });
  }
  return found;
}

/** Reads `<user>/devices/<device>` metadata blob, cached per isolate for 5 minutes. */
export async function cachedDeviceBlob(env: Env, key: string): Promise<Record<string, unknown>> {
  const now = Date.now();
  const hit = deviceBlobCache.get(key);
  if (hit && hit.until > now) return hit.value;
  let value: Record<string, unknown> = {};
  try {
    const raw = await readBlob(env, key);
    if (raw) value = JSON.parse(raw.text) as Record<string, unknown>;
  } catch {}
  prune(deviceBlobCache, now);
  deviceBlobCache.set(key, { value, until: now + DEVICE_TTL });
  return value;
}

const BUILD = ["build", "target", "name", "protocol", "command", "x_wing"];
const count = (build: unknown) => Number(/^[^+]*\+(\d+)/.exec(typeof build === "string" ? build : "")?.[1] ?? 0);

/** Records a device's build metadata in `<user>/devices/<device>` unless a newer build is already stored. */
export async function keepDevice(env: Env, user: string, device: string, build: Record<string, unknown> | undefined) {
  const info = Object.fromEntries(BUILD.filter((key) => build?.[key] !== undefined).map((key) => [key, build![key]]));
  const key = `${user}/devices/${device}`;
  const was = await readBlob(env, key);
  const kept = was && JSON.parse(was.text);
  // Preserve previously recorded x_wing if the token refresh payload doesn't carry one.
  if (kept?.x_wing && info.x_wing === undefined) info.x_wing = kept.x_wing;
  if (kept && (BUILD.every((name) => JSON.stringify(kept[name]) === JSON.stringify(info[name])) || count(info.build) < count(kept.build))) return;
  await writeBlob(env, key, JSON.stringify(info), was?.tag ?? null);
  deviceBlobCache.delete(key);
}

const recordedXWing = new Map<string, string>();

/** Persists a device's verified X-Wing public key in `<user>/devices/<device>`, at most once per isolate per key. */
export async function keepDeviceXWing(env: Env, user: string, device: string, xWing: string) {
  const key = `${user}/devices/${device}`;
  if (recordedXWing.get(key) === xWing) return;
  const cached = await cachedDeviceBlob(env, key);
  if (cached.x_wing === xWing) {
    recordedXWing.set(key, xWing);
    return;
  }
  const was = await readBlob(env, key);
  const kept = (was ? JSON.parse(was.text) : {}) as Record<string, unknown>;
  if (kept.x_wing !== xWing) {
    kept.x_wing = xWing;
    await writeBlob(env, key, JSON.stringify(kept), was?.tag ?? null);
    deviceBlobCache.delete(key);
  }
  recordedXWing.set(key, xWing);
}

export async function networkApp(env: Env, app: string, name: string): Promise<string | null> {
  const got = await env.R2.get(`${NETWORK}own/${app}/${name}`);
  return got && got.text();
}

let client: AwsClient | undefined;
/** The only use of the bucket's S3 keys: presigned links, which R2's binding doesn't make. */
export function presigner({ ACCESS_KEY_ID: accessKeyId, SECRET_ACCESS_KEY: secretAccessKey }: Env) {
  return (client ??= new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }));
}
