// Who's here, in the network: the one Durable Object (`Presence`) that knows when each of the network's servers and
// devices was last here, and what each server says it is, which the edge's pieces and the network's servers ask
// (`/presence`, `relay.ts`).
//
// A server is here while it says what it is, every 15 s (`OneCore.Servers.Report`), which it does only while it does
// real work (`OneCore.Liveness`), and a device while it's connected to the network's relay, as the server running that
// says each time it says what it is (`devices`). Otherwise each was last seen when it last was. A server says what it
// is as that changes too (`OneCore.Release`): its `server_membership`, whether it's one of the network's servers, and
// its `server_daemon_status`, whether its program is starting, running or stopping. It's ready once it's active,
// running and here.
//
// It names the server that runs the network's relay (`relay`, `OneCore.Tunnel`): one of the network's own servers,
// the same while it's here, so whoever is connected to the relay stays, and another once it's gone.
//
// Servers are told when one of them comes or goes (`notifications/one/seen`), and the network's updater in the edge
// (`updater/updater.ts`) is told what each server says of itself and as one comes or goes, and what it answers is told
// to the network's servers through the edge's tunnel (`origin.ts`), and given each as it next says what it is.
import { DurableObject } from "cloudflare:workers";
import { hex } from "../ask.ts";
import { notify } from "../origin.ts";
import { servers as listed, reader } from "../presigner/presigner.ts";
import type { Input, Reported } from "../updater/rules.ts";
import { holder } from "./holder.ts";
import type { Presence as Here, Protocol, ServerReadyReason, ServerStatus } from "./common.ts";
import { unserved, type Request, type Tunnel } from "../fallback/decide.ts";

/**
 * How long a server may say nothing before it's taken as gone: it says what it is every 15 s
 * (`OneCore.Servers.Report`).
 */
const SILENT = 45_000;
/**
 * What a server is told when one of the network's servers comes or goes (`moved`), or says what it is: to ask who's on
 * again. Only one that came or went may have lost what it ran.
 */
const SEEN = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/seen", params: { moved: true } });
const SAID = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/seen", params: { moved: false } });
/**
 * How long a server that isn't here is still starting or stopping as it said, in milliseconds: one says it's starting
 * just before it's here, and one stopping to start again, to take an update, is starting again within a minute. Past
 * that it's stopped.
 */
const STARTING = 60_000;
const STOPPING = 60_000;
/** How long `probe` waits for the network's tunnel to answer: under a look of the fallback's (`fallback/decide.ts`). */
const PROBE = 1_500;
/**
 * How long a server isn't heard from before it's forgotten, as Consul reaps a node gone longer than its
 * `reconnect_timeout`: a server whose machine was reinstalled with a new key never says it's leaving. One that comes
 * back is known again as it says what it is, so forgetting loses nothing.
 */
