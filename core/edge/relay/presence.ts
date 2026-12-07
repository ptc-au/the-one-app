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
  /** Decrypted app environment values cached by `${name}\0${sealed}` so `Who/environmentOpened` runs once per ciphertext. */
  #opened = new Map<string, string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      // One row per device. `runs` is the JSON list of runs a relay reports for it (null when none does), `here` is
      // what `moved` last recorded, and `seen` is when it was last recorded gone.
      ctx.storage.sql.exec("create table if not exists devices (id text primary key, linked integer not null default 0, runs text, here integer, seen integer)");
      await this.#moveKeyValues();
    });
  }

  /** Moves what earlier builds kept as key-value blobs (`via`, `linked`, `here <id>`, `seen <id>`) into `devices`, then deletes them. */
  async #moveKeyValues() {
    const { storage } = this.ctx;
    const [via, linked, here, seen] = await Promise.all([
      storage.get<Record<string, string[]>>("via"),
      storage.get<string[]>("linked"),
      storage.list<boolean>({ prefix: "here " }),
      storage.list<number>({ prefix: "seen " }),
    ]);
    if (!via && !linked && !here.size && !seen.size) return;
    storage.transactionSync(() => {
      const row = (id: string) => storage.sql.exec("insert or ignore into devices (id) values (?)", id);
      for (const [id, runs] of Object.entries(via ?? {})) {
        row(id);
        storage.sql.exec("update devices set runs = ? where id = ?", JSON.stringify(runs), id);
      }
      for (const id of linked ?? []) {
        row(id);
        storage.sql.exec("update devices set linked = 1 where id = ?", id);
      }
      for (const [key, value] of here) {
        const id = key.slice("here ".length);
        row(id);
        storage.sql.exec("update devices set here = ? where id = ?", value ? 1 : 0, id);
      }
      for (const [key, value] of seen) {
        const id = key.slice("seen ".length);
        row(id);
        storage.sql.exec("update devices set seen = ? where id = ?", value, id);
      }
    });
    await storage.delete(["via", "linked", ...here.keys(), ...seen.keys()]);
  }

  connectedCount() {
    return this.ctx.storage.sql.exec<{ n: number }>("select count(*) as n from devices where linked = 1 or runs is not null").one().n;
  }

  /** Device IDs holding an active `DeviceLink` WebSocket, avoiding N per-device DO wakeups in `devicesList()`. */
  linkedIds(): string[] {
    return this.ctx.storage.sql.exec<{ id: string }>("select id from devices where linked = 1").toArray().map((row) => row.id);
  }

  /** The rows of the given devices. One JSON parameter instead of one per ID, since SQLite limits a query's parameters. */
  #rows(keys: string[]) {
    return this.ctx.storage.sql
      .exec<{ id: string; linked: number; relayed: number; seen: number | null }>(
        "select id, linked, runs is not null as relayed, seen from devices where id in (select value from json_each(?))",
        JSON.stringify(keys),
      )
      .toArray();
  }

  /** Online (DeviceLink connected) and lastSeen (ms since epoch) from the same presence keys sign-in reads. */
  deviceStatus(keys: string[]): Record<string, { online: boolean; lastSeen: number | null }> {
    const rows = new Map(this.#rows(keys).map((row) => [row.id, row]));
    return Object.fromEntries(
      keys.map((key) => {
        const row = rows.get(key);
        const online = row?.linked === 1;
        return [key, { online, lastSeen: online ? null : (row?.seen ?? null) }];
      }),
    );
  }

  async linked(device: string, on: boolean) {
    const sql = this.ctx.storage.sql;
    const had = sql.exec<{ linked: number }>("select linked from devices where id = ?", device).toArray()[0]?.linked === 1;
    if (on === had) return;
    sql.exec("insert into devices (id, linked) values (?, ?) on conflict (id) do update set linked = excluded.linked", device, on ? 1 : 0);
    this.#moved(device);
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
    const sql = this.ctx.storage.sql;
    const was = new Map(sql.exec<{ id: string; runs: string }>("select id, runs from devices where runs is not null").toArray().map((row) => [row.id, row.runs]));
    const now = new Map(Object.entries(devices).map(([device, runs]) => [device, JSON.stringify(runs)]));
    const changed = [...now].filter(([device, runs]) => was.get(device) !== runs);
    const gone = [...was.keys()].filter((device) => !now.has(device));
    if (!changed.length && !gone.length) return;
    this.ctx.storage.transactionSync(() => {
      for (const device of gone) sql.exec("update devices set runs = null where id = ?", device);
      for (const [device, runs] of changed) sql.exec("insert into devices (id, runs) values (?, ?) on conflict (id) do update set runs = excluded.runs", device, runs);
      for (const device of [...gone, ...changed.filter(([device]) => !was.has(device)).map(([device]) => device)]) this.#moved(device);
    });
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

  presence(keys: string[]): Record<string, Here | null> {
    const rows = new Map(this.#rows(keys).map((row) => [row.id, row]));
    return Object.fromEntries(
      keys.map((key) => {
        const row = rows.get(key);
        const connected = row?.linked === 1 || row?.relayed === 1;
        if (!connected && (row?.seen ?? null) === null) return [key, null];
        return [key, { connected, ...(!connected && { last_seen: row!.seen! }) }];
      }),
    );
  }

  /** Records a device coming or going, and when it went. */
  #moved(device: string, at = Date.now()) {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ on: number; here: number | null }>("select (linked = 1 or runs is not null) as \"on\", here from devices where id = ?", device).toArray()[0];
    if (!row) return;
    const here = row.on === 1;
    if (row.here !== null && (row.here === 1) === here) return;
    // A first record of a device that isn't here counts as a departure, as it did when the flag was a key.
    sql.exec("update devices set here = ?, seen = case when ? then seen else ? end where id = ?", here ? 1 : 0, here ? 1 : 0, at, device);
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
