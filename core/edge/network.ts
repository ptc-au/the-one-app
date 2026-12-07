// The network's servers and clients, as the rest of the edge needs them: who the network's servers are (`servers`),
// whether a key is one of the network's own (`admits`), what an app's part is given of them (`Network`) and the blobs
// an app's part writes for its app's servers (`Own`), the active-server lookup (`/network/server`), a call of an app on
// Workers a server passes on (`/network/actor`), and the few blobs the edge itself reads (`networkApp`, `latestTelemetry`). The edge holds the network's bucket credentials
// for those. A server doesn't ask it for the bucket: each holds credentials for its network's bucket itself and sends
// S3's conditional requests (`If-Match`, `If-None-Match`) to it directly, as `core/runtime/src/database/bucket.rs` does.
import { WorkerEntrypoint } from "cloudflare:workers";
import { forward, notify } from "./origin.ts";
import { presence } from "./relay/common.ts";
import { durable } from "./durable.ts";
import { AwsClient } from "aws4fetch";
import { verifiedKey, unsigned, isKey, signedBy, hex, NETWORK } from "./ask.ts";
import { isService, service } from "./service.ts";
import type { ActorCall, Caller, Move } from "./actor/actor.ts";
import { deployTool, updateTool } from "./deploy/authorize.ts";
import { agentSkillsOf, searchOf, skillsOf } from "./deploy/service.ts";
import { problem } from "./status.ts";

/** A W3C `traceparent`: its trace and span. */
const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/**
 * How long, in milliseconds, the list of servers read from the bucket is believed in one copy of the edge. Cloudflare
 * runs dozens, so this bounds how long after the list changes one still admits a server taken off it.
 */
const KEPT = 30_000;
/** How long, in milliseconds, a list read is surely not looked for again for a key it lacks: one request for each such key, at most, each second. */
const ADDED = 1_000;
/**
 * A key is parts joined by `/`, none empty or starting with a dot: a `..` would leave the prefix that says whose
 * it is. What's listed is the start of a key, so its last part can be empty.
 */
const isBlob = (key: unknown, start = false): key is string =>
  typeof key === "string" &&
  key.split("/").every((part, at, parts) => /^[^.]/.test(part) || (start && part === "" && at === parts.length - 1));

/** What a token says: a server's names a list it's on, and a device's is signed by a server for a while. */
interface Token {
  list?: string
  by?: string
  until?: number
  signature?: string
}

