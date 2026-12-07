// Tracks connected devices (Relay DO and DeviceLink), emits `one_relay_devices` metrics,
// delivers edge outage alerts, and forwards release notifications to `NetworkUpdater`.
import { DurableObject } from "cloudflare:workers";
import { hex } from "../ask.ts";
import { durable } from "../durable.ts";
import type { Input } from "../updater/rules.ts";
import type { Presence as Here } from "./common.ts";
import { FAILING, FAILING_HOLD, failing, recipients, type Hook, type Outage } from "./outage.ts";

export type Subscription = { id: string; url: string; secret: string } & Hook;
type Delivery = { id: string; subscription: Subscription; body: string; tries: number; at: number };
type Raised = { seq: number; occurrence: { eventId: string; name: string; timestamp: string; data: Record<string, unknown>; _meta: { place: string } } };

const WAITS = [60_000, 300_000, 1_800_000];
const TRIES = 5;
const SENDING = 60_000;
const DEVICES_METRIC = 60_000;
const RAISED = 7 * 24 * 3_600_000;

function told(name: string, attributes: Record<string, string | number | boolean>, error?: string) {
  const id = (bytes: number) => hex.encode(crypto.getRandomValues(new Uint8Array(bytes)));
  const trace = id(16);
  const at = Date.now();
  console.log(JSON.stringify({ telemetry: { name, traceparent: `00-${trace}-${id(8)}-01`, parent: `00-${trace}-${id(8)}-01`, start: at, end: at, attributes, ...(error && { error }) } }));
}

