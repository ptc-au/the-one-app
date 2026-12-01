// The relay, a Worker of its own (`network-relay`, `wrangler.jsonc` beside this): it passes traffic between a network's
// servers and clients when they can't reach each other directly. It speaks iroh's relay protocol, version 2
// (iroh-relay 1.4's `protos`: a WebSocket of binary frames, each a type and its fields), to iroh's own endpoints. What
// it passes is QUIC, encrypted between the two keys, so it can't read it.
//
// It's apart from the rest of the edge (`edge.ts`) because it holds every server's and device's connection, which a
// deploy of the Worker holding them ends: the edge changes with every page and MCP change, this rarely, and is deployed
// only when it has (`edge.js`). The edge passes it its own paths (`/relay`, `/relay/outside`, `/ping`) through a
// service binding, and the connection is then this Worker's, which an edge deploy leaves open.
//
// An endpoint's connection is held by the Worker it reached, where waiting costs nothing: there it proves its key,
// and iroh's question every 15 seconds, whether the relay is still there, is answered. Once proved, it's joined to
// the one Durable Object that knows every endpoint, which passes on what one sends another. That object sleeps with
// its connections open (hibernation), and is woken only by something to pass on: nothing an idle network says
// reaches it. It admits only the network's own, by asking the edge about each key once that key has proved itself
// (`Network`, bound as NETWORK).
//
// A server holds one more connection here (`/relay/outside`), down which the edge passes it a call that came in at
// the address over the web, and tells every server what a piece there has to say (`relay.ts`). Up it, besides its
// answers, a server says what it tells the clients watching it (`notifications/one/changed`), which the relay passes
// to each browser listening to that server, as the edge holds one's stream (`listen` in `relay.ts`).
//
// And it knows who's here: a device is connected while it's connected here, through any run of its client, and a
// server while it's connected and answers, and otherwise each was last seen when it last was, which the Durable Object
// keeps. A connection that says nothing for longer than iroh's pings allow has ended, as a machine that sleeps or loses
// its network says nothing. But a server's iroh runs beside its Elixir, and answers iroh's pings while its Elixir is
// stuck (the Surface on 22 Nov: connected for 9 h, answering nothing), so the relay asks each server too, over its
// calls' connection, as a WebSocket server sends heartbeats: one that hasn't answered within `SILENT` is closed, and
// gone until it answers again. A server says what it is as that changes (`OneCore.Release`), through the edge: its `server_membership`,
// whether it's one of the network's servers, and its `server_daemon_status`, whether its program is starting, running
// or stopping. It's ready once it's active and running, and connected. Servers are told when one of them comes or goes
// (`notifications/one/seen`), and the network's updater in the edge (`updater/updater.ts`, bound as UPDATER) is told
// what each server says of itself and as one comes or goes, and what it answers is told to every server.
import { DurableObject } from "cloudflare:workers";
import { blake3 } from "@noble/hashes/blake3.js";
import { verifiedKey, hex, signedBy } from "../ask.ts";
import type { Input, Reported } from "../updater/rules.ts";
import type { NetworkUpdater } from "../updater/updater.ts";
import type { Network } from "../presigner/presigner.ts";
import { relay, spoken, talk, type Presence, type Protocol, type ServerReadyReason, type ServerStatus } from "./common.ts";
import type { Kept } from "./route.ts";
import { answered as heard, asks, overloaded, SLO, type Heartbeat } from "./detector.ts";

/** Its bindings to the edge's Worker, typed (`worker-configuration.d.ts` has them untyped). */
declare global {
  interface RelayEnv {
    UPDATER: DurableObjectNamespace<NetworkUpdater>;
    NETWORK: Service<Network>;
  }
}

const PROTOCOL = "iroh-relay-v2";
/** What an endpoint signs to prove its key: a key derived from the relay's challenge under this name. */
const CHALLENGE = "iroh-relay handshake v1 challenge signature";
/** The frames, by their first byte. A datagram frame is passed on as the type two above it. */
const SERVER_CHALLENGE = 0;
const CLIENT_AUTH = 1;
const SERVER_CONFIRMS_AUTH = 2;
const SERVER_DENIES_AUTH = 3;
const CLIENT_TO_RELAY_DATAGRAM = 4;
const CLIENT_TO_RELAY_DATAGRAM_BATCH = 5;
const PING = 9;
const PONG = 10;
/** How long an endpoint may say nothing before it's taken as gone: iroh pings its relay every 15 seconds. */
const SILENT = 45_000;
/**
 * How often an endpoint's key is asked about again while it's connected, in milliseconds: one taken off its list is
 * refused by the presigner on its next request, so what stays open meanwhile is only its connection here.
 */
