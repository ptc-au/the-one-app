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
// And it knows who's here: a device is connected while it's connected here, through any run of its client, and a
// server while it says what it is, every `REPORT` (`OneCore.Servers.Report`), which it does only while it does real
// work (`OneCore.Liveness`), and otherwise each was last seen when it last was, which the Durable Object keeps. A
// server says what it is as that changes too (`OneCore.Release`), through the edge: its `server_membership`, whether
// it's one of the network's servers, and its `server_daemon_status`, whether its program is starting, running or
// stopping. It's ready once it's active, running and here. Servers are told when one of them comes or goes
// (`notifications/one/seen`), and the network's updater in the edge (`updater/updater.ts`, bound as UPDATER) is told
// what each server says of itself and as one comes or goes, and what it answers is told to the network's servers
// (`origin.ts`, by the edge's `Network.tell`), and given each as it next says what it is.
import { DurableObject } from "cloudflare:workers";
import { blake3 } from "@noble/hashes/blake3.js";
import { hex, signedBy } from "../ask.ts";
import type { Input, Reported } from "../updater/rules.ts";
import type { NetworkUpdater } from "../updater/updater.ts";
import type { Network } from "../presigner/presigner.ts";
import { relay, type Presence, type Protocol, type ServerReadyReason, type ServerStatus } from "./common.ts";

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
/**
 * How long an endpoint may say nothing before it's taken as gone: iroh pings its relay every 15 seconds, and a server
 * says what it is every 15 (`OneCore.Servers.Report`).
 */
const SILENT = 45_000;
/**
 * How often an endpoint's key is asked about again while it's connected, in milliseconds: one taken off its list is
 * refused by the presigner on its next request, so what stays open meanwhile is only its connection here.
 */
const READMITTED = 60_000;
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
/** An endpoint joined to the relay: the connection its datagrams are passed over, and when its token expires. */
interface Joined {
  relay: WebSocket;
  until?: number;
  key: string;
}

