// Who's here, in the network: the one Durable Object (`Presence`) that knows when each of the network's servers and
// devices was last here, and what each server says it is, which the edge's pieces and the network's servers ask
// (`/presence`, `relay.ts`).
//
// A server is here while its WebSocket here is open and answered (`KEEPALIVE`, `core/runtime/src/serve/presence.rs`),
// and a device while it's connected to the network's relay, as the server running that says each time it says what
// it is (`devices`). Otherwise each was last seen when it last was. A server says what it
// is as that changes too (`core/runtime/src/serve/presence.rs`): its `server_membership`, whether it's one of the
// network's servers, and its `server_daemon_status`, whether its program is starting, running or stopping. It's
// ready once it's active, running and here.
//
// It names the server that runs the network's relay (`relay`, `core/runtime/src/serve/tunnel.rs`): one of the
// network's own servers, the same while it's here, so whoever is connected to the relay stays, and another once it's
// gone.
//
// Servers are told when one of them comes or goes (`notifications/one/seen`), and the network's updater in the edge
// (`updater/updater.ts`) is told what each server says of itself and as one comes or goes, and what it answers is told
// to the network's servers through the edge's tunnel (`origin.ts`), and given each as it next says what it is.
import { DurableObject } from "cloudflare:workers";
import { hex } from "../ask.ts";
import { durable } from "../durable.ts";
import { notify } from "../origin.ts";
import { latestTelemetry, servers as listed } from "../network.ts";
import type { Input, Reported } from "../updater/rules.ts";
import { active, here, holder, KEEPALIVE, type Active } from "./holder.ts";
import { reportOf, type Presence as Here, type Protocol, type ServerReadyReason, type ServerStatus } from "./common.ts";
import { asleep, unserved, waking, type Request, type Tunnel } from "../server/decide.ts";
import { ASK, FAILING, FAILING_HOLD, failing, NO_SERVER, outage, recipients, taken, type Hook, type Outage } from "./outage.ts";

declare global {
  interface Env {
    /**
     * The network's Cloudflare server's Durable Object (`server/worker.ts`), where the network has one: `../deployer/deploy.ts` binds
     * it once its Worker is deployed, as Cloudflare refuses a binding to a Worker that isn't there.
     */
    SERVER?: DurableObjectNamespace<import("../server/worker.ts").Server>;
  }
}

/**
 * A subscription to the network's alerts, as its servers keep it (`GreptimeDB.Rules`), which the edge sends its own
 * alert to where there's no server (`outage.ts`): a webhook, and its Standard Webhooks secret (`whsec_…`), for the alert
 * it's subscribed to (`Hook`).
 */
export type Subscription = { id: string; url: string; secret: string } & Hook;
/** One delivery of an alert to a subscription: tried at `at`, `tries` times so far. */
type Delivery = { id: string; subscription: Subscription; body: string; tries: number; at: number };
/**
 * How long a delivery that failed waits before it's tried again, and how many tries it has, as the network's own
 * deliveries do (`core/runtime/src/serve/events.rs`). One being sent is left to whoever sends it for `SENDING`,
 * which a send outlasts.
 */
const WAITS = [60_000, 300_000, 1_800_000];
const TRIES = 5;
const SENDING = 60_000;
/** How often the telemetry waiting for a server to take it is looked at (`taking`), how often `one_relay_devices` is emitted, and how long the alerts the edge raised are kept for a device to poll. */
const TAKING = 5 * 60_000;
const DEVICES_METRIC = 60_000;
const RAISED = 7 * 24 * 3_600_000;
/** An alert the edge raised, as `events/poll` gives it, with its number among them. */
type Raised = { seq: number; occurrence: { eventId: string; name: string; timestamp: string; data: Record<string, unknown>; _meta: { place: string } } };
/** How soon after a call found no server another is let tell the Cloudflare server (`unserved`): a held call finds none every 250 ms. */
const TELL = 2_000;

/** How a server's WebSocket ends as it stops on purpose, having stopped writing: it's gone at once. */
export const STOPPING_CLOSE = { code: 1000, reason: "stopping" };

/**
 * What a server is told when one of the network's servers comes or goes (`moved`), or says what it is: to ask who's on
 * again. Only one that came or went may have lost what it ran.
 */
const SEEN = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/seen", params: { moved: true } });
const SAID = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/seen", params: { moved: false } });
/** How long `probe` waits for the network's tunnel to answer: under a look of the Cloudflare server's (`server/decide.ts`). */
const PROBE = 1_500;
/** How long the network's tunnel answers 502 or nothing before it's taken as having no replica (`probe`). */
const DEAD = 5_000;
/**
 * How long a server isn't heard from before it's forgotten, as Consul reaps a node gone longer than its
 * `reconnect_timeout`: a server whose machine was reinstalled with a new key never says it's leaving. One that comes
 * back is known again as it says what it is, so forgetting loses nothing.
 */
const REAP = 24 * 60 * 60_000;

/**
 * Says `name` happened, with `attributes`, and `error` where it's a problem, in Telemetry as a span of its own, with
 * ids of its own: lines the relay's Durable Object says at once without them, as one alarm judging two servers, would
 * be taken as one (`apps/greptimedb/edge/worker.ts`).
 */
