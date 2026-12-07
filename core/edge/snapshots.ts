// Every Durable Object of the edge whose SQLite is data a person made (an app's Actor, an events Actor, Encryption,
// Permissions, Soft Delete) keeps a snapshot of it in the network's bucket, where Backups finds it, and can put it back.
// A snapshot is the database as the messages of a move (`actor/move.js`), compressed, in the Actor's own folder in the bucket,
// `<prefix><subject>/own/<app or service>/workers/snapshot`, beside where a server kept the database before. It's taken
// an hour after a change at the latest, by the object's one alarm, which is whichever is sooner of its own work's and the
// snapshot's (`Snapshots.arm`). Restoring replays the messages through `takeMove`, which checks every table row by row.
import { dumpMove, takeMove } from "./actor/move.js";
import { getKept, putKept } from "./network.ts";

/**
 * How long a changed database waits for its next snapshot, in milliseconds: an hour, so a Backups of any schedule keeps
 * one at most that old, and an object that's written all day makes 24 writes of its snapshot a day.
 */
const EVERY = 60 * 60 * 1000;

/** Whose database it is: where a server kept it (`<prefix><name>/own/<app>/`), which its snapshot is beside. */
export type Folder = { prefix: string; name: string; app: string };

const keyOf = ({ prefix, name, app }: Folder) => `${prefix}${name}/own/${app}/workers/snapshot`;

/** The messages of a move a snapshot keeps, as `dumpMove` makes them. */
export type Dump = { manifest: unknown; messages: unknown[] };

/** When an object's next snapshot is due, and the alarm that's the sooner of that and the object's own. */
export class Snapshots {
  /** `other`: the object's own alarm, or null: what the alarm is set no later than. Its Durable Object's alarm by default. */
  constructor(
    private storage: DurableObjectStorage,
    private other: () => Promise<number | null> = async () => (await storage.getAlarm()) ?? null,
  ) {}

  /** Remembers whose database it is, for a snapshot its alarm takes. */
  async remember(folder: Folder): Promise<void> {
    const was = await this.storage.get<Folder>("folder");
    if (was === undefined || was.prefix !== folder.prefix || was.name !== folder.name || was.app !== folder.app) await this.storage.put("folder", folder);
  }

  #wrote = false;

  /**
   * `exec` for the object's database that notes when a statement wrote a row, so a call that only read leaves no
   * snapshot due (`wrote`). Results are read in full, as `toArray` does.
   */
  sql(): (query: string, ...bindings: unknown[]) => Record<string, SqlStorageValue>[] {
    return (query, ...bindings) => {
      const cursor = this.storage.sql.exec(query, ...(bindings as SqlStorageValue[]));
      const rows = cursor.toArray();
      if (cursor.rowsWritten > 0) this.#wrote = true;
      return rows;
    };
  }