/** What a token says, or nothing if it isn't one. */
function claims(token: string): Token {
  try {
    return JSON.parse(atob(token.replace(/-/g, "+").replace(/_/g, "/"))) ?? {};
  } catch {
    return {};
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const body = await request.text();
    const by = await verifiedKey(request, body);
    if (!by) return unsigned(request);
    if (pathname === "/network/server" && request.method === "GET") {
      if (!(await admits(env, by, request.headers.get("one-token")))) return problem(403, "This network doesn't know you");
      using active = await durable(env.PRESENCE, "network", (presence) => presence.activeServer());
      return Response.json({
        server: active.key,
        ready: active.ready,
        epoch: active.epoch,
        servers: await servers(env),
      });
    }
    // Clients on protocol <= 11 ask here; remove once core/protocol.json's oldest is past 11.
    if (pathname === "/presigner/servers" && request.method === "GET") {
      if (!(await admits(env, by, request.headers.get("one-token")))) return problem(403, "This network doesn't know you");
      return Response.json({ servers: await servers(env) });
    }
    // A call of an app's function a server runs on Workers, which it has decided may run (`actor/actor.ts`).
    if (pathname === "/network/actor" && request.method === "POST") {
      if (!(await servers(env, by)).includes(by)) return problem(403, "Only the network's servers run its apps' Actors");
      const call: ActorCall = JSON.parse(body);
      // Normalize legacy 16-char UI hash codes from servers to `<commit>.<generation>` so edge and server calls share one facet id.
      if (call.code && !call.code.includes(".")) {
        const built = await durable(env.DEPLOY, "network", (d) => (d as unknown as { app(name: string): Promise<{ code?: string } | null> }).app(call.app)).catch(() => null);
        if (built?.code) call.code = built.code;
      }
      // Not tried again: a mutation that ran once isn't run twice. What failed here is the call's failure, said as the
      // app's code's would be.
      const answer = await durable(env.ACTORS, `${call.app}/${call.name}`, (actor) => actor.run(call), { repeat: false }).catch((error: Error) => ({
        error: JSON.stringify({ name: "Error", message: `${call.app}'s Actor on Workers failed: ${error.message}` }),
      }));
      return Response.json(answer);
    }
    // `deploy` and `apps_update` forwarded by a server (e.g. a CLI over iroh), authorized and run on the edge (`deploy/authorize.ts`).
    if (pathname === "/network/deploy" && request.method === "POST") {
      if (!(await servers(env, by)).includes(by)) return problem(403, "Only the network's servers deploy its apps");
      const { tool, args, subject, actor, caller } = JSON.parse(body) as {
        tool: string;
        args?: Record<string, unknown>;
        subject: string | null;
        actor: string | null;
        caller: Caller;
      };
      const whose = { app: "deploy", subject, actor, caller };
      try {
        const value =
          tool === "apps_update"
            ? await updateTool(env, String(args?.name ?? ""), whose)
            : await deployTool(env, String(args?.name ?? ""), args ?? {}, whose);
        return Response.json({ value });
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        try {
          const parsed = JSON.parse(raw) as { message?: string };
          if (typeof parsed?.message === "string") return Response.json({ refused: parsed.message });
        } catch {}
        return Response.json({ refused: raw });
      }
    }
    // What the apps the network has deployed say, which a server asks as it answers `skills`, `agent_files` and `search`.
    if (pathname === "/network/skills" || pathname === "/network/agent-skills" || pathname === "/network/search") {
      if (!(await servers(env, by)).includes(by)) return problem(403, "Only the network's servers ask what its apps say");
      const call = JSON.parse(body);
      const answer = pathname === "/network/skills" ? await skillsOf(env, call) : pathname === "/network/search" ? { value: await searchOf(env, call) } : { value: await agentSkillsOf(env, call) };
      return Response.json(answer);
    }
    // A message of a move of an Actor's database to Workers (`apps_move_data`).
    if (pathname === "/network/move" && request.method === "POST") {
      if (!(await servers(env, by)).includes(by)) return problem(403, "Only the network's servers move its apps' Actors");
      const call: Move = JSON.parse(body);
      const answer = await durable(env.ACTORS, `${call.app}/${call.name}`, (actor) => actor.move(call)).catch((error: Error) => ({ failed: error.message }));
      return Response.json(answer);
    }
    // A call of one of the network's own services a server runs on Workers (`encryption/keeper.ts`), or a message of a move
    // of its owner's database there (`apps_move_data`).
    if ((pathname === "/network/service" || pathname === "/network/service/move") && request.method === "POST") {
      if (!(await servers(env, by)).includes(by)) return problem(403, "Only the network's servers run its services");
      const call: { service: string; subject: string | null; message?: unknown } = JSON.parse(body);
      if (!isService(call.service)) return problem(404, `The network's edge has no service ${call.service}`);
      const answer = await service(env, pathname.endsWith("/move"), { ...call, service: call.service });
      return Response.json(answer);
    }
    return problem(404, "The network's active server is at /network/server");
  },
} satisfies ExportedHandler<Env>;

/** What an internal piece of the edge (`vault`, `encryption`) asks of the network: the same operations `Network` exposes to app parts. */
export function networkOf(env: Env) {
  return {
    servers: () => servers(env),
    forward: (message: string) => forwardTraced(env, message),
    verifiedKey: (url: string, headers: HeadersInit, body: string) => verifiedKey(new Request(url, { headers }), body),
    unsigned: (url: string, headers: HeadersInit) => Promise.resolve(unsigned(new Request(url, { headers }))),
  };
}