/** What a connection to the Durable Object is: an endpoint's, for its device, and whether it's a server's. */
interface Attachment {
  key?: string;
  device?: string;
  server?: boolean;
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
    return refuse(404, "The relay is at /relay");
  },
} satisfies ExportedHandler<RelayEnv>;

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
  /** When each server last said what it is, by its key, which is how it's here (`report`). */
  heard = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: RelayEnv) {
    super(ctx, env);
    console.log(JSON.stringify({ relay: "woke", connections: ctx.getWebSockets().length }));
    // What it kept before servers took their calls through the network's tunnel (`origin.ts`).
    ctx.storage.sql.exec("DROP TABLE IF EXISTS webhooks");
    ctx.blockConcurrencyWhile(async () => {
      for (const [at, heard] of await ctx.storage.list<number>({ prefix: "heard " })) this.heard.set(at.slice("heard ".length), heard);
      // A deploy of the relay ends every connection it held, and nothing says so to the code after it: each device
      // that was here and has no connection now left just now, as each connects again within seconds.
      const now = Date.now();
      const gone = [...(await ctx.storage.list<boolean>({ prefix: "here " }))]
        .filter(([at, here]) => here && !this.heard.has(at.slice("here ".length)) && !ctx.getWebSockets(`on ${at.slice("here ".length)}`).length)
        .map(([at]) => at.slice("here ".length));
      for (let at = 0; at < gone.length; at += 64) {
        await ctx.storage.put(Object.fromEntries(gone.slice(at, at + 64).flatMap((device) => [[`here ${device}`, false], [`seen ${device}`, now]])));
      }
      // The servers that are here are looked at again as their time to say what they are runs out.
      if (this.heard.size && !(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(now + SILENT / 3);
    });
  }

  async fetch(request: Request) {
    return await this.endpoint(new URL(request.url).searchParams);
  }

  /**
   * An endpoint that proved its key is joined: what it sends another comes over this connection, and what another
   * sends it goes back over it. One that connects again has left its old connection behind.
   */
  async endpoint(params: URLSearchParams) {
    const [key, device, server] = [params.get("key"), params.get("device"), params.has("server")];
    for (const before of this.ctx.getWebSockets(`endpoint ${key}`)) before.close(1000, "It connected again");
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours, [`endpoint ${key}`, `on ${device}`]);
    ours.serializeAttachment({ key, device, server });
    if (!server) await this.moved(device!, false);
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /**
   * A server says what it is, `status`, its build, `version`, and the protocols it speaks, every `SILENT / 3` while it
   * does real work, which is how it's here. The other servers are told where that changed. Gives its presence now,
   * where the network's update is (`update`, the updater's last word to every server), and how many times a server has
   * come or gone (`moved`), by which a server that missed being told looks again.
   */
  async report(key: string, version: string, protocol: Protocol | undefined, status?: ServerStatus, update?: Reported) {
    const was = status && (await this.ctx.storage.get<ServerStatus>(`presence ${key}`));
    const now = Date.now();
    this.heard.set(key, now);
    await this.ctx.storage.put({ [`heard ${key}`]: now, [`version ${key}`]: version, [`protocol ${key}`]: protocol ?? null, ...(status && { [`presence ${key}`]: status }) });
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + SILENT / 3);
    // Starting, stopping, joining or leaving moves it, as coming or going does; saying the same again doesn't.
    if (status && (was?.server_membership !== status.server_membership || was?.server_daemon_status !== status.server_daemon_status)) await this.seen(true);
    await this.moved(key, true);
    if (update) await this.updated({ reported: { key, ...update } });
    const [presence, said, moved] = await Promise.all([this.presence([key]), this.ctx.storage.get<string>("update"), this.ctx.storage.get<number>("moved")]);
    return { presence: presence[key], update: said ?? null, moved: moved ?? 0 };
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
      if (answered.broadcast) {
        await this.ctx.storage.put("update", answered.broadcast);
        this.ctx.waitUntil(this.env.NETWORK.tell(answered.broadcast));
      }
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
    const heard = (key: string) => Math.max(left.get(`seen ${key}`) ?? 0, said.get(`presence ${key}`)?.at ?? 0, this.heard.get(key) ?? 0);
    const gone = new Set(keys.filter((key) => !this.on(key) && Date.now() - heard(key) > REAP));
    for (const key of gone) this.heard.delete(key);
    for (let at = 0; at < gone.size; at += 32) {
      await this.ctx.storage.delete([...gone].slice(at, at + 32).flatMap((key) => [`version ${key}`, `protocol ${key}`, `presence ${key}`, `seen ${key}`, `here ${key}`, `heard ${key}`]));
    }
    return keys.filter((key) => !gone.has(key));
  }

  /** The build each of `keys` that's a server said it is, by its key, leaving out one that never said. */
  async versions(keys: string[]): Promise<Record<string, string>> {
    return Object.fromEntries([...(await this.ctx.storage.get<string>(keys.map((key) => `version ${key}`)))].map(([at, version]) => [at.slice(8), version]));
  }

  /**
   * A server came or went (`moved`) or said what it is: the network's servers are told, and one that missed it sees
   * so as it next says what it is (`report`).
   */
  async seen(moved = true) {
    if (moved) await this.ctx.storage.put("moved", ((await this.ctx.storage.get<number>("moved")) ?? 0) + 1);
    this.ctx.waitUntil(this.env.NETWORK.tell(moved ? SEEN : SAID));
  }

  /**
   * A server is starting, as the network's fallback server is from the moment it's started (`fallback/worker.ts`),
   * before it can say so itself.
   */
  async starting(key: string) {
    const was = await this.ctx.storage.get<ServerStatus>(`presence ${key}`);
    await this.ctx.storage.put(`presence ${key}`, { server_membership: was?.server_membership ?? "active", server_daemon_status: "starting", at: Date.now() } satisfies ServerStatus);
    if (was?.server_daemon_status !== "starting") await this.seen(true);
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
      const server_ready = server_membership === "active" && server_daemon_status === "running";
      const server_ready_reason: ServerReadyReason | undefined = server_ready ? undefined
        : server_daemon_status === "stopped" ? "stopped"
        : server_membership === "joining" ? "joining"
        : server_membership === "leaving" || server_daemon_status === "stopping" ? "draining"
        : "starting";
      return { ...here, server_membership, server_daemon_status, server_ready, ...(server_ready_reason && { server_ready_reason }) };
    };
    return Object.fromEntries(keys.map((key) => [key, presence(key)]));
  }

  /**
   * Whether `device` is here, leaving out the connection `leaving`: a server said what it is within `SILENT`, and a
   * device has a connection here.
   */
  on(device: string, leaving?: WebSocket) {
    const heard = this.heard.get(device);
    if (heard !== undefined) return Date.now() - heard < SILENT;
    return this.ctx.getWebSockets(`on ${device}`).some((ws) => ws !== leaving);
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
    told("relay server here", { "one.server": device, "one.here": here });
    await this.seen();
    await this.updated({ seen: device });
  }

  /** Every `SILENT / 3` while a server is here: one that hasn't said what it is within `SILENT` has gone since it last did. */
  async alarm() {
    for (const [key, heard] of this.heard) if (Date.now() - heard >= SILENT) await this.moved(key, true, heard);
    if ([...this.heard.values()].some((heard) => Date.now() - heard < SILENT)) await this.ctx.storage.setAlarm(Date.now() + SILENT / 3);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const attachment: Attachment = ws.deserializeAttachment() ?? {};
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
    const { device, server }: Attachment = ws.deserializeAttachment() ?? {};
    // A device's connection ends, so it may have gone.
    if (device && !server) await this.moved(device, false, Date.now(), ws);
  }

  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }
}