const READMITTED = 60_000;
/**
 * What the relay asks each server every `SILENT / 3`, over its calls' connection, which its Elixir answers (with
 * nothing, as it does every notification, by the call it came with): a notification, so a server that has stepped
 * aside, which answers no request, answers it too.
 */
const HEARTBEAT = JSON.stringify({ call: "heartbeat", message: JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/heartbeat" }) });
/**
 * What a server is told when one of the network's servers comes or goes (`moved`), or says what it is: to ask who's on
 * again. Only one that came or went may have lost what it ran.
 */
const SEEN = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/seen", params: { moved: true } });
const SAID = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/seen", params: { moved: false } });
/**
 * How long a server that isn't connected is still starting or stopping as it said, in milliseconds: one says it's
 * starting just before it connects, and one stopping to start again, to take an update, is starting again within a
 * minute. Past that it's stopped.
 */
const STARTING = 60_000;
const STOPPING = 60_000;
/**
 * How long a server isn't heard from before it's forgotten, as Consul reaps a node gone longer than its
 * `reconnect_timeout`: a server whose machine was reinstalled with a new key never says it's leaving. One that comes
 * back is known again as it says what it is, so forgetting loses nothing.
 */
const REAP = 24 * 60 * 60_000;
/**
 * How many webhooks no server took the relay keeps, and how many bytes of them, at most (`keep`): a service whose
 * webhook is refused sends it again later, as Google's Pub/Sub does for 7 days, and one that doesn't loses it.
 */
const KEPT = 1_000;
const KEPT_BYTES = 256 * 1_048_576;
/**
 * How long a kept webhook sent to a server waits for its answer before it's sent again, to a server that's here then, in
 * milliseconds: one that left, or stepped aside, which answers nothing, never answers it. A webhook is given 10 s to
 * answer (`WEBHOOK_WAIT` in `mcp/mcp.ts`), so one that's answered isn't sent twice.
 */
const RESEND = 60_000;

/** An endpoint joined to the relay: the connection its datagrams are passed over, and when its token expires. */
interface Joined {
  relay: WebSocket;
  until?: number;
  key: string;
}

/** What a connection to the Durable Object is: an endpoint's, a server's for outsiders' calls, one call's, or a browser's listening to servers. */
interface Attachment {
  key?: string;
  device?: string;
  server?: boolean;
  outside?: string;
  /**
   * When a server's calls' connection opened, its heartbeats (`HEARTBEAT`, `detector.ts`), and whether the servers were
   * last told it's `overloaded`.
   */
  since?: number;
  asked?: number;
  answered?: number;
  took?: number;
  overloaded?: boolean;
  call?: string;
  to?: string;
  /** The servers a browser listens to, by their keys. */
  listen?: string[];
}

const utf8 = new TextEncoder();

/**
 * Says `name` happened, with `attributes`, and `error` where it's a problem, in Telemetry as a span of its own, with
 * ids of its own: lines the relay's Durable Object says at once without them, as one alarm judging two servers, would
 * be taken as one (`apps/telemetry/edge/worker.ts`).
 */
function told(name: string, attributes: Record<string, string | number | boolean>, error?: string) {
  const id = (bytes: number) => hex.encode(crypto.getRandomValues(new Uint8Array(bytes)));
  const trace = id(16);
  const at = Date.now();
  console.log(JSON.stringify({ telemetry: { name, traceparent: `00-${trace}-${id(8)}-01`, parent: `00-${trace}-${id(8)}-01`, start: at, end: at, attributes, ...(error && { error }) } }));
}
const refuse = (status: number, why: string) => new Response(why, { status });

export default {
  async fetch(request: Request, env: RelayEnv) {
    const url = new URL(request.url);
    // iroh times this to learn how far away the relay is. An endpoint with no answer has no relay.
    if (url.pathname === "/ping") return new Response(null, { status: 200 });
    if (request.headers.get("upgrade") !== "websocket") return refuse(url.pathname.startsWith("/relay") ? 426 : 404, "The relay is a WebSocket at /relay");
    if (url.pathname === "/relay") return endpoint(env, request, url);
    if (url.pathname === "/relay/outside") return outside(env, request);
    return refuse(404, "The relay is at /relay");
  },
} satisfies ExportedHandler<RelayEnv>;

/** A server connects to hear outsiders' calls, signing its request with its key. */
async function outside(env: RelayEnv, request: Request) {
  const key = await verifiedKey(request, "");
  if (!key || !(await env.NETWORK.admits(key, request.headers.get("one-token")))) return refuse(403, "This network doesn't know you");
  return relay(env.RELAY, (relay) => relay.fetch(`https://relay/outside?key=${key}`, { headers: { upgrade: "websocket" } }));
}

/** An iroh endpoint connects: it's sent a challenge, and is nobody until it signs it. */
function endpoint(env: RelayEnv, request: Request, url: URL) {
  const speaks = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((protocol) => protocol.trim());
  if (!speaks.includes(PROTOCOL)) return refuse(400, `The relay speaks ${PROTOCOL}`);
  // iroh shows its token as a bearer token, and in the URL from a browser, which can't set a header.
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? url.searchParams.get("token");
  const challenge = crypto.getRandomValues(new Uint8Array(16));
  const [theirs, ours] = Object.values(new WebSocketPair());
  ours.accept();
  ours.binaryType = "arraybuffer";
  // What it sends before it's joined waits for that, in the order it was sent.
  let joined: Promise<Joined | undefined> | undefined;
  let received = Date.now();
  let admitted = Date.now();
  const quiet = setInterval(async () => {
    if (Date.now() - received >= SILENT) {
      clearInterval(quiet);
      ours.close(1001, "It went quiet");
      return void (await joined)?.relay.close(1001, "It went quiet");
    }
    // A server taken off its list, or whose device's token no longer admits it, is cut: what's open isn't the network's.
    const { key } = (await joined) ?? {};
    if (!key || Date.now() - admitted < READMITTED) return;
    admitted = Date.now();
    if (!(await env.NETWORK.admits(key, token))) ours.close(1008, "Not one of this network's");
  }, SILENT / 3);
  ours.addEventListener("close", () => clearInterval(quiet));
  ours.addEventListener("message", async ({ data }) => {
    received = Date.now();
    if (typeof data === "string") return ours.close(1003, "The relay takes binary frames");
    const frame = new Uint8Array(data);
    if (!joined) return void (joined = join(env, ours, challenge, token, frame));
    const { relay, until } = (await joined) ?? {};
    if (!relay) return;
    if (until !== undefined && until < Date.now()) return ours.close(1008, "Its token expired");
    // Either side may have closed while this waited for it to join.
    if (frame[0] === PING) {
      frame[0] = PONG;
      if (ours.readyState === WebSocket.OPEN) ours.send(frame);
    } else if (frame[0] === CLIENT_TO_RELAY_DATAGRAM || frame[0] === CLIENT_TO_RELAY_DATAGRAM_BATCH) {
      if (frame.length < 33) return ours.close(1002, "A datagram names who it's for");
      if (relay.readyState === WebSocket.OPEN) relay.send(frame);
    }
  });
  ours.send(Uint8Array.of(SERVER_CHALLENGE, ...challenge));
  return new Response(null, { status: 101, webSocket: theirs, headers: { "sec-websocket-protocol": PROTOCOL } });
}

/**
 * The answer to a challenge: the endpoint's key, and its signature of the challenge. One of the network's own is
 * joined to the relay: `{relay, until}`, the connection there that its datagrams are passed over, and when its
 * token expires if it does.
 */
async function join(env: RelayEnv, ours: WebSocket, challenge: Uint8Array, token: string | null, frame: Uint8Array): Promise<Joined | undefined> {
  // The frame is postcard's: the type, the key's 32 bytes, then the signature as bytes with their length before.
  const key = hex.encode(frame.subarray(1, 33));
  const proved =
    frame.length === 98 &&
    frame[0] === CLIENT_AUTH &&
    frame[33] === 64 &&
    (await signedBy(key, hex.encode(frame.subarray(34)), blake3(challenge, { context: utf8.encode(CHALLENGE) })));
  const admitted = proved && (await env.NETWORK.admits(key, token));
  if (!admitted) {
    const why = utf8.encode("This network doesn't know you");
    ours.send(Uint8Array.of(SERVER_DENIES_AUTH, why.length, ...why));
    return void ours.close(1008, "Not one of this network's");
  }
  // A run of a client is on for the device it runs for, which its token names (the presigner checked it), and a server
  // for itself: whatever else its token says, it's not a device.
  const server = admitted.until === undefined;
  const device = server ? key : ((token ?? "").split(".")[1] ?? key);
  const on = new URLSearchParams({ key, device, ...(server && { server: "yes" }) });
  const joined = (await relay(env.RELAY, (relay) => relay.fetch(`https://relay/endpoint?${on}`, { headers: { upgrade: "websocket" } }))).webSocket!;
  joined.accept();
  joined.binaryType = "arraybuffer";
  joined.addEventListener("message", ({ data }) => ours.readyState === WebSocket.OPEN && ours.send(data as ArrayBuffer));
  joined.addEventListener("close", () => ours.close(1000, "It connected again"));
  ours.addEventListener("close", () => joined.close(1000, "It left"));
  ours.send(Uint8Array.of(SERVER_CONFIRMS_AUTH));
  return { relay: joined, until: admitted.until, key };
}

/** The one of `connections` that's open, where one is: the others are closing, and take nothing more. */
const open = (connections: WebSocket[]) => connections.find((connection) => connection.readyState === WebSocket.OPEN);

export class Relay extends DurableObject<RelayEnv> {
  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    console.log(JSON.stringify({ relay: "woke", connections: ctx.getWebSockets().length }));
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS webhooks (id TEXT PRIMARY KEY, servers TEXT NOT NULL, message TEXT NOT NULL, kept INTEGER NOT NULL, sent_to TEXT, sent INTEGER)");
    ctx.blockConcurrencyWhile(async () => {
      // Its heartbeats go on as it wakes, as an alarm set by code before them never was.
      (await ctx.storage.getAlarm()) ?? (await ctx.storage.setAlarm(Date.now()));
      // A deploy of the relay ends every connection it held, and nothing says so to the code after it: each that was
      // here and has no connection now left just now, and a server is coming back (`coming` in `relay.ts`), as each
      // connects again within seconds.
      const now = Date.now();
      const gone = [...(await ctx.storage.list<boolean>({ prefix: "here " }))]
        .filter(([at, here]) => here && !ctx.getWebSockets(`on ${at.slice("here ".length)}`).length && !ctx.getWebSockets(`outside ${at.slice("here ".length)}`).length)
        .map(([at]) => at.slice("here ".length));
      for (let at = 0; at < gone.length; at += 64) {
        await ctx.storage.put(Object.fromEntries(gone.slice(at, at + 64).flatMap((device) => [[`here ${device}`, false], [`seen ${device}`, now]])));
      }
    });
  }

  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/endpoint") return await this.endpoint(url.searchParams);
    if (url.pathname === "/outside") return this.server(url.searchParams.get("key")!);
    if (url.pathname === "/notify") return this.notify(await request.text());
    if (url.pathname === "/listen") return this.listen(url.searchParams.get("servers")?.split(",") ?? []);
    return this.call(url.searchParams.get("to") ?? "");
  }

  /**
   * An endpoint that proved its key is joined: what it sends another comes over this connection, and what another
   * sends it goes back over it. One that connects again has left its old connection behind. It's connected for its
   * `device`, and a `server` that comes is told to the others.
   */
  async endpoint(params: URLSearchParams) {
    const [key, device, server] = [params.get("key"), params.get("device"), params.has("server")];
    for (const before of this.ctx.getWebSockets(`endpoint ${key}`)) before.close(1000, "It connected again");
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours, [`endpoint ${key}`, `on ${device}`]);
    ours.serializeAttachment({ key, device, server });
    await this.moved(device!, server);
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /**
   * A server says what it is, `status`, its build, `version`, and the protocols it speaks. The other servers are told.
   * Gives its presence now.
   */
  async report(key: string, version: string, protocol: Protocol | undefined, status?: ServerStatus, update?: Reported) {
    const was = status && (await this.ctx.storage.get<ServerStatus>(`presence ${key}`));
    await this.ctx.storage.put({ [`version ${key}`]: version, [`protocol ${key}`]: protocol ?? null, ...(status && { [`presence ${key}`]: status }) });
    // Starting, stopping, joining or leaving moves it, as coming or going does; saying the same again doesn't.
    if (status) this.seen(was?.server_membership !== status.server_membership || was?.server_daemon_status !== status.server_daemon_status);
    if (update) await this.updated({ reported: { key, ...update } });
    return (await this.presence([key]))[key];
  }

  /**
   * Tells the network's updater `input`, with every server's presence and build, tells every server what it answers
   * they're to do, and gives its status. The relay goes on where the updater can't be reached, as one not deployed yet,
   * and says so: what the updater missed it's told again as each server next says what it is.
   */
  async updated(input: Input): Promise<object | null> {
    const keys = await this.reap([...(await this.ctx.storage.list({ prefix: "version " })).keys()].map((at) => at.slice("version ".length)));
    const [presence, versions, said] = await Promise.all([
      this.presence(keys),
      this.versions(keys),
      this.ctx.storage.get<ServerStatus>(keys.map((key) => `presence ${key}`)),
    ]);
    // With what each last said of its program, as one that's gone saying it was stopping stopped on purpose.
    const servers = Object.fromEntries(
      keys.map((key) => [key, presence[key] && { ...presence[key], version: versions[key], said_daemon_status: said.get(`presence ${key}`)?.server_daemon_status }]),
    );
    try {
      // Disposed of as it's read, so the updater's call ends as it answers, as Cloudflare's RPC lifecycle has it.
      using answered = await this.env.UPDATER.getByName("network").update(input, servers);
      if (answered.broadcast) this.notify(answered.broadcast);
      return answered.status;
    } catch (error) {
      console.log(JSON.stringify({ telemetry: { start: Date.now(), end: Date.now(), attributes: { "one.updater": Object.keys(input)[0] }, error: `The network's updater wasn't told: ${error}` } }));
      return null;
    }
  }

  /** Forgets each of the servers `keys` not heard from in `REAP`, and gives the rest. */
  async reap(keys: string[]): Promise<string[]> {
    const [left, said] = await Promise.all([
      this.ctx.storage.get<number>(keys.map((key) => `seen ${key}`)),
      this.ctx.storage.get<ServerStatus>(keys.map((key) => `presence ${key}`)),
    ]);
    const heard = (key: string) => Math.max(left.get(`seen ${key}`) ?? 0, said.get(`presence ${key}`)?.at ?? 0);
    const gone = new Set(keys.filter((key) => !this.on(key) && Date.now() - heard(key) > REAP));
    for (let at = 0; at < gone.size; at += 32) {
      await this.ctx.storage.delete([...gone].slice(at, at + 32).flatMap((key) => [`version ${key}`, `protocol ${key}`, `presence ${key}`, `seen ${key}`, `here ${key}`]));
    }
    return keys.filter((key) => !gone.has(key));
  }

  /** The protocols each of `keys` that's a server speaks (`spoken`), by its key, leaving out one that never said what it is. */
  /**
   * What the edge needs to pass a call to one of `keys`, in one call: the protocols each speaks, whether each is here,
   * and the server that last ran a call of `route` (`route.ts`), if one did.
   */
  async route(keys: string[], route?: string) {
    const [protocols, presence, ran] = await Promise.all([this.protocols(keys), this.presence(keys), route ? this.ctx.storage.get<Kept>(`route ${route}`) : undefined]);
    return { protocols, presence, ran };
  }

  /** Keeps where a call of `route` ran, and whether that server was slow (`route.ts`). */
  async ran(route: string, kept: Kept) {
    await this.ctx.storage.put(`route ${route}`, kept);
  }

  async protocols(keys: string[]): Promise<Record<string, Protocol | undefined>> {
    const [versions, said] = await Promise.all([this.versions(keys), this.ctx.storage.get<Protocol | null>(keys.map((key) => `protocol ${key}`))]);
    return Object.fromEntries(Object.keys(versions).map((key) => [key, spoken(said.get(`protocol ${key}`))]));
  }

  /** The build each of `keys` that's a server said it is, by its key, leaving out one that never said. */
  async versions(keys: string[]): Promise<Record<string, string>> {
    return Object.fromEntries([...(await this.ctx.storage.get<string>(keys.map((key) => `version ${key}`)))].map(([at, version]) => [at.slice(8), version]));
  }

  /** Who's waiting for a server to come or go (`ready`), each woken as one does (`seen`). */
  waiting = new Set<() => void>();

  /**
   * A server came or went (`moved`) or said what it is: every server is told, whoever waits for one to be ready looks
   * again, and the webhooks kept for one are sent.
   */
  seen(moved = true) {
    this.notify(moved ? SEEN : SAID);
    this.wake();
  }

  /** Whoever waits for a server (`ready`, `next`) looks again, and the webhooks kept for one are sent. */
  wake() {
    for (const wake of this.waiting) wake();
    this.ctx.waitUntil(this.deliver());
  }

  /**
   * A server is starting, as the network's fallback server is from the moment it's started (`fallback/worker.ts`),
   * before it can say so itself.
   */
  async starting(key: string) {
    const was = await this.ctx.storage.get<ServerStatus>(`presence ${key}`);
    await this.ctx.storage.put(`presence ${key}`, { server_membership: was?.server_membership ?? "active", server_daemon_status: "starting", at: Date.now() } satisfies ServerStatus);
    this.seen(was?.server_daemon_status !== "starting");
  }

  /**
   * Keeps `message`, a webhook no server took, until one of `servers` is ready and answers it (`deliver`): whether it
   * was kept, which it isn't where `KEPT` webhooks or `KEPT_BYTES` are kept already.
   */
  keep(servers: string[], message: string): boolean {
    const { sql } = this.ctx.storage;
    const [{ count, bytes }] = sql.exec<{ count: number; bytes: number }>("SELECT count(*) AS count, coalesce(sum(length(message)), 0) AS bytes FROM webhooks").toArray();
    if (count >= KEPT || bytes + message.length > KEPT_BYTES) return false;
    sql.exec("INSERT INTO webhooks (id, servers, message, kept) VALUES (?, ?, ?, ?)", `webhook ${crypto.randomUUID()}`, servers.join(","), message, Date.now());
    this.ctx.waitUntil(this.deliver());
    return true;
  }

  /**
   * Sends each kept webhook, oldest first, to one of its servers that's ready and talks with the edge, unless one it was
   * sent to is here and has had less than `RESEND` to answer. Its answer, by its id, has it forgotten (`webSocketMessage`).
   */
  async deliver() {
    const { sql } = this.ctx.storage;
    const kept = sql.exec<{ id: string; servers: string; sent_to: string | null; sent: number | null }>("SELECT id, servers, sent_to, sent FROM webhooks ORDER BY kept").toArray();
    const waiting = kept.filter(({ sent_to, sent }) => !sent_to || !this.on(sent_to) || Date.now() - sent! >= RESEND);
    if (!waiting.length) return;
    const keys = [...new Set(waiting.flatMap(({ servers }) => servers.split(",")))];
    const [presence, protocols] = await Promise.all([this.presence(keys), this.protocols(keys)]);
    for (const { id, servers } of waiting) {
      const to = servers.split(",").find((key) => presence[key]?.server_ready && talk(protocols[key]) && open(this.ctx.getWebSockets(`outside ${key}`)));
      if (!to) continue;
      const [{ message }] = sql.exec<{ message: string }>("SELECT message FROM webhooks WHERE id = ?", id).toArray();
      open(this.ctx.getWebSockets(`outside ${to}`))!.send(JSON.stringify({ call: id, message }));
      sql.exec("UPDATE webhooks SET sent_to = ?, sent = ? WHERE id = ?", to, Date.now(), id);
    }
  }

  /**
   * Gives `presence` of `keys` once one of them is ready, or after `within` milliseconds, as a call to a network
   * whose server is restarting waits for it to be back (`relay.ts`'s `forward`). With none, it's `presence` now.
   * Waiting here costs the object its time awake, which a restart is the only reason to.
   *
   * A call that `tried` servers that were ready and didn't answer waits for another: one of `keys` that's ready and
   * wasn't one of them, or was and since wasn't ready or connected again. Each call held for one is woken only then, rather than
   * as anything moves, and asks nothing more for it: on PTC (30 Nov, 04:16 to 04:20 UTC), as servers restarted onto a
   * build, about 1,400 held calls were each woken by every server's saying it was starting, stopping or answering,
   * and each asked the relay what's here and pinged every server again at once, which overloaded it ("Durable Object
   * is overloaded", about 7,000 times in 5 minutes).
   */
  async ready(keys: string[], within: number, tried?: { servers: string[]; at: number }) {
    const until = Date.now() + within;
    // A server it tried is waited for again once it wasn't ready meanwhile, or its calls' connection is newer than the try.
    const wasnt = new Set<string>();
    const anew = (key: string) =>
      !tried?.servers.includes(key) || wasnt.has(key) || (open(this.ctx.getWebSockets(`outside ${key}`))?.deserializeAttachment() as Attachment | null)?.since! > tried.at;
    for (;;) {
      const here = await this.presence(keys);
      for (const key of keys) if (!here[key]?.server_ready) wasnt.add(key);
      const left = until - Date.now();
      if (left <= 0 || keys.some((key) => here[key]?.server_ready && anew(key))) return here;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.waiting.add(wake);
      });
    }
  }

  /** Whether each of `keys` is here, as the relay's `presence` says. */
  async presence(keys: string[]): Promise<Record<string, Presence | null>> {
    const [left, said] = await Promise.all([
      this.ctx.storage.get<number>(keys.map((key) => `seen ${key}`)),
      this.ctx.storage.get<ServerStatus>(keys.map((key) => `presence ${key}`)),
    ]);
    const presence = (key: string): Presence | null => {
      const [connected, last_seen, status] = [this.on(key), left.get(`seen ${key}`), said.get(`presence ${key}`)];
      if (!connected && last_seen === undefined && !status) return null;
      const here: Presence = { connected, ...(!connected && last_seen !== undefined && { last_seen }) };
      if (!status) return here;
      const { server_membership, server_daemon_status: daemon, at } = status;
      const lasts = daemon === "starting" ? STARTING : daemon === "stopping" ? STOPPING : 0;
      const server_daemon_status = connected || Date.now() - at < lasts ? daemon : "stopped";
      const running = server_membership === "active" && server_daemon_status === "running";
      const server_ready = running && !this.overloaded(key);
      const server_ready_reason: ServerReadyReason | undefined = server_ready ? undefined
        : running ? "overloaded"
        : server_daemon_status === "stopped" ? "stopped"
        : server_membership === "joining" ? "joining"
        : server_membership === "leaving" || server_daemon_status === "stopping" ? "draining"
        : "starting";
      return { ...here, server_membership, server_daemon_status, server_ready, ...(server_ready_reason && { server_ready_reason }) };
    };
    return Object.fromEntries(keys.map((key) => [key, presence(key)]));
  }

  /** Whether the server whose key is `key` is overloaded, by the heartbeats of its open calls' connection (`detector.ts`). */
  overloaded(key: string) {
    const heartbeat: Heartbeat | null = open(this.ctx.getWebSockets(`outside ${key}`))?.deserializeAttachment();
    return !!heartbeat && overloaded(heartbeat, Date.now());
  }

  /**
   * Judges the server whose calls' connection is `ws` by its heartbeats (`detector.ts`), and where that changed, tells
   * every server, as being overloaded makes it not ready, and says so in Telemetry, whose alert tells the network's
   * owner of a server that keeps missing it.
   */
  judge(ws: WebSocket) {
    const attachment: Attachment = ws.deserializeAttachment() ?? {};
    const now = overloaded(attachment, Date.now());
    if (now === !!attachment.overloaded || !attachment.outside) return;
    ws.serializeAttachment({ ...attachment, overloaded: now });
    const took = attachment.answered !== undefined && attachment.asked !== undefined && attachment.answered >= attachment.asked ? attachment.took : Date.now() - attachment.asked!;
    const server = attachment.outside.slice(0, 8);
    const why = `${server} is overloaded: it was late twice in a row answering the relay's heartbeat (the last took ${Math.round((took ?? 0) / 1000)} s, past its ${SLO / 1000} s), so it's sent no new work until it answers within that`;
    told("relay server overloaded", { "one.server": attachment.outside, "one.overloaded": now, "one.took": took ?? 0 }, now ? why : undefined);
    this.seen(false);
  }

  /**
   * Whether `device` is here, leaving out the connection `leaving`: it has a connection here, and a server's has
   * answered the relay's heartbeat within `SILENT` too.
   */
  on(device: string, leaving?: WebSocket) {
    const endpoints = this.ctx.getWebSockets(`on ${device}`).filter((ws) => ws !== leaving);
    if (!endpoints.some((ws) => (ws.deserializeAttachment() as Attachment | null)?.server)) return endpoints.length > 0;
    return this.ctx.getWebSockets(`outside ${device}`).some((ws) => {
      const { answered }: Attachment = ws.deserializeAttachment() ?? {};
      return ws !== leaving && ws.readyState === WebSocket.OPEN && answered !== undefined && Date.now() - answered < SILENT;
    });
  }

  /**
   * Keeps whether `device` is here as something changed (`on`), leaving out `leaving`. Once it's gone it was last
   * seen `at`, and a server's coming or going is told to every server and the network's updater.
   */
  async moved(device: string, server: boolean, at = Date.now(), leaving?: WebSocket) {
    const here = this.on(device, leaving);
    // Not known before this was kept: as it was before, a connection that comes is coming, and one that goes is going.
    const was = (await this.ctx.storage.get<boolean>(`here ${device}`)) ?? !here;
    if (here === was) return;
    await this.ctx.storage.put({ [`here ${device}`]: here, ...(!here && { [`seen ${device}`]: at }) });
    if (!server) return;
    // Telemetry's alert tells the network's owner of a server gone for a while (`Telemetry.Alerts`).
    told("relay server here", { "one.server": device, "one.here": here });
    this.seen();
    await this.updated({ seen: device });
  }

  /**
   * Every `SILENT / 3` while a server is connected for calls: each server's connection that hasn't answered the
   * heartbeat within `SILENT` is closed, and its server gone since it last did; the rest are asked again.
   */
  async alarm() {
    let open = false;
    // A kept webhook sent to a server that hasn't answered it within `RESEND` is sent again.
    this.ctx.waitUntil(this.deliver());
    for (const ws of this.ctx.getWebSockets()) {
      const attachment: Attachment = ws.deserializeAttachment() ?? {};
      const { outside, since = Date.now(), answered } = attachment;
      if (!outside || ws.readyState !== WebSocket.OPEN) continue;
      // One opened by code before heartbeats is asked as if it had just opened.
      if (attachment.since === undefined) ws.serializeAttachment({ ...attachment, since });
      if (Date.now() - (answered ?? since) < SILENT) {
        if (asks(attachment)) (ws.send(HEARTBEAT), ws.serializeAttachment({ ...attachment, since, asked: Date.now() }));
        else this.judge(ws);
        open = true;
        continue;
      }
      ws.close(1001, "It didn't answer");
      await this.moved(outside, true, answered ?? since, ws);
    }
    if (open) await this.ctx.storage.setAlarm(Date.now() + SILENT / 3);
  }

  /** A server connects to hear outsiders' calls, which the Worker admitted by its key. */
  server(key: string) {
    for (const before of this.ctx.getWebSockets(`outside ${key}`)) before.close(1000, "It connected again");
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours, [`outside ${key}`]);
    ours.serializeAttachment({ outside: key, since: Date.now() });
    // It's told where the network's update is as it connects, as what it missed while it was away, and says again
    // what it is in turn (`OneCore.Release.instructed/2`).
    // And it's asked whether it answers at once, as it's here only once it has.
    const told = this.updated({ status: true }).then(async (status) => {
      if (ours.readyState === WebSocket.OPEN) (ours.send(HEARTBEAT), ours.serializeAttachment({ ...ours.deserializeAttachment(), asked: Date.now() }));
      if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + SILENT / 3);
      const said = { jsonrpc: "2.0", method: "notifications/one/update", params: status };
      if (status && ours.readyState === WebSocket.OPEN) ours.send(JSON.stringify({ message: JSON.stringify(said) }));
    });
    this.ctx.waitUntil(told);
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /**
   * Says `message` to every server that's here. Each takes it as a call, whose answer nothing waits for. A connection
   * that has closed is listed until the relay hears so, as one a server that's starting again left behind is.
   */
  notify(message: string) {
    for (const server of this.ctx.getWebSockets()) {
      if (server.deserializeAttachment()?.outside && server.readyState === WebSocket.OPEN) server.send(JSON.stringify({ message }));
    }
    return new Response(null, { status: 204 });
  }

  /** A piece here connects to pass calls to the server `to`, one at a time, and waits on the connection for each answer. */
  call(to: string) {
    if (!this.ctx.getWebSockets(`outside ${to}`).length) return refuse(404, "That server isn't here");
    const call = crypto.randomUUID();
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours, [`call ${call}`]);
    ours.serializeAttachment({ call, to });
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /** The edge listens for a browser to what `servers` tell their clients, each passed on as it's said (`webSocketMessage`). */
  listen(servers: string[]) {
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours, ["listen"]);
    ours.serializeAttachment({ listen: servers });
    return new Response(null, { status: 101, webSocket: theirs });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const attachment: Attachment = ws.deserializeAttachment() ?? {};
    if (attachment.call) {
      const server = open(this.ctx.getWebSockets(`outside ${attachment.to}`));
      if (!server) return ws.close(1011, "That server left");
      return server.send(JSON.stringify({ call: attachment.call, message }));
    }
    if (attachment.outside) {
      const { call, answer, notify } = JSON.parse(message as string);
      if (call === "heartbeat") {
        ws.serializeAttachment({ ...attachment, ...heard(attachment, Date.now()) });
        this.judge(ws);
        // A server that connected again, whose first answer this is, may be what a call waits for.
        if (attachment.answered === undefined) this.wake();
        return this.moved(attachment.outside, true);
      }
      if (typeof notify === "string") {
        for (const listening of this.ctx.getWebSockets("listen")) {
          if ((listening.deserializeAttachment() as Attachment)?.listen?.includes(attachment.outside) && listening.readyState === WebSocket.OPEN) listening.send(notify);
        }
        return;
      }
      // A kept webhook is answered once: whatever the server answers, it's no longer kept.
      if (typeof call === "string" && call.startsWith("webhook ")) return void this.ctx.storage.sql.exec("DELETE FROM webhooks WHERE id = ?", call);
      open(this.ctx.getWebSockets(`call ${call}`))?.send(answer);
      return;
    }
    if (!attachment.key) return;
    // The key it's for becomes the key it's from, and the rest is passed on untouched. With nobody there it's
    // dropped, as a network drops a packet, and QUIC sends again.
    const frame = new Uint8Array(message as ArrayBuffer);
    // One that connected again has its old connection listed too until that one's close is answered, which a peer
    // that went away never answers: only the open one takes it.
    const to = open(this.ctx.getWebSockets(`endpoint ${hex.encode(frame.subarray(1, 33))}`));
    if (!to) return;
    frame[0] += 2;
    frame.set(hex.decode(attachment.key), 1);
    to.send(frame);
  }

  async webSocketClose(ws: WebSocket) {
    const { outside, device, server }: Attachment = ws.deserializeAttachment() ?? {};
    // A device's or server's connection ends, so it may have gone.
    if (device ?? outside) await this.moved((device ?? outside)!, !!(server || outside), Date.now(), ws);
    // A server that left answers nothing, so the calls waiting on it are told.
    if (!outside || this.ctx.getWebSockets(`outside ${outside}`).some((other) => other !== ws)) return;
    for (const waiting of this.ctx.getWebSockets()) {
      if (waiting.deserializeAttachment()?.to === outside) waiting.close(1011, "That server left");
    }
  }

  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }
}
