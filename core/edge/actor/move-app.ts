// Moves an app's Actors from one id to another, as deploying it again for another owner does: every
// Actor keeps its subject (and its events), and its database is snapshotted from the old id and restored into the Actor of
// the new id (`move.js`, `snapshots.ts`), then the old one is cleared. A move that fails leaves the old data where it was;
// only a restore whose tables match the old ones row for row and hash for hash lets the old one go.
//
// Only the edge can do it: an app has no view of the Actors of an id it no longer has, and the ids of both sides are
// `idOf(<owner>, <name>)` (`deploy/code.ts`), which the deploy chooses.
import { idOf } from "../deploy/code.ts";
import { durable } from "../durable.ts";
import { list } from "../bucket.ts";
import { forget, type Folder } from "../snapshots.ts";

type Table = { name: string; rows: number; sha256: string };
type Tables = { tables: Table[] };
type Restored = { restored: boolean; found: Record<string, number> };

export type Owner = { owner: string; name: string };

export type Moved = {
  actor: string;
  /** Each table's rows and SHA-256, as both Actors had it. */
  tables: Table[];
};

/** The Actors of `app` whose snapshots are kept: an app Actor's, and its events' under `events/<subject>`. */
export async function actorFolders(env: Env, app: string): Promise<Folder[]> {
  const suffix = `/own/${app}/workers/snapshot`;
  const folders = new Map<string, Folder>();
  for (const key of await list(env, "")) {
    const root = key.startsWith("runtime/") ? key.slice("runtime/".length) : key;
    if (!root.endsWith(suffix) || root.length === suffix.length) continue;
    const name = root.slice(0, -suffix.length);
    const prefix = key.startsWith("runtime/") ? "runtime/" : "";
    folders.set(`${prefix}${name}`, { prefix, name, app });
  }
  return [...folders.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `folder` as an Actor of `to`, which is where its data is moved: same subject and events, the app's new id. */
const moved = (to: string, folder: Folder) => ({ app: to, name: folder.name, prefix: "", subject: folder.name.startsWith("events/") ? folder.name.slice("events/".length) : folder.name });

/** Whether two Actors' tables match exactly: the same names, rows and SHA-256, in the same order. */
const alike = (one: Table[], other: Table[]) =>
  one.length === other.length && one.every((table, i) => table.name === other[i]!.name && table.rows === other[i]!.rows && table.sha256 === other[i]!.sha256);

/**
 * Moves every Actor of `from.owner`'s app `from.name` to `to.owner`'s, where it now runs at `code`, and clears the old
 * ones. `subject` moves just that one Actor (`groups/ptc-systems`, or `events/network`). `fromId` names the id it ran as
 * where that isn't the owner-keyed one (`deploy/code.ts`), as an app the edge keyed by its name alone used to. Refuses
 * where the new Actor holds rows already: it would overwrite them, and two databases aren't merged here.
 */
export async function moveApp(env: Env, from: Owner, to: Owner & { code: string }, subject?: string, fromId?: string): Promise<Moved[]> {
  const oldId = fromId ?? idOf(from.owner, from.name);
  const newId = idOf(to.owner, to.name);
  if (oldId === newId) throw new Error(`${from.name} already runs as ${newId}; there's nothing to move`);
  const folders = subject ? [{ prefix: "", name: subject, app: oldId }] : await actorFolders(env, oldId);
  const done: Moved[] = [];
  for (const folder of folders) {
    const at = moved(newId, folder);
    const call = { code: to.code, owner: to.owner, name: at.name, prefix: "", subject: at.subject };
    const inspect = (actorId: string) =>
      durable(env.ACTORS, `${actorId}/${folder.name}`, (one) => one.move({ app: newId, ...call, message: { op: "inspect", hash: true } }), { repeat: false }) as Promise<Tables>;
    const was = (await inspect(oldId)).tables;
    const already = was.reduce((all, table) => all + table.rows, 0);
    const clear = () => durable(env.ACTORS, `${oldId}/${folder.name}`, (one) => one.move({ app: newId, ...call, message: { op: "clear" } }), { repeat: false });
    if (already === 0) {
      await clear();
      await forget(env, folder);
      continue;
    }
    const held = (await inspect(newId)).tables;
    if (alike(was, held)) {
      // An earlier run restored it and stopped before clearing: the move is done, so let the old one go.
      await clear();
      await forget(env, folder);
      done.push({ actor: `${newId}/${folder.name}`, tables: held });
      continue;
    }
    const rows = held.reduce((all, table) => all + table.rows, 0);
    if (rows > 0) {
      const tables = held.filter((table) => table.rows > 0).map((table) => `${table.name} ${table.rows}`).join(", ");
      throw new Error(`${newId}/${folder.name} holds ${rows} rows already (${tables}), so ${folder.name}'s data isn't moved over them`);
    }
    // The old Actor snapshots into the new id's folder, with the code it runs as now: the database is what moves, not the app.
    await durable(env.ACTORS, `${oldId}/${folder.name}`, (one) => one.move({ app: newId, ...call, message: { op: "snapshot" } }), { repeat: false });
    const restored = (await durable(env.ACTORS, `${newId}/${folder.name}`, (one) => one.move({ app: newId, ...call, message: { op: "restore" } }), { repeat: false })) as Restored;
    if (restored.restored !== true) throw new Error(`${folder.name}'s data wasn't restored: ${JSON.stringify(restored)}`);
    const now = (await inspect(newId)).tables;
    if (!alike(was, now)) throw new Error(`${folder.name}'s data doesn't match what ${oldId} held; the old Actor is as it was`);
    await clear();
    await forget(env, folder);
    done.push({ actor: `${newId}/${folder.name}`, tables: now });
  }
  return done;
}