async function forwardTraced(env: Env, message: string) {
  const start = Date.now();
  const call = JSON.parse(message);
  const parent: string | undefined = call.params?._meta?.traceparent;
  const traceparent = `00-${TRACE.exec(parent ?? "")?.[1] ?? hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  try {
    const forwarded = await forward(env, JSON.stringify({ ...call, params: { ...call.params, _meta: { ...call.params?._meta, traceparent } } }));
    return "answer" in forwarded ? forwarded : null;
  } finally {
    console.log(JSON.stringify({ telemetry: { traceparent, parent, start, end: Date.now() } }));
  }
}

/** The network's servers, for an app's part: who they are, a call passed to one, what's told them, and who's here. */
export class Network extends WorkerEntrypoint<Env> {
  /** The keys of the network's servers. */
  servers(): Promise<string[]> {
    return servers(this.env);
  }

  /** Whether `key` is one of the network's own, by the token it shows: `null`, or `{until}` for a token that ends. */
  admits(key: string, token: string | null): Promise<Admitted | null> {
    return admits(this.env, key, token);
  }

  /**
   * Puts the server whose key is `key` on the network's list, which Sign-In asks for an owner of the network whose
   * device signed it (`add_server`). A server holds the bucket's credentials, so nothing in the bucket stops it writing
   * the list; the network's owners add servers through here, and the edge hands a server people's keys (`encryption`) by the
   * list's word only.
   */
  async addServer(key: string): Promise<void> {
    if (!isKey(key)) throw new Error("That isn't a server's key.");
    const at = blob(this.env, `${NETWORK}servers`);
    for (;;) {
      const got = await bucket(this.env).fetch(at);
      if (!got.ok && got.status !== 404) throw new Error(`The bucket answered ${got.status} for ${NETWORK}servers`);
      const was: string[] | null = got.ok ? await got.json() : null;
      if (was?.includes(key)) return;
      const condition: Record<string, string> = was === null ? { "if-none-match": "*" } : { "if-match": got.headers.get("etag")! };
      const wrote = await bucket(this.env).fetch(at, { method: "PUT", body: JSON.stringify([...(was ?? []), key]), headers: condition });
      if (wrote.ok) return void (kept = undefined);
      if (wrote.status !== 412) throw new Error(`The bucket answered ${wrote.status} for ${NETWORK}servers`);
    }
  }

  /**
   * Passes a call to one of the network's servers and gives its answer, or `null` where none answered. It's a span of
   * its own, under the part's, which the server's is under in turn (W3C's Trace Context), from here to the answer: the
   * call lives on past it while its connections close, which isn't the call's.
   */
  forward(message: string) {
    return forwardTraced(this.env, message);
  }

  /** Tells the network's servers `message`, a JSON-RPC notification (`origin.ts`). */
  notify(message: string): Promise<void> {
    return notify(this.env, message);
  }

  /** Whether each of `keys`, servers' and devices', is here (`Presence`), or `null` for one never seen. */
  presence(keys: string[]) {
    return presence(this.env, keys);
  }

  /** Where the bucket is, as R2 says (`oc`, `apac`, `wnam`, ...), or `null` where it's up to R2. */
  async location(): Promise<string | null> {
    const got = await bucket(this.env).fetch(`${this.env.BUCKET}?location`);
    return (got.ok && /<LocationConstraint[^>]*>([^<]+)</.exec(await got.text())?.[1]) || null;
  }

  /** The key that signed what was asked at `url` with `body`, by the `one-` headers it came with, or null. */
  verifiedKey(url: string, headers: HeadersInit, body: string): Promise<string | null> {
    return verifiedKey(new Request(url, { headers }), body);
  }

  /**
   * The answer to what was asked at `url` with `headers` whose signature `verifiedKey` refused, as the edge gives it
   * (`unsigned`), by which a server whose clock is off corrects it (`core/runtime/src/bindings/edge.rs`).
   */
  unsigned(url: string, headers: HeadersInit): Response {
    return unsigned(new Request(url, { headers }));
  }
}

/**
 * An app's edge function keeps blobs in its app's own artifact for the network, which is where its
 * app's servers read them, and reaches nothing else in the bucket. Which app is said by the binding it was
 * given (`props`), which only whoever deploys the edge sets.
 */
export class Own extends WorkerEntrypoint<Env, { app: string }> {
  /** Writes the blob `name`, only if there's none. Gives whether it wrote it. */
  async write(name: string, data: BodyInit): Promise<boolean> {
    const wrote = await bucket(this.env).fetch(this.blob(name), { method: "PUT", body: data, headers: { "if-none-match": "*" } });
    if (!wrote.ok && wrote.status !== 412) throw new Error(`The bucket answered ${wrote.status} for ${name}`);
    return wrote.ok;
  }

  /**
   * Changes the blob `name` in one step, and gives what it wrote: `change` is
   * given what's there, or null for nothing, and gives what's to be there. If someone else wrote it meanwhile,
   * `change` is given theirs and asked again, so neither change is lost: the bucket writes only on a condition, its
   * ETag or nothing there.
   */
  async update(name: string, change: (was: string | null) => string | null | Promise<string | null>): Promise<string | null> {
    const at = this.blob(name);
    for (;;) {
      const got = await bucket(this.env).fetch(at);
      if (!got.ok && got.status !== 404) throw new Error(`The bucket answered ${got.status} for ${name}`);
      const was = got.ok ? await got.text() : null;
      const now = await change(was);
      if (now === was || now === null) return now;
      const condition: Record<string, string> = was === null ? { "if-none-match": "*" } : { "if-match": got.headers.get("etag")! };
      const wrote = await bucket(this.env).fetch(at, { method: "PUT", body: now, headers: condition });
      if (wrote.ok) return now;
      if (wrote.status !== 412 && wrote.status !== 404) throw new Error(`The bucket answered ${wrote.status} for ${name}`);
    }
  }

  /**
   * The blob `name` as the bucket answers it, whole or the part of it `range` asks for, or null where there is none: an
   * app's edge function that serves what its servers keep (Software Update's update feed and the files it names).
   */
  async read(name: string, range?: string): Promise<Response | null> {
    const got = await bucket(this.env).fetch(this.blob(name), { headers: range ? { range } : {} });
    if (got.status === 404) return null;
    if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${name}`);
    return got;
  }

  /** Removes the blob `name`. */
  async remove(name: string): Promise<void> {
    const removed = await bucket(this.env).fetch(this.blob(name), { method: "DELETE" });
    if (!removed.ok && removed.status !== 404) throw new Error(`The bucket answered ${removed.status} for ${name}`);
  }

  blob(name: string) {
    if (!isBlob(name)) throw new Error("That isn't a blob's name");
    return blob(this.env, `${NETWORK}own/${this.ctx.props.app}/${name}`);
  }
}

