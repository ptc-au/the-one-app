// Edge network helpers and WorkerEntrypoints (`Network` and `Own`) bound to app edge Workers,
// plus device token verification (`admits`) and direct R2 bucket reads/writes.
import { WorkerEntrypoint } from "cloudflare:workers";
import { AwsClient } from "aws4fetch";
import * as bucket from "./bucket.ts";
import { bumpAccessStamp, currentAccessStamp, onAccessChange, syncAccessStamp, withAccessScope } from "./access.ts";
import { durable } from "./durable.ts";
import { LruCache } from "./lru.ts";
import { front } from "./mcp/front.ts";
import { cachedDeployedApps, originOf } from "./platform.ts";
import { presence } from "./relay/common.ts";
import { systemGrantFor } from "./system.ts";
import { verifiedKey, unsigned, isKey, signedBy, hex, NETWORK } from "./ask.ts";
import { timed } from "./trace.ts";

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

  /** Advances the global access stamp after a Sign-In change, drops removed device sockets, and pushes fresh signed member lists. */
  async accessChanged(revoked?: { devices?: string[] }): Promise<void> {
    const devices = revoked?.devices?.filter((d): d is string => typeof d === "string" && d.length > 0) ?? [];
    await broadcastAccessChanged(this.env, devices);
  }
}