function told(name: string, attributes: Record<string, string | number | boolean>, error?: string) {
  const id = (bytes: number) => hex.encode(crypto.getRandomValues(new Uint8Array(bytes)));
  const trace = id(16);
  const at = Date.now();
  console.log(JSON.stringify({ telemetry: { name, traceparent: `00-${trace}-${id(8)}-01`, parent: `00-${trace}-${id(8)}-01`, start: at, end: at, attributes, ...(error && { error }) } }));
}
export class Presence extends DurableObject<Env> {
  /** The runs of clients connected to the network's relay, by the device each is for, as the server running it last said. */
  devices = new Map<string, string[]>();
  /** The runs of clients connected to the edge's own relay (`forward.ts`), by the device each is for, as it last said. */
  via = new Map<string, string[]>();
  /** Devices holding a WebSocket link to the edge (`DeviceLink`, `link.ts`). */
  linkedDevices = new Set<string>();
  /** Whether the Cloudflare server's Durable Object has looked here, so it's made where it should be (`worker.ts`'s `object`), and may be told. */
  cloudflare = false;
  /** When the edge last answered each server whose WebSocket ended without its saying it's stopping (`KEEPALIVE`). */
  closed = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.waitUntil(this.sealing().catch((error) => console.log(JSON.stringify({ presence: "environment not sealed yet", error: String(error) }))));
    ctx.blockConcurrencyWhile(async () => {
      this.devices = new Map(Object.entries((await ctx.storage.get<Record<string, string[]>>("devices")) ?? {}));
      this.via = new Map(Object.entries((await ctx.storage.get<Record<string, string[]>>("via")) ?? {}));
      this.linkedDevices = new Set((await ctx.storage.get<string[]>("linked")) ?? []);
      this.cloudflare = (await ctx.storage.get<boolean>("cloudflare")) ?? false;
      // A server's `ping` is answered without waking this object (`KEEPALIVE`).
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
      for (const [at, when] of await ctx.storage.list<number>({ prefix: "closed " })) this.closed.set(at.slice("closed ".length), when);
      // A WebSocket this object accepted and no longer has, as where Cloudflare reset it and ended them, was answered
      // until now at most.
      for (const at of (await ctx.storage.list({ prefix: "socket " })).keys()) {
        const key = at.slice("socket ".length);
        if (this.answered(key) === undefined && !this.closed.has(key)) await this.ended(key, Date.now());
      }
    });
  }

  /** When the edge last answered `socket`'s ping, or accepted it. */
  last(socket: WebSocket) {
    return Math.max(this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0, (socket.deserializeAttachment() as { at: number }).at);
  }

  /** When the edge last answered the server `key` over a WebSocket open here, but `except`, if it has one. */
  answered(key: string, except?: WebSocket) {
    const open = this.ctx.getWebSockets(key).filter((socket) => socket !== except && socket.readyState === WebSocket.OPEN);
    return open.length ? Math.max(...open.map((socket) => this.last(socket))) : undefined;
  }

  /** The server `key` opens its WebSocket here (`relay.ts`'s `/presence`): it's here while it's open. */
  async fetch(request: globalThis.Request) {
    const key = request.headers.get("one-server")!;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [key]);
    const now = Date.now();
    server.serializeAttachment({ at: now });
    await this.wake(now + KEEPALIVE);
    this.closed.delete(key);
    await this.ctx.storage.delete(`closed ${key}`);
    await this.ctx.storage.put(`socket ${key}`, true);
    await this.moved(key, true);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A server says what it is over its WebSocket, as a report (`reportOf`), and is answered as `/presence` answers one. */
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const [key] = this.ctx.getTags(socket);
    let said: Record<string, unknown>;
    try {
      said = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return socket.send(JSON.stringify({ error: "What was sent isn't JSON" }));
    }
    const report = reportOf(key, said);
    if (typeof report === "string") return socket.send(JSON.stringify({ error: report }));
    const { version, protocol, status, update, devices, error } = report;
    const presence = await this.report(key, version, protocol, status, update, devices);
    const attributes = Object.fromEntries(Object.entries({ server: key.slice(0, 8), ...presence }).map(([name, value]) => [`one.${name}`, value]));
    console.log(JSON.stringify({ telemetry: { start: Date.now(), end: Date.now(), attributes, error } }));
    socket.send(JSON.stringify(await this.told()));
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string) {
    const [key] = this.ctx.getTags(socket);
    if (this.answered(key, socket) !== undefined) return;
    if (code === STOPPING_CLOSE.code && reason === STOPPING_CLOSE.reason) {
      await this.ctx.storage.delete(`socket ${key}`);
      await this.moved(key, true);
      await this.active();
    } else await this.ended(key, this.last(socket));
  }

  async webSocketError(socket: WebSocket) {
    const [key] = this.ctx.getTags(socket);
    if (this.answered(key, socket) === undefined) await this.ended(key, this.last(socket));
  }

  /** The server `key`'s WebSocket ended without its saying it's stopping, last answered at `last`: it's gone `KEEPALIVE` after. */
  async ended(key: string, last: number) {
    this.closed.set(key, last);
    await this.ctx.storage.put(`closed ${key}`, last);
    await this.wake(last + KEEPALIVE);
  }

  /** What every server is told, as each answer to what it says and whenever any of it changes (`push`). */
  async told() {
    const [said, moved, relay, active] = await Promise.all([this.ctx.storage.get<string>("update"), this.ctx.storage.get<number>("moved"), this.ctx.storage.get<string>("relay"), this.current()]);
    return { update: said ?? null, moved: moved ?? 0, relay: relay ?? null, active, devices: Object.fromEntries(this.connectedDevices()) };
  }

  /** Tells every server with a WebSocket here what's changed (`told`). */
  async push() {
    const sockets = this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
    if (!sockets.length) return;
    const told = JSON.stringify(await this.told());
    for (const socket of sockets) socket.send(told);
  }

  /**
   * A server says what it is, `status`, its build, `version`, and the protocols it speaks, over its WebSocket as that
   * changes. The other servers are told where that changed. Gives its presence now.
   */
  async report(key: string, version: string, protocol: Protocol | undefined, status?: ServerStatus, update?: Reported, devices?: Record<string, string[]>) {
    const was = status && (await this.ctx.storage.get<ServerStatus>(`presence ${key}`));
    // The last call it took is kept, as one whose program restarted onto an update says it has taken none: those it
    // took are in the program that ended, whose last word said when. The network's Cloudflare server, told so, stopped
    // at once as idle while calls came every few seconds (PTC, 4 Dec).
    const last_call = Math.max(status?.last_call ?? 0, was?.last_call ?? 0) || undefined;
    await this.ctx.storage.put({ [`version ${key}`]: version, [`protocol ${key}`]: protocol ?? null, ...(status && { [`presence ${key}`]: { ...status, ...(last_call && { last_call }) } }) });
    // Starting, stopping, joining or leaving moves it, as coming or going does; saying the same again doesn't.
    if (status && (was?.server_membership !== status.server_membership || was?.server_daemon_status !== status.server_daemon_status)) await this.seen(true);
    await this.moved(key, true);
    if (update) await this.updated({ reported: { key, ...update } });
    if ((await this.ctx.storage.get<Outage>("outage")) || (await this.ctx.storage.get<Outage>("failing"))) await this.look();
    const relay = await this.relay(key);
    if (relay === key && devices) await this.connected(devices);
    await this.active(key);
    return (await this.presence([key]))[key];
  }

  /**
   * The server that runs the network's relay, as `key` says what it is (`holder.ts`), kept: a relay that's gone is run
   * again by the next of the network's servers to say what it is, or at the alarm, and whoever was connected to it
   * before connects again. One stopping for good runs it no more, as its relay stops with it: where the edge waited for
   * it to go quiet, a call over the relay found no server for over a minute (PTC, 4 Dec). One stopping to
   * restart onto an update keeps it, as `one serve run` keeps the relay running through the restart.
   */
  async relay(key: string): Promise<string | null> {
    const was = (await this.ctx.storage.get<string>("relay")) ?? null;
    const servers = await listed(this.env);
    const said = await this.ctx.storage.get<ServerStatus>(servers.map((server) => `presence ${server}`));
    const own = servers.filter((server) => {
      const status = said.get(`presence ${server}`);
      return !(status?.server_daemon_status === "stopping" && status.server_update_status === "up_to_date");
    });
    const now = holder(was, key, (server) => this.on(server), own);
    if (now === null || now === was) return now;
    await this.ctx.storage.put("relay", now);
    told("relay moved", { "one.server": now, ...(was && { "one.was": was }) });
    if (was) await this.connected({});
    await this.push();
    return now;
  }

  /**
   * The network's active server (`holder.ts`'s `active`), looked at again as `key` says what it is (that one first
   * among those ready) and at each alarm, kept. Every server is told where it moved, as of one that came or went.
   */
  /** The network's active server, as last looked at (`active`). */
  async current(): Promise<Active> {
    return (await this.ctx.storage.get<Active>("active")) ?? { key: null, epoch: 0 };
  }

  /** The network's active server and whether it's ready right now (`/network/server`). */
  async activeServer(): Promise<Active & { ready: boolean }> {
    const { key, epoch } = await this.current();
    const ready = key !== null && !!(await this.presence([key]))[key]?.server_ready;
    return { key, epoch, ready };
  }

  async active(key?: string): Promise<Active> {
    const was = await this.current();
    const servers = await listed(this.env);
    const here = await this.presence(servers);
    const ready = servers.filter((server) => here[server]?.server_ready).sort((a, b) => Number(b === key) - Number(a === key));
    const at = was.key !== null ? here[was.key] : null;
    // Restarting onto an update by the same key, for as long as the network's update gives it to be back.
    const restarting = was.key !== null && was.key === (await this.restarting());
    const now = active(was, was.key !== null && servers.includes(was.key) && (!!at?.server_ready || restarting), ready);
    if (now === was) return was;
    await this.ctx.storage.put("active", now);
    told("active server moved", { "one.epoch": now.epoch, ...(now.key && { "one.server": now.key }), ...(was.key && { "one.was": was.key }) });
    await this.seen(true);
    return now;
  }

  /** The devices connected to either relay, with the runs of each. */
  connectedDevices() {
    const all = new Map(this.devices);
    for (const [device, runs] of this.via) all.set(device, [...new Set([...(all.get(device) ?? []), ...runs])]);
    return all;
  }

  /** Total distinct devices connected over either relay or `DeviceLink`. */
  connectedCount() {
    return new Set([...this.devices.keys(), ...this.via.keys(), ...this.linkedDevices]).size;
  }

  /** Tracks whether `device` holds a `DeviceLink` WebSocket (`link.ts`), and keeps the 1-minute metric alarm armed. */
  async linked(device: string, on: boolean) {
    const had = this.linkedDevices.has(device);
    if (on === had) return;
    if (on) this.linkedDevices.add(device);
    else this.linkedDevices.delete(device);
    await this.ctx.storage.put("linked", [...this.linkedDevices]);
    await this.ensureMetricAlarm();
  }

  /** The network's HTTPS address, as set on the edge or last told by a server. */
  async networkAddress(): Promise<string | null> {
    return this.env.ADDRESS ?? (await this.ctx.storage.get<string>("network")) ?? null;
  }

  /** Ensures the 1-minute alarm that emits `one_relay_devices` is armed. */
  async ensureMetricAlarm() {
    await this.wake(Date.now() + DEVICES_METRIC);
  }

  /** Emits the connected device count once a minute to Basin Pipelines (`one_relay_devices`), so the `devices dropping` alert rule has data. */
  async emitDeviceCount() {
    const now = Date.now();
    const last = (await this.ctx.storage.get<number>("devices metric at")) ?? 0;
    if (now - last < DEVICES_METRIC - 5_000) return;
    await this.ctx.storage.put("devices metric at", now);
    const part = this.env.PARTS?.["telemetry"];
    const service = part ? (this.env[part as keyof Env] as unknown as Fetcher | undefined) : undefined;
    if (typeof service?.fetch !== "function") return;
    const count = this.connectedCount();
    await service.fetch("https://internal/telemetry/client", {
      method: "POST",
      headers: { "content-type": "application/json", "one-internal-telemetry": "1" },
      body: JSON.stringify({
        metrics: [
          {
            timestamp: now * 1000,
            metric_name: "one_relay_devices",
            value: count,
            le: null,
            service_name: "one-edge",
            host_name: "edge",
            one_app: null,
            one_tool: null,
            one_outcome: null,
            one_for: null,
            one_device: null,
            attributes: { "service.name": "one-edge", "host.name": "edge" },
          },
        ],
      }),
    });
  }

  /** The runs of clients connected to the edge's own relay (`forward.ts`) are `devices`, by the device each is for: each device that came or went moved. */
  async relayed(devices: Record<string, string[]>) {
    const now = new Map(Object.entries(devices));
    const moved = [...new Set([...this.via.keys(), ...now.keys()])].filter((device) => this.via.has(device) !== now.has(device));
    const same = !moved.length && [...now].every(([device, runs]) => JSON.stringify(runs) === JSON.stringify(this.via.get(device)));
    if (same) return;
    this.via = now;
    await this.ctx.storage.put("via", devices);
    for (const device of moved) await this.moved(device, false);
    await this.push();
  }

  /**
   * The runs of clients connected to the network's relay are `devices`, by the device each is for, as the server running
   * it says: each device that came or went moved.
   */
  async connected(devices: Record<string, string[]>) {
    const now = new Map(Object.entries(devices));
    const moved = [...new Set([...this.devices.keys(), ...now.keys()])].filter((device) => this.devices.has(device) !== now.has(device));
    const same = !moved.length && [...now].every(([device, runs]) => JSON.stringify(runs) === JSON.stringify(this.devices.get(device)));
    if (same) return;
    this.devices = now;
    await this.ctx.storage.put("devices", devices);
    for (const device of moved) await this.moved(device, false);
    await this.push();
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
      using answered = await durable(this.env.UPDATER, "network", (updater) => updater.update(input, servers));
      if (answered.broadcast) {
        await this.ctx.storage.put("update", answered.broadcast);
        this.ctx.waitUntil(notify(this.env, answered.broadcast));
        await this.push();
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
    const heard = (key: string) => Math.max(left.get(`seen ${key}`) ?? 0, said.get(`presence ${key}`)?.at ?? 0);
    const gone = new Set(keys.filter((key) => !this.on(key) && Date.now() - heard(key) > REAP));
    for (let at = 0; at < gone.size; at += 32) {
      await this.ctx.storage.delete([...gone].slice(at, at + 32).flatMap((key) => [`version ${key}`, `protocol ${key}`, `presence ${key}`, `seen ${key}`, `here ${key}`]));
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
    this.ctx.waitUntil(notify(this.env, moved ? SEEN : SAID));
    if (moved) this.tell();
    if (moved) await this.push();
  }

  /**
   * Tells the network's Cloudflare server's Durable Object something changed that its next look may answer differently
   * to (`server/decide.ts`): a server came or went, or a call found none. It looks then, where it would only by its
   * last look's word, or its Worker's cron within a minute. Not waited for, and one that doesn't get there is the cron's.
   */
  tell() {
    if (!this.cloudflare || !this.env.SERVER) return;
    this.ctx.waitUntil(durable(this.env.SERVER, "server", (server) => server.look()).catch((error) => console.log(JSON.stringify({ presence: "Cloudflare server not told", error: String(error) }))));
  }

  /**
   * What a request that found no server is told of the network (`mcp/mcp.ts`): that it's asleep, which is none of its servers
   * here, none restarting onto an update, and its Cloudflare server not running, which a call wakes, or that a server is
   * on its way, which is a server that restarts for a release, or steps aside for another, or a Cloudflare server that is
   * starting (`asleep` and `waking` in `server/decide.ts`). Only a request in the background is told it's asleep, as it
   * holds its requests back until its person asks something.
   */
  async sleeping(): Promise<"asleep" | "waking" | null> {
    const here = (await listed(this.env)).some((key) => this.on(key));
    const running = this.cloudflare && !!this.env.SERVER && (await durable(this.env.SERVER, "server", (server) => server.running()));
    const seen = { here, restarting: (await this.restarting()) !== null, running };
    return asleep(seen) ? "asleep" : waking(seen) ? "waking" : null;
  }

  /**
   * `request` found no server to take it (`origin.ts`), now: what wakes the network's Cloudflare server
   * (`server/decide.ts`).
   */
  async unserved(request: Request) {
    const was = (await this.ctx.storage.get<number>("unserved at")) ?? null;
    const now = unserved(was, Date.now(), request);
    // A call looking for a server again every 250 ms is kept, and told to the Cloudflare server, once per `TELL`: what reads it (`outage`, `decide`) counts in minutes, and each write is a billed row.
    const fresh = now !== was && (was === null || now! - was >= TELL);
    if (fresh) {
      await this.ctx.storage.put("unserved at", now);
      this.tell();
    }
    if (request !== "notification") await this.look();
  }

  /**
   * A server says the values of its environment that the network's apps read, as it
   * starts and as they change: the network's Cloudflare server is given them as its own when it starts
   * (`server/worker.ts`), so a key changed in the servers' environment reaches it as they restart onto it. They're kept
   * sealed to the edge's own key, as the Vault's secrets are (`core/edge/vault/secrets.ts`), so a read of this object's
   * storage shows none.
   */
  async hold(environment: Record<string, string>) {
    const who = this.env.WHO;
    if (!who?.environmentSealed) throw new Error("This network's edge has no sign-in to seal the servers' environment with");
    const sealed = Object.fromEntries(await Promise.all(Object.entries(environment).map(async ([name, value]) => [name, await who.environmentSealed!(name, value)])));
    await this.ctx.storage.put("environment sealed", sealed);
    await this.ctx.storage.delete("environment");
    // Which names, never a value.
    told("one.environment.sealed", { "one.names": Object.keys(environment).sort().join(","), "one.count": Object.keys(environment).length });
  }

  /**
   * Adds any missing environment values (such as a Cloudflare-only network's `network-server` Worker secrets, synced by
   * Infisical) without replacing what a home server posted (`hold`).
   */
  async seed(defaults: Record<string, string>) {
    const sealed = (await this.ctx.storage.get<Record<string, string>>("environment sealed")) ?? {};
    const missing = Object.entries(defaults).filter(([name]) => !(name in sealed));
    if (missing.length === 0) return;
    const who = this.env.WHO;
    if (!who?.environmentSealed) return;
    const added = Object.fromEntries(await Promise.all(missing.map(async ([name, value]) => [name, await who.environmentSealed!(name, value)])));
    await this.ctx.storage.put("environment sealed", { ...sealed, ...added });
    told("one.environment.sealed", { "one.names": Object.keys({ ...sealed, ...added }).sort().join(","), "one.count": Object.keys(sealed).length + missing.length });
  }

  /** What the build before kept as servers said it, in plain (`environment`), sealed where it is, and gone. */
  async sealing() {
    const plain = await this.ctx.storage.get<Record<string, string>>("environment");
    if (plain) await this.hold(plain);
  }

  /**
   * What the network's Cloudflare server is started with (`server/worker.ts`): what servers last said of their
   * environment (`hold`), opened, and the bucket's keys, the edge's own. A server serves only with those
   * (`container-keys` in `checks/assumptions.ts`), and the edge always has them, where a secret of the Cloudflare server's
   * Worker is gone with the Worker (6 Dec: PTC's, kept by Infisical, stayed with `network-fallback` as it was renamed).
   */
  async environment(): Promise<Record<string, string>> {
    const who = this.env.WHO;
    const sealed = (await this.ctx.storage.get<Record<string, string>>("environment sealed")) ?? {};
    const opened = await Promise.all(Object.entries(sealed).map(async ([name, value]) => [name, await who?.environmentOpened?.(name, value)] as const));
    const { BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY } = this.env;
    return { ...Object.fromEntries(opened.filter((one): one is [string, string] => typeof one[1] === "string")), BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY };
  }

  /** The network's servers say who's subscribed to its alerts, and its address, which the edge's own alert says. */
  async subscribed(subscriptions: Subscription[], network: string) {
    await this.ctx.storage.put({ subscriptions, network });
  }

  /**
   * Whether calls find a server (`outage.ts`), as a call finds none and at the alarm when the answer next can change
   * while it keeps an outage; and what that sends, sent.
   */
  async look() {
    const { storage } = this.ctx;
    const now = Date.now();
    const was = (await storage.get<Outage>("outage")) ?? null;
    const unservedAt = await this.lastUnserved();
    const { kept, send } = outage(was, { now, unserved: unservedAt });
    if (kept) {
      if (kept.since !== was?.since || kept.fired !== was.fired) await storage.put("outage", kept);
    } else if (was) await storage.delete("outage");
    if (send) await this.alerted(send, (kept ?? was)!.since, now);
    const failed = (await storage.get<Outage>("failing")) ?? null;
    const failedAt = (await storage.get<number>("failed at")) ?? null;
    const next = failing(failed, { now, failed: failedAt });
    if (next.kept) {
      if (next.kept.since !== failed?.since || next.kept.fired !== failed.fired) await storage.put("failing", next.kept);
    } else if (failed) await storage.delete("failing");
    if (next.send) await this.alerted(next.send, (next.kept ?? failed)!.since, now);
    await this.deliver();
    // Each kept goes as calls stop finding none for `ASK`, or as the edge stops failing for `FAILING_HOLD`, or fires.
    if (kept && unservedAt !== null) await this.wake(Math.min(unservedAt + ASK, kept.fired ? Infinity : kept.since + NO_SERVER));
    if (next.kept && failedAt !== null) await this.wake(Math.min(failedAt + FAILING_HOLD, next.kept.fired ? Infinity : next.kept.since + FAILING));
  }

  /** An isolate of the edge's Worker failed most of its requests lately (`edge.ts`), now. */
  async failed() {
    await this.ctx.storage.put("failed at", Date.now());
    await this.look();
  }

  /** Its alarm, by `at` or sooner. */
  async wake(at: number) {
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm || alarm > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Has the alert `network down` sent to each subscription as the network's servers send theirs
   * (`core/runtime/src/serve/events.rs` does: `greptimedb.alert_firing`, then `greptimedb.alert_resolved`, with the
   * same data), since `since`, so whoever is subscribed to those hears it with no change. Its label `cause` says
   * which of the two it is.
   */
  async alerted(name: "no_server" | "no_server_resolved" | "edge_failing" | "edge_failing_resolved" | "telemetry_untaken" | "telemetry_untaken_resolved", since: number, now: number) {
    const { storage } = this.ctx;
    const [subscriptions, network, outbox] = await Promise.all([storage.get<Subscription[]>("subscriptions"), storage.get<string>("network"), storage.get<Delivery[]>("outbox")]);
    const minutes = Math.round((now - since) / 60_000);
    const firing = !name.endsWith("_resolved");
    const telemetry = name.startsWith("telemetry_untaken");
    // The same rule the network's servers raise for it (`apps/greptimedb/server/rules.ts`), so whoever filters by it hears either.
    const rule = telemetry ? "telemetry not arriving" : "network down";
    const cause = telemetry ? "telemetry not taken" : name.startsWith("no_server") ? "no server" : "edge failing";
    const description = {
      "no server": firing
        ? `No server has answered the network's requests for ${minutes} min, and its Cloudflare server hasn't taken over.`
        : `A server answers the network's requests again, after ${minutes} min with none.`,
      "edge failing": firing
        ? `The edge's Worker has failed most of its requests for ${minutes} min.`
        : `The edge's Worker answers its requests again, after ${minutes} min failing most of them.`,
      "telemetry not taken": firing
        ? `A server is ready, and no new telemetry has landed in R2 for ${minutes} min.`
        : `Telemetry is landing in R2 again, after ${minutes} min with none.`,
    }[cause];
    const data = { network: network ?? null, rule, labels: { cause }, value: minutes, detail: null, since: new Date(since).toISOString(), resolved: firing ? null : new Date(now).toISOString(), kind: "edge", reason: null, summary: `${rule}: cause ${cause} (${minutes}). ${description}` };
    const event = firing ? "greptimedb.alert_firing" : "greptimedb.alert_resolved";
    const occurrence = { eventId: `evt_greptimedb_network_${random().slice(0, 16)}`, name: event, timestamp: new Date(now).toISOString(), data, _meta: { place: rule } };
    const body = JSON.stringify({ eventId: occurrence.eventId, name: event, timestamp: occurrence.timestamp, data });
    await this.raised(occurrence, now);
    told(event, { "one.subscriptions": (subscriptions ?? []).length, "one.rule": rule, "one.cause": cause });
    const queued = recipients(subscriptions ?? [], event, data, now).map((subscription) => ({ id: `msg_${random()}`, subscription, body, tries: 0, at: now }));
    await storage.put("outbox", [...(outbox ?? []), ...queued]);
  }

  /** Keeps `occurrence`, which the edge raised, for `RAISED`, for a device to poll (`polled`). */
  async raised(occurrence: Raised["occurrence"], now: number) {
    const { storage } = this.ctx;
    const was = (await storage.get<Raised[]>("raised")) ?? [];
    const seq = (was.at(-1)?.seq ?? 0) + 1;
    await storage.put("raised", [...was.filter((kept) => now - Date.parse(kept.occurrence.timestamp) < RAISED), { seq, occurrence }]);
  }

  /** Looks up an edge-raised alert occurrence by its `eventId`, for `events_read` on the server. */
  async read(id: string) {
    const kept = (await this.ctx.storage.get<Raised[]>("raised")) ?? [];
    return kept.find((r) => r.occurrence.eventId === id)?.occurrence ?? null;
  }

  /**
   * What a device polls the network's events for (`events/poll`, `core/runtime/src/serve/events.rs`) when no server
   * answers: the alerts the edge raised since it last asked, named `name` and whose data has each of `arguments`. A
   * device's first poll here has nothing, as a poll with no cursor does, and begins at what happens next. They go once,
   * to the device that asked, and the device's cursor is the server's, so none is given back.
   */
  async polled(device: string, name: string, arguments_: Record<string, unknown>) {
    const { storage } = this.ctx;
    const [raised, polled] = await Promise.all([storage.get<Raised[]>("raised"), storage.get<number>(`polled ${device} ${name}`)]);
    const head = raised?.at(-1)?.seq ?? 0;
    if (polled === head) return [];
    await storage.put(`polled ${device} ${name}`, head);
    if (polled === undefined) return [];
    return (raised ?? []).filter((kept) => kept.seq > polled && kept.occurrence.name === name && Object.entries(arguments_).every(([key, value]) => kept.occurrence.data[key] === value)).map((kept) => kept.occurrence);
  }

  /**
   * Whether the network's telemetry is landing in R2 (`outage.ts`, `taken`), every `TAKING` while a server is here:
   * checks the newest Iceberg metadata commit of `opentelemetry_traces` (`latestTelemetry`).
   */
  async taking() {
    const { storage } = this.ctx;
    const now = Date.now();
    if (now - ((await storage.get<number>("taking at")) ?? 0) < TAKING) return;
    await storage.put("taking at", now);
    const latest = await latestTelemetry(this.env).catch(() => undefined);
    // A failed look is no news.
    if (latest === undefined) return;
    const servers = await listed(this.env);
    const presence = await this.presence(servers);
    const was = (await storage.get<Outage>("untaken")) ?? null;
    const { kept, send } = taken(was, { now, waiting: latest === null ? null : Math.max(0, now - latest), served: Object.values(presence).some((here) => here?.server_ready) });
    if (kept) {
      if (kept.since !== was?.since || kept.fired !== was.fired) await storage.put("untaken", kept);
    } else if (was) await storage.delete("untaken");
    if (send) {
      await this.alerted(send, (kept ?? was)!.since, now);
      await this.deliver();
    }
  }

  /**
   * Sends each delivery that's due, signed as Standard Webhooks says; one that fails waits, and goes after `TRIES`. Its
   * alarm is at the next one due.
   */
  async deliver() {
    const { storage } = this.ctx;
    const due = ((await storage.get<Delivery[]>("outbox")) ?? []).filter((delivery) => delivery.at <= Date.now());
    // Each is left to this send for `SENDING`, so another look meanwhile doesn't send it too.
    const change = async (f: (outbox: Delivery[]) => Delivery[]) => storage.put("outbox", f((await storage.get<Delivery[]>("outbox")) ?? []));
    const ids = new Set(due.map((delivery) => delivery.id));
    if (due.length) await change((outbox) => outbox.map((delivery) => (ids.has(delivery.id) ? { ...delivery, at: Date.now() + SENDING } : delivery)));
    for (const delivery of due) {
      const failed = await send(delivery);
      const tries = delivery.tries + 1;
      if (failed) told("edge alert not delivered", { "one.tries": tries }, failed);
      await change((outbox) =>
        outbox.flatMap((kept) => (kept.id !== delivery.id ? [kept] : !failed || tries >= TRIES ? [] : [{ ...kept, tries, at: Date.now() + WAITS[Math.min(tries, WAITS.length) - 1] }])),
      );
    }
    const waiting = ((await storage.get<Delivery[]>("outbox")) ?? []).map((delivery) => delivery.at);
    if (waiting.length) await this.wake(Math.min(...waiting));
  }

  /** When a client's request last found no server (`unserved`), or `null`. */
  async lastUnserved(): Promise<number | null> {
    return (await this.ctx.storage.get<number>("unserved at")) ?? null;
  }

  /**
   * What the Cloudflare server's Durable Object looks at each time it looks (`server/worker.ts`), in one call: whether the
   * network's tunnel has a replica (`probe`, asked first), the network's servers and who's here of them, and when a
   * call last found no server. Each look was four calls to the edge, which Cloudflare bills each. The first look tells
   * it the Cloudflare server's Durable Object is there to be told (`tell`).
   */
  async looked(): Promise<{ tunnel: Tunnel | null; servers: string[]; presence: Record<string, Here | null>; restarting: string | null; unserved: number | null; sleepAfter: number | null }> {
    if (!this.cloudflare) {
      this.cloudflare = true;
      await this.ctx.storage.put("cloudflare", true);
    }
    const tunnel = await this.probe();
    const servers = await listed(this.env);
    // How long it stays on with no call, in ms, as the network's owner chose (`sign-in set_network`'s `sleep_after`).
    const minutes = (await this.env.WHO?.sleepAfter?.()) ?? null;
    return { tunnel, servers, presence: await this.presence(servers), restarting: await this.restarting(), unserved: await this.lastUnserved(), sleepAfter: minutes && minutes * 60_000 };
  }

  /**
   * Asks the network's tunnel whether a replica answers, as the Cloudflare server's Durable Object does at each look
   * (`server/worker.ts`), and gives what it found, or `null` where it can't tell yet. It asks with no origin secret,
   * so a server refuses it at once (403) and runs nothing for it. Where Cloudflare says there's none (530,
   * `tunnel-530`), or the tunnel has answered 502 or nothing within `PROBE` for `DEAD`, it's empty: no server takes a
   * call through the edge, whatever `presence` says of them, which takes a server as gone only once the edge hasn't
   * answered it for `KEEPALIVE`, as one taken as gone sooner may still run writes (`holder.ts`).
   */
  async probe(): Promise<Tunnel | null> {
    const now = Date.now();
    const answer = await fetch(this.env.ORIGIN, { signal: AbortSignal.timeout(PROBE), redirect: "manual" }).catch(() => null);
    await answer?.body?.cancel();
    // One that closed has no replica at once (530).
    if (answer?.status === 530) return "empty";
    if (answer !== null && answer.status !== 502) {
      await this.ctx.storage.delete("tunnel unanswered");
      return "answered";
    }
    // A replica whose server froze or lost its network is still Cloudflare's for a minute or more, and answers 502 or
    // nothing (4 Dec: a frozen server's, for over 77 s). So 502 or no answer, for `DEAD` from the first, is none too,
    // as of when it began.
    const since = (await this.ctx.storage.get<number>("tunnel unanswered")) ?? now;
    await this.ctx.storage.put("tunnel unanswered", since);
    if (now - since < DEAD) return null;
    return "empty";
  }

  /** Whether each of `keys` is here, as the relay's `presence` says. */
  async presence(keys: string[]): Promise<Record<string, Here | null>> {
    const [left, said, restarting] = await Promise.all([
      this.ctx.storage.get<number>(keys.map((key) => `seen ${key}`)),
      this.ctx.storage.get<ServerStatus>(keys.map((key) => `presence ${key}`)),
      this.restarting(),
    ]);
    const presence = (key: string): Here | null => {
      const [connected, last_seen, status] = [this.on(key), left.get(`seen ${key}`), said.get(`presence ${key}`)];
      if (!connected && last_seen === undefined && !status) return null;
      const here: Here = { connected, ...(!connected && last_seen !== undefined && { last_seen }) };
      if (!status) return here;
      const { server_membership, server_daemon_status: daemon, server_update_status, last_call, alarm, aside } = status;
      // One gone is stopped, but the one the network's update has restarting, which is as it last said till it's back.
      const server_daemon_status = connected || key === restarting ? daemon : "stopped";
      const server_ready = server_membership === "active" && server_daemon_status === "running" && !aside;
      const server_ready_reason: ServerReadyReason | undefined = server_ready ? undefined
        : server_daemon_status === "stopped" ? "stopped"
        : server_daemon_status === "running" && aside ? "aside"
        : server_membership === "joining" ? "joining"
        : server_membership === "leaving" || server_daemon_status === "stopping" ? "draining"
        : "starting";
      return { ...here, server_membership, server_daemon_status, server_update_status, server_ready, ...(server_ready_reason && { server_ready_reason }), ...(last_call && { last_call }), ...(alarm && { alarm }) };
    };
    return Object.fromEntries(keys.map((key) => [key, presence(key)]));
  }

  /**
   * The server the network's update has restarting onto its build, till its time to be back is up (`updater/rules.ts`'s
   * `restarting`), as its last word to every server says, or `null`.
   */
  async restarting(): Promise<string | null> {
    const update = await this.ctx.storage.get<string>("update");
    const slot: { key: string; until: number } | null | undefined = update ? JSON.parse(update).params?.restarting : null;
    return slot && Date.now() < slot.until ? slot.key : null;
  }

  /**
   * Whether `device` is here: the edge answered a server over its WebSocket within `KEEPALIVE`, open or since ended
   * without its saying it's stopping; and a device is connected to the relay.
   */
  on(device: string) {
    const answered = this.answered(device) ?? this.closed.get(device);
    if (answered !== undefined) return here(answered, Date.now(), KEEPALIVE);
    return this.devices.has(device) || this.via.has(device);
  }

  /**
   * Keeps whether `device` is here as something changed (`on`). Once it's gone it was last seen `at`, and a server's
   * coming or going is told to every server and the network's updater.
   */
  async moved(device: string, server: boolean, at = Date.now()) {
    const here = this.on(device);
    // Not known before this was kept: as it was before, a connection that comes is coming, and one that goes is going.
    const was = (await this.ctx.storage.get<boolean>(`here ${device}`)) ?? !here;
    if (here === was) return;
    await this.ctx.storage.put({ [`here ${device}`]: here, ...(!here && { [`seen ${device}`]: at }) });
    if (!server) return;
    told("relay server here", { "one.server": device, "one.here": here });
    await this.seen();
    await this.updated({ seen: device });
  }

  /** At `KEEPALIVE` after a server was last answered, and whenever an outage or a delivery is due. */
  async alarm() {
    for (const [key, closed] of this.closed) {
      if (Date.now() - closed < KEEPALIVE) continue;
      this.closed.delete(key);
      await this.ctx.storage.delete([`closed ${key}`, `socket ${key}`]);
      await this.moved(key, true, closed);
    }
    // One gone quiet with its WebSocket open, whose network dropped without a word, is closed: it's gone.
    for (const socket of this.ctx.getWebSockets()) {
      const [key] = this.ctx.getTags(socket);
      const last = this.last(socket);
      if (socket.readyState !== WebSocket.OPEN || Date.now() - last < KEEPALIVE) continue;
      socket.close(1001, "keepalive");
      if (this.answered(key) !== undefined) continue;
      await this.ctx.storage.delete(`socket ${key}`);
      await this.moved(key, true, last);
    }
    await this.look();
    await this.taking().catch((error) => told("edge telemetry check failed", {}, String(error)));
    await this.emitDeviceCount().catch((error) => told("edge device count metric failed", {}, String(error)));
    await this.active();
    // With the server running the relay gone, nobody is connected to it, and a server here with its WebSocket open runs
    // it, which says what it is only as that changes.
    const relay = await this.ctx.storage.get<string>("relay");
    if (relay && !this.on(relay)) {
      await this.connected({});
      for (const key of new Set(this.ctx.getWebSockets().map((socket) => this.ctx.getTags(socket)[0])))
        if (this.on(key) && (await this.relay(key)) !== relay) break;
    }
    await this.wake(Date.now() + DEVICES_METRIC);
    for (const closed of this.closed.values()) await this.wake(closed + KEEPALIVE);
    for (const socket of this.ctx.getWebSockets()) if (socket.readyState === WebSocket.OPEN) await this.wake(this.last(socket) + KEEPALIVE);
  }
}

const random = () => hex.encode(crypto.getRandomValues(new Uint8Array(12)));

/**
 * Sends one delivery, as the network's own are (`core/runtime/src/serve/events.rs`): signed with its subscription's
 * secret, given five seconds, following no redirect. Gives why it failed, or nothing where its receiver answered 2xx.
 */
async function send({ id, subscription, body }: Delivery): Promise<string | null> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(subscription.secret.slice("whsec_".length)), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)))));
  try {
    const answer = await fetch(subscription.url, {
      method: "POST",
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
      headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${signature}`, "x-mcp-subscription-id": subscription.id },
    });
    return answer.ok ? null : `it answered ${answer.status}`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