/**
 * What an Actor's snapshot keeps at `key`, or null where it keeps none (`actor/actor.ts`). The edge holds the bucket's
 * credentials, so the rest of the edge asks this module, as it does for the blobs it reads.
 */
export async function getKept(env: Env, key: string): Promise<ArrayBuffer | null> {
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return got.arrayBuffer();
}

/** Writes what an Actor's snapshot keeps at `key`, in place of what was. */
export async function putKept(env: Env, key: string, body: ArrayBuffer): Promise<void> {
  const wrote = await bucket(env).fetch(blob(env, key), { method: "PUT", body });
  if (!wrote.ok) throw new Error(`The bucket answered ${wrote.status} for ${key}`);
}

/** What the bucket keeps as `key` and the tag it's at, or `null` where it keeps none. */
export async function readBlob(env: Env, key: string): Promise<{ text: string; tag: string } | null> {
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return { text: await got.text(), tag: got.headers.get("etag")! };
}

/** Writes `key` only if it's still at `tag`, or if there's none (`tag` of `null`). Gives whether it did: another's write came first if not. */
export async function writeBlob(env: Env, key: string, body: string, tag: string | null): Promise<boolean> {
  const condition: Record<string, string> = tag === null ? { "if-none-match": "*" } : { "if-match": tag };
  const wrote = await bucket(env).fetch(blob(env, key), { method: "PUT", body, headers: condition });
  if (!wrote.ok && wrote.status !== 412 && wrote.status !== 409) throw new Error(`The bucket answered ${wrote.status} for ${key}`);
  return wrote.ok;
}

/** A blob's address in the bucket, each part of its key as it is, so the bucket reads no `%2F` in one as a `/`. */
export const blob = (env: Env, key: string) => `${env.BUCKET}/${key.split("/").map(encodeURIComponent).join("/")}`;

/** What a token admits: a server's, for as long as it's on its list (`{}`), and a device's, until a time. */
type Admitted = { until?: number }

/**
 * Whether `key` is one of the network's own, by the token it shows: `null`, or `{until}` for a token that ends. A
 * server's token says it's one of the network's, which is all it says. A device's is signed by the edge, for that
 * device's key, until a time (`{list, by, until, signature}`), which signing in gives it (`one/token` in `mcp/mcp.ts`).
 * A run of a client on a device has a key of its own, and shows the device's token, the device's key and the device's
 * word for the run's key, joined by dots (`core/client/src/lib.rs`).
 */
export async function admits(env: Env, key: string, shown: string | null): Promise<Admitted | null> {
  const [token, device = key, attestation] = (shown ?? "").split(".");
  const { list, by, until, signature } = claims(token);
  if (!isKey(key)) return null;
  if (by === undefined) return (await servers(env, key)).includes(key) ? {} : null;
  if (!(until !== undefined && until > Date.now())) return null;
  if (device !== key && !(await signedBy(device, attestation, `one/run/1\n${key}`))) return null;
  if (!(await signedBy(by, signature, `one/token/1\n${device}\n${list}\n${until}`))) return null;
  // A server's, which signed tokens before the edge did, until the last it signed ends: an hour after its `one/token` went.
  return by === (await edgeKey(env)) || (await servers(env, by)).includes(by) ? { until } : null;
}

/** The edge's own key, which signs devices' tokens (`token` in `apps/sign-in/edge/signed.ts`): kept once known, as it never changes. */
let signer: string | undefined;
const edgeKey = async (env: Env) => (signer ??= (await env.WHO?.machine?.())?.edge);