/** Bumps the global access stamp, disconnects removed devices from Link & Relay, and pushes fresh signed member lists to remaining devices. */
export async function broadcastAccessChanged(env: Env, devices: string[] = []): Promise<string> {
  const nextStamp = await bumpAccessStamp(env);
  const removed = new Set(devices);
  const linked = await durable(env.PRESENCE, "network", (presence) => presence.linkedIds()).catch(() => [] as string[]);
  const remaining = linked.filter((device) => !removed.has(device));
  await Promise.allSettled([
    ...devices.map((device) => durable(env.LINK, device, (link) => link.disconnect(device))),
    ...(devices.length ? [durable(env.RELAY, "network", (relay) => relay.disconnect(devices))] : []),
    ...remaining.map(async (device) => {
      const members = await signedMembers(env, device, nextStamp).catch(() => null);
      await durable(env.LINK, device, (link) => link.accessChanged(nextStamp, devices, members));
    }),
  ]);
  return nextStamp;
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

const deviceCache = new LruCache<string, CachedWho>(CACHE_CAP);
let ownersCache: { value: string[]; until: number } | undefined;
const devicesCache = new LruCache<string, ListedWhoDevice[]>(CACHE_CAP);
const deviceBlobCache = new LruCache<string, Record<string, unknown>>(CACHE_CAP);
type MemberData = {
  devices: ListedWhoDevice[];
  owners: string[];
  grants: { who: string; id: string; device: string; tool: string; arguments: Record<string, unknown> }[];
};
let memberDataCache: { value: MemberData; until: number } | undefined;

onAccessChange(() => {
  deviceCache.clear();
  ownersCache = undefined;
  devicesCache.clear();
  memberDataCache = undefined;
});

/** Loads all active app devices, owners, and standing grants in one `WHO.memberData()` call, cached while the access stamp matches. */
async function cachedMemberData(env: Env): Promise<MemberData | null> {
  if (!env.WHO?.memberData) return null;
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  if (stamp !== null && memberDataCache && memberDataCache.until > now) return memberDataCache.value;
  const found = await env.WHO.memberData();
  if (stamp !== null && currentAccessStamp() === stamp) {
    memberDataCache = { value: found, until: now + LIST_TTL };
  }
  return found;
}

export type SignedMembers = { by: string; payload: string; signature: string };

const OS_NAMES = new Set(["macos", "ios", "android", "linux", "windows"]);

/**
 * Builds and signs the per-device network member & access directory (`one/members/1`):
 * - Owners receive all active app devices on the network; non-owners receive their own devices plus network owners' devices.
 * - Includes current `owners`, approved `system_apps`, standing `grants` for this device's user, and the current R2 `stamp`.
 * Returns `null` if `device` is revoked or sign-in signing is unavailable.
 */
export async function signedMembers(env: Env, device: string, knownStamp?: string): Promise<SignedMembers | null> {
  if (!env.WHO?.signMembers) return null;
  const stamp = knownStamp ?? (await syncAccessStamp(env));
  if (stamp === null) return null;
  const data = await cachedMemberData(env);
  if (!data) return null;
  const self = data.devices.find((d) => d.id === device);
  if (!self) return null;
  const owners = data.owners;
  const ownerSet = new Set(owners);
  const isOwner = ownerSet.has(self.who);
  const visible = isOwner ? data.devices : data.devices.filter((d) => d.who === self.who || ownerSet.has(d.who));
  const [devices, deployed] = await Promise.all([
    Promise.all(
      visible.map(async (d) => {
        const info = await cachedDeviceBlob(env, `${d.who}/devices/${d.id}`);
        const target = typeof info.target === "string" && info.target.length > 0 ? info.target : null;
        const runs = target ? target.split("-")[0] : "";
        const os = OS_NAMES.has(runs) ? runs : "web";
        const name = (typeof info.name === "string" && info.name.length > 0 ? info.name : d.name) || d.id;
        return { id: d.id, who: d.who, name, os };
      }),
    ),
    cachedDeployedApps(env).catch(() => ({ apps: [], workers: [] })),
  ]);
  const systemApps: string[] = [];
  for (const app of deployed.apps) {
    if ((await systemGrantFor(env, app)).system) systemApps.push(app.id);
  }
  systemApps.sort();
  const grants = data.grants
    .filter((g) => g.who === self.who)
    .map(({ id, device: dev, tool, arguments: args }) => ({ id, device: dev, tool, arguments: args }));
  const payload = JSON.stringify({
    version: 1,
    who: self.who,
    stamp,
    at: Date.now(),
    owners,
    system_apps: systemApps,
    devices,
    grants,
  });
  return env.WHO.signMembers(payload);
}

/** Looks up which user owns `device` via `WHO.device`, cached per isolate while the global access stamp matches. */
export async function cachedDevice(env: Env, origin: string, device: string): Promise<CachedWho | null> {
  if (!env.WHO?.device) return null;
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  const key = `${origin}\0${device}`;
  if (stamp !== null) {
    const hit = deviceCache.get(key, now);
    if (hit !== undefined) return hit;
  }
  const who = env.WHO;
  const found = await timed("WHO device", () => who.device!(origin, device));
  if (found && stamp !== null && currentAccessStamp() === stamp) {
    deviceCache.set(key, found, now + DEVICE_TTL);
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

let aboutCache: { value: { name: string; size: number }; until: number } | undefined;

/** The network's name and its icon's size via `WHO.about`, kept per isolate for a minute, as the manifest is. */
export async function cachedAbout(env: Env): Promise<{ name: string; size: number } | null> {
  if (!env.WHO?.about) return null;
  const now = Date.now();
  if (aboutCache && aboutCache.until > now) return aboutCache.value;
  const value = await env.WHO.about();
  aboutCache = { value, until: now + 60_000 };
  return value;
}

/** Returns app devices via `WHO.devices`, cached per isolate while the global access stamp matches. */
export async function cachedDevices(env: Env, user?: string): Promise<ListedWhoDevice[]> {
  if (!env.WHO?.devices) return [];
  const stamp = await syncAccessStamp(env);
  const now = Date.now();
  const key = user ?? "";
  if (stamp !== null) {
    const hit = devicesCache.get(key, now);
    if (hit !== undefined) return hit;
  }
  const found = (await env.WHO.devices(user)) ?? [];
  if (stamp !== null && currentAccessStamp() === stamp) {
    devicesCache.set(key, found, now + LIST_TTL);
  }
  return found;
}

/** Reads `<user>/devices/<device>` metadata blob, cached per isolate for 5 minutes. */
export async function cachedDeviceBlob(env: Env, key: string): Promise<Record<string, unknown>> {
  const now = Date.now();
  const hit = deviceBlobCache.get(key, now);
  if (hit !== undefined) return hit;
  let value: Record<string, unknown> = {};
  try {
    const raw = await readBlob(env, key);
    if (raw) value = JSON.parse(raw.text) as Record<string, unknown>;
  } catch {}
  deviceBlobCache.set(key, value, now + DEVICE_TTL);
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

const recordedXWing = new LruCache<string, string>(CACHE_CAP);

/** Persists a device's verified X-Wing public key in `<user>/devices/<device>`, at most once per isolate per key. */
export async function keepDeviceXWing(env: Env, user: string, device: string, xWing: string) {
  const key = `${user}/devices/${device}`;
  if (recordedXWing.get(key, 0) === xWing) return;
  const cached = await cachedDeviceBlob(env, key);
  if (cached.x_wing === xWing) {
    recordedXWing.set(key, xWing, Infinity);
    return;
  }
  const was = await readBlob(env, key);
  const kept = (was ? JSON.parse(was.text) : {}) as Record<string, unknown>;
  if (kept.x_wing !== xWing) {
    kept.x_wing = xWing;
    await writeBlob(env, key, JSON.stringify(kept), was?.tag ?? null);
    deviceBlobCache.delete(key);
  }
  recordedXWing.set(key, xWing, Infinity);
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
