// Every Durable Object of the edge whose SQLite is data a person made (an app's Actor, an events Actor, Encryption,
// Permissions, Soft Delete, Vault) keeps a snapshot of it in the network's bucket, where Backups finds it, and can put it back.
// A snapshot is the database as the lines of a move (`actor/move.js`), gzipped, written as it's read so the object never holds
// the database. Each is a version, `<prefix><subject>/own/<app or service>/workers/snapshots/<time>`, and the last few are
// kept. `workers/snapshot` beside them points at the newest and the ones before it, and is written last, so a dump that fails
// leaves the last good snapshot the one it points at. It's taken after a change by the object's one alarm, which is
// whichever is sooner of its own work's and the snapshot's (`Snapshots.arm`). Restoring replays the lines through `takeMove`.
import { dumpMove, takeMove } from "./actor/move.js";
import { open, put, putStream, read, remove, type BucketEnv } from "./bucket.ts";

/**
 * How long a changed database waits for its next snapshot, in milliseconds: 15 minutes, so a database loses at most that
 * much, and an object that's written all day makes 96 snapshots of two writes each a day (a version and the pointer).
 */
const EVERY = 15 * 60 * 1000;

/** Whose database it is: where a server kept it (`<prefix><name>/own/<app>/`), which its snapshot is beside. */
export type Folder = { prefix: string; name: string; app: string };

const keyOf = ({ prefix, name, app }: Folder) => `${prefix}${name}/own/${app}/workers/snapshot`;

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

  async #wanted(): Promise<number[]> {
    return [await this.other(), (await this.storage.get<number>("snapshot")) ?? null].filter((at): at is number => at !== null);
  }

  /** Sets the alarm to whichever is sooner, or none where neither is wanted. */
  async arm(): Promise<void> {
    const wanted = await this.#wanted();
    if (wanted.length === 0) await this.storage.deleteAlarm();
    else await this.storage.setAlarm(Math.min(...wanted));
  }

  /** Arms the alarm where work is due and the alarm isn't set for it: Cloudflare gives up on a handler that keeps throwing, and a deploy can drop one. */
  async ensure(): Promise<void> {
    const wanted = await this.#wanted();
    if (wanted.length === 0) return;
    const alarm = await this.storage.getAlarm();
    if (alarm === null || alarm > Math.min(...wanted)) await this.storage.setAlarm(Math.min(...wanted));
  }

  /** Takes the snapshot if it's due: from the object's alarm. Failures back off into the future instead of re-arming a past time in a tight loop. */
  async run(env: BucketEnv, dump: () => Promise<ReadableStream<Uint8Array>>): Promise<void> {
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

/** How many versions of a snapshot are kept. A bad newest one (a database that was wrong when it was taken) leaves two to take by hand. */
const VERSIONS = 3;

/** What `workers/snapshot` says: the newest snapshot's key and time, and the versions kept, newest first. */
type Pointer = { v: 2; at: number; key: string; versions: string[] };

/** The pointer, or null where there's none, or where the object is a snapshot of the first kind (the whole database gzipped in that one object), which every Actor has since replaced. */
async function pointerOf(env: BucketEnv, folder: Folder): Promise<Pointer | null> {
  const bytes = await read(env, keyOf(folder));
  return bytes === null || bytes[0] !== 0x7b ? null : (JSON.parse(new TextDecoder().decode(bytes)) as Pointer);
}

/** Keeps the database `dump` gives in the bucket as the newest version, and the last few before it. */
export async function keep(env: BucketEnv, folder: Folder, dump: () => Promise<ReadableStream<Uint8Array>>): Promise<Record<string, unknown>> {
  const at = Date.now();
  const key = `${keyOf(folder)}s/${at}`;
  const size = await putStream(env, key, (await dump()).pipeThrough(new CompressionStream("gzip")));
  const was = await pointerOf(env, folder);
  const versions = [key, ...(was?.versions ?? [])];
  await put(env, keyOf(folder), new TextEncoder().encode(JSON.stringify({ v: 2, at, key, versions: versions.slice(0, VERSIONS) } satisfies Pointer)));
  for (const gone of versions.slice(VERSIONS)) await remove(env, gone);
  return { key, at, size };
}

/** Removes an Actor's snapshots (`forget`), once its data has moved to another Actor and the old ones are stale. */
export async function forget(env: BucketEnv, folder: Folder): Promise<void> {
  const pointer = await pointerOf(env, folder);
  for (const key of new Set([...(pointer?.versions ?? []), ...(pointer ? [pointer.key] : [])])) await remove(env, key);
  await remove(env, keyOf(folder));
}

/** The lines of a gzipped stream of text. A last line with no newline after it is a stream that was cut short. */
async function* linesOf(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.pipeThrough(new DecompressionStream("gzip")).pipeThrough(new TextDecoderStream()).getReader();
  let rest = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += value;
    let from = 0;
    for (let end = rest.indexOf("\n"); end !== -1; end = rest.indexOf("\n", from)) {
      yield rest.slice(from, end);
      from = end + 1;
    }
    rest = rest.slice(from);
  }
  if (rest !== "") throw new Error("the snapshot's last line is cut short");
}