const REAP = 24 * 60 * 60_000;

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
export class Presence extends DurableObject<Env> {
  /** When each server last said what it is, by its key, which is how it's here (`report`). */
  heard = new Map<string, number>();
  /** The runs of clients connected to the network's relay, by the device each is for, as the server running it last said. */
  devices = new Map<string, string[]>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      for (const [at, heard] of await ctx.storage.list<number>({ prefix: "heard " })) this.heard.set(at.slice("heard ".length), heard);
      this.devices = new Map(Object.entries((await ctx.storage.get<Record<string, string[]>>("devices")) ?? {}));
    });
  }

  /**
   * A server says what it is, `status`, its build, `version`, and the protocols it speaks, every `SILENT / 3` while it
   * does real work, which is how it's here. The other servers are told where that changed. Gives its presence now,
   * where the network's update is (`update`, the updater's last word to every server), and how many times a server has
   * come or gone (`moved`), by which a server that missed being told looks again.
   */
  async report(key: string, version: string, protocol: Protocol | undefined, status?: ServerStatus, update?: Reported, devices?: Record<string, string[]>) {
    const was = status && (await this.ctx.storage.get<ServerStatus>(`presence ${key}`));
    const now = Date.now();
    this.heard.set(key, now);
    await this.ctx.storage.put({ [`heard ${key}`]: now, [`version ${key}`]: version, [`protocol ${key}`]: protocol ?? null, ...(status && { [`presence ${key}`]: status }) });
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + SILENT / 3);
    // Starting, stopping, joining or leaving moves it, as coming or going does; saying the same again doesn't.
    if (status && (was?.server_membership !== status.server_membership || was?.server_daemon_status !== status.server_daemon_status)) await this.seen(true);
    await this.moved(key, true);
    if (update) await this.updated({ reported: { key, ...update } });
    const relay = await this.relay(key);
    if (relay === key && devices) await this.connected(devices);
    const [presence, said, moved] = await Promise.all([this.presence([key]), this.ctx.storage.get<string>("update"), this.ctx.storage.get<number>("moved")]);
    return { presence: presence[key], update: said ?? null, moved: moved ?? 0, relay, devices: Object.fromEntries(this.devices) };
  }

  /**
   * The server that runs the network's relay, as `key` says what it is (`holder.ts`), kept: a relay that's gone is run
   * again by the next of the network's servers to say what it is, within 15 s, and whoever was connected to it before
   * connects again.
   */
  async relay(key: string): Promise<string | null> {
    const was = (await this.ctx.storage.get<string>("relay")) ?? null;
    const now = holder(was, key, (server) => this.on(server), await listed(reader(this.env)));
    if (now === null || now === was) return now;
    await this.ctx.storage.put("relay", now);
    told("relay moved", { "one.server": now, ...(was && { "one.was": was }) });
    if (was) await this.connected({});
    return now;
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
        this.ctx.waitUntil(notify(this.env, answered.broadcast));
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
    this.ctx.waitUntil(notify(this.env, moved ? SEEN : SAID));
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

  /**
   * `request` found no server to take it (`origin.ts`), now: what wakes the network's fallback server
   * (`fallback/decide.ts`).
   */
  async unserved(request: Request) {
    const was = (await this.ctx.storage.get<number>("unserved at")) ?? null;
    const now = unserved(was, Date.now(), request);
    if (now !== was) await this.ctx.storage.put("unserved at", now);
  }

  /** When a client's request last found no server (`unserved`), or `null`. */
  async lastUnserved(): Promise<number | null> {
    return (await this.ctx.storage.get<number>("unserved at")) ?? null;
  }

  /**
   * Asks the network's tunnel whether a replica answers, as the fallback's Durable Object does at each look while it
   * isn't running (`fallback/worker.ts`), and gives what it found, or `null` where nothing answered within `PROBE`. It
   * asks with no origin secret, so a server refuses it at once (403) and runs nothing for it. Where Cloudflare says
   * there's none (530, `tunnel-530`), every server not heard from since it asked is gone, as one whose machine is off
   * or whose network dropped is, or one stopping for good, but for one starting or restarting onto an update: with no
   * replica, it takes no call through the edge, and the relay it ran is gone with its tunnel's.
   */
  async probe(): Promise<Tunnel | null> {
    const asked = Date.now();
    const answer = await fetch(this.env.ORIGIN, { signal: AbortSignal.timeout(PROBE), redirect: "manual" }).catch(() => null);
    if (answer === null) return null;
    await answer.body?.cancel();
    if (answer.status !== 530) return "answered";
    const said = await this.ctx.storage.get<ServerStatus>([...this.heard.keys()].map((key) => `presence ${key}`));
    for (const [key, heard] of this.heard) {
      // One starting isn't in the tunnel yet, and one stopping to restart onto an update is back in seconds; one
      // stopping for good, as its machine shuts down, is gone with its replica.
      const status = said.get(`presence ${key}`);
      const restarting = status?.server_daemon_status === "stopping" && status.server_update_status !== "up_to_date";
      if (heard >= asked || status?.server_daemon_status === "starting" || restarting) continue;
      this.heard.delete(key);
      await this.ctx.storage.delete(`heard ${key}`);
      await this.moved(key, true, heard);
    }
    const relay = await this.ctx.storage.get<string>("relay");
    if (relay && !this.on(relay)) await this.connected({});
    return "empty";
  }

  /** Whether each of `keys` is here, as the relay's `presence` says. */
  async presence(keys: string[]): Promise<Record<string, Here | null>> {
    const [left, said] = await Promise.all([
      this.ctx.storage.get<number>(keys.map((key) => `seen ${key}`)),
      this.ctx.storage.get<ServerStatus>(keys.map((key) => `presence ${key}`)),
    ]);
    const presence = (key: string): Here | null => {
      const [connected, last_seen, status] = [this.on(key), left.get(`seen ${key}`), said.get(`presence ${key}`)];
      if (!connected && last_seen === undefined && !status) return null;
      const here: Here = { connected, ...(!connected && last_seen !== undefined && { last_seen }) };
      if (!status) return here;
      const { server_membership, server_daemon_status: daemon, server_update_status, last_call, alarm, aside, at } = status;
      const lasts = daemon === "starting" ? STARTING : daemon === "stopping" ? STOPPING : 0;
      const server_daemon_status = connected || Date.now() - at < lasts ? daemon : "stopped";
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

  /** Whether `device` is here: a server said what it is within `SILENT`, and a device is connected to the relay. */
  on(device: string) {
    const heard = this.heard.get(device);
    if (heard !== undefined) return Date.now() - heard < SILENT;
    return this.devices.has(device);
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

  /** Every `SILENT / 3` while a server is here: one that hasn't said what it is within `SILENT` has gone since it last did. */
  async alarm() {
    for (const [key, heard] of this.heard) if (Date.now() - heard >= SILENT) await this.moved(key, true, heard);
    // With the server running the relay gone, nobody is connected to it.
    const relay = await this.ctx.storage.get<string>("relay");
    if (relay && !this.on(relay)) await this.connected({});
    if ([...this.heard.values()].some((heard) => Date.now() - heard < SILENT)) await this.ctx.storage.setAlarm(Date.now() + SILENT / 3);
  }
}