  /** A call is done: a snapshot is due if a statement of it wrote a row, and not if it only read. */
  async wrote(): Promise<boolean> {
    if (!this.#wrote) return false;
    this.#wrote = false;
    await this.changed();
    return true;
  }

  /** The database changed: a snapshot is due once it's waited, unless one is already due. */
  async changed(): Promise<void> {
    if ((await this.storage.get<number>("snapshot")) === undefined) {
      await this.storage.put("snapshot", Date.now() + EVERY);
      return this.arm();
    }
    // Its own work may have set the alarm later, or cleared it.
    const alarm = await this.storage.getAlarm();
    if (alarm === null || alarm > ((await this.storage.get<number>("snapshot")) ?? Infinity)) await this.arm();
  }

  /** The object's own alarm, which is what a snapshot of it keeps: its Durable Object's alarm, unless that's the snapshot's. */
  async own(): Promise<number | null> {
    const alarm = (await this.storage.getAlarm()) ?? null;
    return alarm === (await this.storage.get<number>("snapshot")) ? null : alarm;
  }

  /** Sets the alarm to whichever is sooner, or none where neither is wanted. */
  async arm(): Promise<void> {
    const wanted = [await this.other(), (await this.storage.get<number>("snapshot")) ?? null].filter((at): at is number => at !== null);
    if (wanted.length === 0) await this.storage.deleteAlarm();
    else await this.storage.setAlarm(Math.min(...wanted));
  }

  /** Takes the snapshot if it's due: from the object's alarm. Failures back off into the future instead of re-arming a past time in a tight loop. */
  async run(env: Env, dump: () => Promise<Dump>): Promise<void> {
    const due = await this.storage.get<number>("snapshot");
    const folder = await this.storage.get<Folder>("folder");
    if (due === undefined || due > Date.now() || folder === undefined) return;
    // Cleared first, so a write while it's made is snapshotted after.
    await this.storage.delete("snapshot");
    try {
      await keep(env, folder, dump);
      await this.storage.delete("snapshot fails");
    } catch (error) {
      const fails = (await this.storage.get<number>("snapshot fails")) ?? 0;
      const delay = Math.min(EVERY, 60_000 * 2 ** Math.min(fails, 6));
      await this.storage.put("snapshot fails", fails + 1);
      await this.storage.put("snapshot", Date.now() + delay);
      const message = error instanceof Error ? error.message : String(error);
      const subject = folder.name.replace(/^events\//, "");
      console.log(JSON.stringify({ telemetry: { name: `${folder.app} snapshot`, start: Date.now(), end: Date.now(), attributes: { "one.app": folder.app, ...(subject && { "one.for": subject }), "one.actor": folder.name, "one.outcome": "error" }, error: message.slice(0, 1000) } }));
    } finally {
      await this.arm();
    }
  }
}

/** Keeps the database `dump` gives in the bucket, in place of its last snapshot. */
export async function keep(env: Env, folder: Folder, dump: () => Promise<Dump>): Promise<Record<string, unknown>> {
  const { manifest, messages } = await dump();
  const at = Date.now();
  const kept = await new Response(new Blob([JSON.stringify({ v: 1, at, manifest, messages })]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const key = keyOf(folder);
  await putKept(env, key, kept);
  return { key, at, size: kept.byteLength };
}

/** Puts the last snapshot back as the database, by the messages of a move `take` takes in, each checked. */
export async function restore(env: Env, folder: Folder, take: (message: unknown) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const key = keyOf(folder);
  const kept = await getKept(env, key);
  if (kept === null) throw new Error(`there's no snapshot of ${folder.app}'s ${folder.name} at ${key}`);
  const { at, manifest, messages } = (await new Response(new Blob([kept]).stream().pipeThrough(new DecompressionStream("gzip"))).json()) as { at: number } & Dump;
  // Every restore is a move of its own, so a second isn't taken for the first.
  const from = `${key}@${at}:${Date.now()}`;
  await take({ op: "begin", from, manifest });
  for (const message of messages) await take({ op: "rows", from, message });
  const finished = await take({ op: "finish", from });
  if (finished.ok !== true) throw new Error(`${folder.app}'s snapshot doesn't match what was restored: ${JSON.stringify(finished)}`);
  return { key, at, restored: true, found: finished.found };
}

/**
 * What a service's or an events Actor's Durable Object does with a message of a move: a snapshot or a restore, or
 * `takeMove`. `folder` is whose database the object keeps, which the message says (`prefix`, `name`) beside its `op`.
 */
export async function moved(env: Env, storage: DurableObjectStorage, snapshots: Snapshots, app: string, message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
  const folder = { prefix: String(message.prefix ?? ""), name: String(message.name ?? "network"), app };
  if (message.op === "snapshot") return keep(env, folder, async () => dumpMove(storage, await snapshots.own()));
  if (message.op === "restore") {
    const restored = await restore(env, folder, (m) => takeMove(storage, m));
    // Taking it in set or cleared the alarm as the snapshot's own is.
    await snapshots.arm();
    return restored;
  }
  await snapshots.remember(folder);
  const answer = await takeMove(storage, message);
  if (message.op === "finish" && answer.ok === true) await snapshots.changed();
  return answer;
}