/** Puts the last snapshot back as the database, by the messages of a move `take` takes in. */
export async function restore(env: BucketEnv, folder: Folder, take: (message: unknown) => Promise<Record<string, unknown>>, older = 0): Promise<Record<string, unknown>> {
  const pointerKey = keyOf(folder);
  const pointer = await pointerOf(env, folder);
  if (pointer === null) throw new Error(`there's no snapshot of ${folder.app}'s ${folder.name} at ${pointerKey}`);
  // An older version, where the newest is a bad one: `versions` lists them newest first.
  const key = older > 0 ? pointer.versions[older] : pointer.key;
  if (!key) throw new Error(`${folder.app}'s ${folder.name} has ${pointer.versions.length} snapshots, so no version ${older}`);
  const at = older > 0 ? Number(key.split("/").at(-1)) : pointer.at;
  const version = await open(env, key);
  if (version === null) throw new Error(`${folder.app}'s snapshot ${key} is missing, which ${pointerKey} points at`);
  // Every restore is a move of its own, so a second isn't taken for the first.
  const from = `${key}:${Date.now()}`;
  let rows: Record<string, number> | undefined;
  let began = false;
  for await (const line of linesOf(version.response.body!)) {
    const message = JSON.parse(line);
    if (!began) {
      await take({ op: "begin", from, manifest: message.manifest });
      began = true;
    } else if (message.rows !== undefined) rows = message.rows;
    else await take({ op: "rows", from, message });
  }
  if (rows === undefined) throw new Error(`${folder.app}'s snapshot ${key} is cut short`);
  const finished = await take({ op: "finish", from, rows });
  if (finished.ok !== true) throw new Error(`${folder.app}'s snapshot doesn't match what was restored: ${JSON.stringify(finished)}`);
  return { key, at, restored: true, found: finished.found };
}

/**
 * What a service's or an events Actor's Durable Object does with a message of a move: a snapshot or a restore, or
 * `takeMove`. `folder` is whose database the object keeps, which the message says (`prefix`, `name`) beside its `op`.
 */
export async function moved(env: BucketEnv, storage: DurableObjectStorage, snapshots: Snapshots, app: string, message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
  const folder = { prefix: String(message.prefix ?? ""), name: String(message.name ?? "network"), app };
  if (message.op === "snapshot") return keep(env, folder, async () => dumpMove(storage, await snapshots.own()));
  if (message.op === "restore") {
    const restored = await restore(env, folder, (m) => takeMove(storage, m), Number(message.version ?? 0));
    // Taking it in set or cleared the alarm as the snapshot's own is.
    await snapshots.arm();
    return restored;
  }
  await snapshots.remember(folder);
  const answer = await takeMove(storage, message);
  if (message.op === "finish" && answer.ok === true) await snapshots.changed();
  return answer;
}