/** What a device's token keeps of the build it said it runs (`one/token`), which the devices' lists read. */
const BUILD = ["build", "target", "name", "protocol", "command"];

/** How many builds a version's metadata counts: `0.51.20+7124.abc` is 7124, and none is 0. */
const count = (build: unknown) => Number(/^[^+]*\+(\d+)/.exec(typeof build === "string" ? build : "")?.[1] ?? 0);

/**
 * Keeps which build `device`, `user`'s, said it runs as `<user>/devices/<device>` for the devices' lists, unless what's
 * kept is a later build's: a device's clients each ask, and an older one may still be running.
 */
export async function keepDevice(env: Env, user: string, device: string, build: Record<string, unknown> | undefined) {
  const info = Object.fromEntries(BUILD.filter((key) => build?.[key] !== undefined).map((key) => [key, build![key]]));
  const key = `${user}/devices/${device}`;
  const was = await readBlob(env, key);
  const kept = was && JSON.parse(was.text);
  if (kept && (BUILD.every((name) => JSON.stringify(kept[name]) === JSON.stringify(info[name])) || count(info.build) < count(kept.build))) return;
  await writeBlob(env, key, JSON.stringify(info), was?.tag ?? null);
}

/** The keys of the network's servers: the ones on its list. */
export async function servers(env: Env, expected?: string): Promise<string[]> {
  const keys = (await list(env)) ?? [];
  // One not on the list this copy has is looked for on the bucket's: a server just added (`addServer`) is on it first.
  if (expected === undefined || keys.includes(expected) || Date.now() - kept!.at < ADDED) return keys;
  kept = undefined;
  return (await list(env)) ?? [];
}

/**
 * What the network's own app `app` keeps as the blob `name`, or null where it keeps none: the
 * network's installers, as its Software Update publishes them, which the network's update reads to know which build its
 * own app is (`updater/core.ts`). This module holds the edge's bucket credentials, so the rest of the
 * edge asks it.
 */
export async function networkApp(env: Env, app: string, name: string): Promise<string | null> {
  const key = `${NETWORK}own/${app}/${name}`;
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return got.text();
}

/**
 * When the network's Iceberg telemetry traces table was last committed (ms since 1970), from the newest
 * `metadata/NNNNN-*.metadata.json` object's LastModified timestamp, or `null` if `telemetry/tables.json` isn't
 * provisioned yet.
 */
export async function latestTelemetry(env: Env): Promise<number | null> {
  const got = await bucket(env).fetch(blob(env, "telemetry/tables.json"));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for telemetry/tables.json`);
  const tables = (await got.json()) as Record<string, string>;
  const prefix = tables.opentelemetry_traces;
  if (!prefix) return null;
  const url = new URL(env.BUCKET);
  url.search = new URLSearchParams({ "list-type": "2", prefix: `${prefix.replace(/\/$/, "")}/metadata/` }).toString();
  const listed = await bucket(env).fetch(url);
  if (!listed.ok) throw new Error(`The bucket answered ${listed.status} for ${prefix}/metadata/`);
  const xml = await listed.text();
  let newest: number | null = null;
  for (const match of xml.matchAll(/<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<LastModified>([^<]+)<\/LastModified>[\s\S]*?<\/Contents>/g)) {
    const [, key, modified] = match;
    if (!key?.endsWith(".metadata.json")) continue;
    const ms = Date.parse(modified!);
    if (!Number.isNaN(ms) && (newest === null || ms > newest)) newest = ms;
  }
  return newest;
}

/** The network's list of servers, as read from the bucket lately by this copy of the edge, `null` where there's none yet. */
let kept: { at: number; list: Promise<string[] | null> } | undefined;

/** The list of servers, `null` if there's none yet. */
function list(env: Env): Promise<string[] | null> {
  if (kept && Date.now() - kept.at < KEPT) return kept.list;
  const reading = { at: Date.now(), list: read(env) };
  reading.list.catch(() => kept === reading && (kept = undefined));
  return (kept = reading).list;
}

async function read(env: Env): Promise<string[] | null> {
  const got = await bucket(env).fetch(blob(env, `${NETWORK}servers`));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${NETWORK}servers`);
  return got.json();
}

/** One client for the isolate, which keeps the signing key it derives for each day. */
let client: AwsClient | undefined;
export function bucket({ ACCESS_KEY_ID: accessKeyId, SECRET_ACCESS_KEY: secretAccessKey }: Env) {
  return (client ??= new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" }));
}