export class Presence extends DurableObject<Env> {
  /** Devices connected to the edge Relay DO (`forward.ts`), keyed by device ID. */
  via = new Map<string, string[]>();
  /** Devices holding an active `DeviceLink` WebSocket (`link.ts`). */
  linkedDevices = new Set<string>();
  /** Decrypted app environment values cached by `${name}\0${sealed}` so `Who/environmentOpened` runs once per ciphertext. */
  #opened = new Map<string, string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.via = new Map(Object.entries((await ctx.storage.get<Record<string, string[]>>("via")) ?? {}));
      this.linkedDevices = new Set((await ctx.storage.get<string[]>("linked")) ?? []);
    });
  }

  connectedCount() {
    return new Set([...this.via.keys(), ...this.linkedDevices]).size;
  }

  /** Device IDs holding an active `DeviceLink` WebSocket, avoiding N per-device DO wakeups in `devicesList()`. */
  linkedIds(): string[] {
    return [...this.linkedDevices];
  }

  /** Online (DeviceLink connected) and lastSeen (ms since epoch) from the same presence keys sign-in reads. */
  async deviceStatus(keys: string[]): Promise<Record<string, { online: boolean; lastSeen: number | null }>> {
    if (!keys.length) return {};
    const left = await this.ctx.storage.get<number>(keys.map((key) => `seen ${key}`));
    return Object.fromEntries(
      keys.map((key) => {
        const online = this.linkedDevices.has(key);
        return [key, { online, lastSeen: online ? null : (left.get(`seen ${key}`) ?? null) }];
      }),
    );
  }

  async linked(device: string, on: boolean) {
    const had = this.linkedDevices.has(device);
    if (on === had) return;
    if (on) this.linkedDevices.add(device);
    else this.linkedDevices.delete(device);
    await this.ctx.storage.put("linked", [...this.linkedDevices]);
    await this.moved(device);
    await this.ensureMetricAlarm();
  }

  async networkAddress(): Promise<string | null> {
    return this.env.ADDRESS ?? (await this.ctx.storage.get<string>("network")) ?? null;
  }

  /**
   * Opens the network's sealed app environment variables (`BACKUPS_*`, `GOOGLE_ACCOUNT_*`, etc.)
   * stored in this Durable Object, merged with the bucket keys from this Worker's own env.
   */
  async environment(): Promise<Record<string, string>> {
    const who = this.env.WHO;
    const sealed = (await this.ctx.storage.get<Record<string, string>>("environment sealed")) ?? {};
    const opened = await Promise.all(
      Object.entries(sealed).map(async ([name, value]) => {
        const key = `${name}\0${value}`;
        const hit = this.#opened.get(key);
        if (hit !== undefined) return [name, hit] as const;
        const plain = await who?.environmentOpened?.(name, value);
        if (typeof plain === "string") this.#opened.set(key, plain);
        return [name, plain] as const;
      }),
    );
    const { BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY } = this.env;
    return { ...Object.fromEntries(opened.filter((one): one is [string, string] => typeof one[1] === "string")), BUCKET, ACCESS_KEY_ID, SECRET_ACCESS_KEY };
  }

  /** Starts the device count's alarm, which runs only while a device is connected. */
  async ensureMetricAlarm() {
    if (this.connectedCount() > 0) await this.wake(Date.now() + DEVICES_METRIC);
  }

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

  async relayed(devices: Record<string, string[]>) {
    const now = new Map(Object.entries(devices));
    const moved = [...new Set([...this.via.keys(), ...now.keys()])].filter((device) => this.via.has(device) !== now.has(device));
    const same = !moved.length && [...now].every(([device, runs]) => JSON.stringify(runs) === JSON.stringify(this.via.get(device)));
    if (same) return;
    this.via = now;
    await this.ctx.storage.put("via", devices);
    for (const device of moved) await this.moved(device);
    await this.ensureMetricAlarm();
  }

  async updated(input: Input): Promise<object | null> {
    try {
      using answered = await durable(this.env.UPDATER, "network", (updater) => updater.update(input));
      return answered.status;
    } catch (error) {
      console.log(JSON.stringify({ telemetry: { start: Date.now(), end: Date.now(), attributes: { "one.updater": Object.keys(input)[0] }, error: `The network's updater wasn't told: ${error}` } }));
      return null;
    }
  }

  async subscribed(subscriptions: Subscription[], network: string) {
    await this.ctx.storage.put({ subscriptions, network });
  }

  async look() {
    const { storage } = this.ctx;
    const now = Date.now();
    const failed = (await storage.get<Outage>("failing")) ?? null;
    const failedAt = (await storage.get<number>("failed at")) ?? null;
    const next = failing(failed, { now, failed: failedAt });
    if (next.kept) {
      if (next.kept.since !== failed?.since || next.kept.fired !== failed.fired) await storage.put("failing", next.kept);
    } else if (failed) await storage.delete("failing");
    if (next.send) await this.alerted(next.send, (next.kept ?? failed)!.since, now);
    await this.deliver();
    if (next.kept && failedAt !== null) await this.wake(Math.min(failedAt + FAILING_HOLD, next.kept.fired ? Infinity : next.kept.since + FAILING));
  }

  async failed() {
    await this.ctx.storage.put("failed at", Date.now());
    await this.look();
  }

  async wake(at: number) {
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm || alarm > at) await this.ctx.storage.setAlarm(at);
  }

  async alerted(name: "edge_failing" | "edge_failing_resolved", since: number, now: number) {
    const { storage } = this.ctx;
    const [subscriptions, network, outbox] = await Promise.all([storage.get<Subscription[]>("subscriptions"), storage.get<string>("network"), storage.get<Delivery[]>("outbox")]);
    const minutes = Math.round((now - since) / 60_000);
    const firing = !name.endsWith("_resolved");
    const rule = "network down";
    const cause = "edge failing";
    const description = firing
      ? `The edge's Worker has failed most of its requests for ${minutes} min.`
      : `The edge's Worker answers its requests again, after ${minutes} min failing most of them.`;
    const data = { network: network ?? null, rule, labels: { cause }, value: minutes, detail: null, since: new Date(since).toISOString(), resolved: firing ? null : new Date(now).toISOString(), kind: "edge", reason: null, summary: `${rule}: cause ${cause} (${minutes}). ${description}` };
    const event = firing ? "telemetry.alert_firing" : "telemetry.alert_resolved";
    const occurrence = { eventId: `evt_telemetry_network_${random().slice(0, 16)}`, name: event, timestamp: new Date(now).toISOString(), data, _meta: { place: rule } };
    const body = JSON.stringify({ eventId: occurrence.eventId, name: event, timestamp: occurrence.timestamp, data });
    await this.raised(occurrence, now);
    told(event, { "one.subscriptions": (subscriptions ?? []).length, "one.rule": rule, "one.cause": cause });
    const queued = recipients(subscriptions ?? [], event, data, now).map((subscription) => ({ id: `msg_${random()}`, subscription, body, tries: 0, at: now }));
    await storage.put("outbox", [...(outbox ?? []), ...queued]);
  }

  async raised(occurrence: Raised["occurrence"], now: number) {
    const { storage } = this.ctx;
    const was = (await storage.get<Raised[]>("raised")) ?? [];
    const seq = (was.at(-1)?.seq ?? 0) + 1;
    await storage.put("raised", [...was.filter((kept) => now - Date.parse(kept.occurrence.timestamp) < RAISED), { seq, occurrence }]);
  }

  async read(id: string) {
    const kept = (await this.ctx.storage.get<Raised[]>("raised")) ?? [];
    return kept.find((r) => r.occurrence.eventId === id)?.occurrence ?? null;
  }

  async deliver() {
    const { storage } = this.ctx;
    const due = ((await storage.get<Delivery[]>("outbox")) ?? []).filter((delivery) => delivery.at <= Date.now());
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

  async presence(keys: string[]): Promise<Record<string, Here | null>> {
    const left = await this.ctx.storage.get<number>(keys.map((key) => `seen ${key}`));
    const of = (key: string): Here | null => {
      const [connected, last_seen] = [this.on(key), left.get(`seen ${key}`)];
      if (!connected && last_seen === undefined) return null;
      return { connected, ...(!connected && last_seen !== undefined && { last_seen }) };
    };
    return Object.fromEntries(keys.map((key) => [key, of(key)]));
  }

  on(device: string) {
    return this.linkedDevices.has(device) || this.via.has(device);
  }

  async moved(device: string, at = Date.now()) {
    const here = this.on(device);
    const was = (await this.ctx.storage.get<boolean>(`here ${device}`)) ?? !here;
    if (here === was) return;
    await this.ctx.storage.put({ [`here ${device}`]: here, ...(!here && { [`seen ${device}`]: at }) });
  }

  async alarm() {
    await this.look();
    await this.emitDeviceCount().catch((error) => told("edge device count metric failed", {}, String(error)));
    // The last count, 0, is sent above; with no device connected the next alarm is `linked` or `relayed`'s.
    await this.ensureMetricAlarm();
  }
}

const random = () => hex.encode(crypto.getRandomValues(new Uint8Array(12)));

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
