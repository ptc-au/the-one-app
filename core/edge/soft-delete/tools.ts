// What Soft Delete does: the 6 `soft-delete_*` tools and `renamed`, over `Host`: its database in transactions, the
// bucket, Permissions (which hides a deleted artifact: `setDeleted`) and the platform (who owns what, the apps
// deployed, the hook an app hears). A deleted artifact's blobs stay where they are. Each step that touches more than
// one of those is its own transaction, and one cut short is finished by asking again.
import type { Principal, Row, Sql } from "../permissions/graph.ts";
import { Refused, article, asking } from "../permissions/graph.ts";
import { APP, MADE, RETENTION, RETRY, appOf, listingKey, ownerOf, removedKey, renamedIn, type Item } from "./items.ts";

export type Host = {
  transaction<T>(work: (sql: Sql) => T): T;
  bucket: {
    list(prefix: string): Promise<string[]>;
    remove(keys: string[]): Promise<void>;
    read(key: string): Promise<string | null>;
    writeIfAbsent(key: string, text: string): Promise<void>;
    // Only for `migrateOld`.
    moved(from: string, to: string): Promise<void>;
  };
  /** Whether `who` is `relation` of `artifact`, as the tuples say (`Permissions.may`). */
  may(who: string, relation: string, artifact: string): Promise<boolean>;
  /** Has Permissions refuse `artifacts` from `at` on, or `null` to stop refusing them. */
  setDeleted(artifacts: string[], at: number | null): Promise<void>;
  owns(subject: string, who: Principal): Promise<boolean>;
  hooksCollect(hook: string, about: Record<string, unknown>, subject: string, who: Principal): Promise<unknown>;
  ownsNamespace(name: string): boolean;
  appsDeployed(): Promise<any[]>;
};

const refused = (why: string) => new Refused(why);
const housekeeping = (subject = "network"): Principal => ({ actor: null, subject, caller: { kind: "housekeeping" } });

const get = (sql: Sql, id: string): Item | null => {
  const row = sql.exec("select record from items where id = ?", id)[0];
  return row ? (JSON.parse(row.record as string) as Item) : null;
};

const all = (sql: Sql): [string, Item][] => sql.exec("select id, record from items").map((r) => [r.id as string, JSON.parse(r.record as string) as Item]);

const put = (sql: Sql, id: string, item: Item) => void sql.exec("insert or replace into items (id, record) values (?, ?)", id, JSON.stringify(item));

/** Rewrites `old` to `to` across every record (`renames.rs::rename`). */
export const renamed = (host: Host, old: string, to: string) =>
  host.transaction((sql) => {
    for (const row of sql.exec("select id, record from items")) {
      sql.exec("update items set record = ? where id = ?", JSON.stringify(renamedIn(JSON.parse(row.record as string), old, to)), row.id);
    }
  });

/** When the next item is due to be purged, or `null` where none is. */
export const nextDue = (sql: Sql): number | null => (sql.exec("select min(json_extract(record, '$.due')) as due from items")[0]?.due as number | null | undefined) ?? null;

async function owner(host: Host, who: Principal, name: string): Promise<void> {
  const asker = asking(who);
  if (!(await host.may(asker, "owner", name))) throw new Error(`${asker} isn't ${article("owner")} of ${name}. Whoever owns it shares it, with permissions_share.`);
}

async function owns(host: Host, who: Principal, item: Item): Promise<boolean> {
  if (item.app) {
    if (who.subject === item.owner) return host.owns(item.owner, who);
    return owner(host, who, item.owner).then(() => true, () => false);
  }
  const first = item.artifacts[0];
  return first ? owner(host, who, first).then(() => true, () => false) : false;
}

async function owned(host: Host, who: Principal, id: string): Promise<Item> {
  const item = host.transaction((sql) => get(sql, id));
  if (item && (await owns(host, who, item))) return item;
  throw refused("That isn't in Recently Deleted.\n\n`soft-delete list` lists what is.");
}

async function shown(host: Host, who: Principal): Promise<[string, Item][]> {
  const out: [string, Item][] = [];
  for (const [id, item] of host.transaction(all)) {
    if (who.subject?.startsWith("groups/") && item.owner !== who.subject) continue;
    if (await owns(host, who, item)) out.push([id, item]);
  }
  return out;
}

/** Tells the apps `item` moved to `to` (`soft-delete.moved`), for each artifact. */
async function notify(host: Host, item: Item, to: string, extra: Record<string, unknown> = {}): Promise<void> {
  for (const name of item.artifacts) {
    await host.hooksCollect("soft-delete.moved", { ...extra, artifact: name, to }, item.owner, housekeeping(item.owner));
  }
}

/** Hides what `item` names: Permissions refuses it, and an app's listing comes off, so it stops running. */
async function hide(host: Host, item: Item): Promise<void> {
  await host.setDeleted(item.artifacts, item.at);
  const apps = item.artifacts.filter((name) => APP.test(name));
  await host.bucket.remove(apps.map(listingKey));
  for (const name of apps.filter((app) => ownerOf(app) === "network")) await host.bucket.writeIfAbsent(removedKey(name), "{}");
}

/** Purges `id` for good: its blobs, then its flag and record. One that fails is tried again tomorrow. */
async function purgeOne(host: Host, id: string): Promise<string[]> {
  const item = host.transaction((sql) => get(sql, id));
  if (!item) throw refused("That isn't in Recently Deleted.\n\n`soft-delete list` lists what is.");
  host.transaction((sql) => put(sql, id, { ...item, erasing: true }));
  try {
    for (const name of item.artifacts) await host.bucket.remove(await host.bucket.list(`${name}/`));
    await host.bucket.remove(item.artifacts.filter((name) => APP.test(name)).map(listingKey));
    await host.setDeleted(item.artifacts, null);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    host.transaction((sql) => put(sql, id, { ...item, erasing: true, why, due: Date.now() + RETRY }));
    throw new Error(`It couldn't be deleted for good yet. It's tried again tomorrow.\n\n${why}`);
  }
  host.transaction((sql) => void sql.exec("delete from items where id = ?", id));
  await notify(host, item, "purged");
  return item.artifacts;
}

/** Purges what's past 30 days (`soft-delete_expire`, and the object's alarm). */
export async function expireAll(host: Host): Promise<string[]> {
  const now = Date.now();
  const purged: string[] = [];
  for (const [id, item] of host.transaction(all)) {
    if (!(item.due <= now)) continue;
    try {
      purged.push(...(await purgeOne(host, id)));
    } catch (error) {
      console.log(`soft-delete couldn't expire ${id}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return purged;
}

/**
 * Temporary, once per network: items deleted the old way, with their blobs moved to `<owner>/made/soft-delete/<id>/<n>/`,
 * have them moved back and are rewritten as the new records, and Permissions told. Does `limit` items per call.
 */
export async function migrateOld(host: Host, limit: number): Promise<number> {
  type Old = Item & { state?: string; moved?: boolean };
  let left = 0;
  let done = 0;
  for (const [id, record] of host.transaction(all)) {
    const old = record as Old;
    if (old.state === undefined) continue;
    if (old.state !== "deleted" || done >= limit) {
      left++;
      if (old.state !== "deleted") console.log(`soft-delete: ${id} is ${old.state}, left as it is`);
      continue;
    }
    if (old.moved) {
      for (const [n, name] of old.artifacts.entries()) await host.bucket.moved(`${old.owner}/made/soft-delete/${id}/${n}/`, `${name}/`);
    }
    const { state: _s, moved: _m, since: _i, as: _a, retry: _r, partly: _p, erasing: _e, why: _w, ...rest } = old as Old & Record<string, unknown>;
    const item: Item = { ...(rest as Item), due: old.at + RETENTION };
    // A listing that's there (put back from a backup) is kept in the record, for restore.
    for (const name of item.artifacts.filter((a) => APP.test(a) && item.listings?.[a] === undefined)) {
      const listed = await host.bucket.read(listingKey(name));
      if (listed !== null) item.listings = { ...item.listings, [name]: listed };
    }
    host.transaction((sql) => put(sql, id, item));
    await hide(host, item);
    done++;
  }
  console.log(`soft-delete: moved ${done} items to the new form, ${left} left`);
  return left;
}

const deployedBy = (apps: any[], id: string | undefined) => (id ? apps.find((one) => one.id === id) : undefined);

function opens(apps: any[], one: Item): boolean {
  const name = one.app?.name ?? (one.artifacts[0] && MADE.test(one.artifacts[0]) ? appOf(one.artifacts[0]) : undefined);
  if (!name) return true;
  return (deployedBy(apps, name)?.runsFor as string[] | undefined)?.some((r) => r === one.owner || r === "network") ?? false;
}

/** A `soft-delete_*` tool (`name` without the prefix): its answer, or a refusal as `Refused`. */
export async function tool(host: Host, name: string, args: Record<string, unknown>, who: Principal): Promise<unknown> {
  const arg = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  switch (name) {
    case "delete": {
      const artifact = arg("artifact");
      const app = appOf(artifact);
      if (!(APP.test(artifact) || (MADE.test(artifact) && app !== "soft-delete"))) {
        throw refused(`${artifact} isn't something an app made, or an app someone deployed, as its name says.\n\nusers/alice/made/git-repos/notes, users/alice/apps/notes`);
      }
      if (APP.test(artifact) && app && host.ownsNamespace(app)) throw refused(`${artifact} is part of One Core and can't be deleted.`);
      await owner(host, who, artifact).catch((why) => { throw refused(why.message); });
      // Asking again for one a call cut short is how it's finished.
      const began = host.transaction(all).find(([, one]) => one.artifacts.includes(artifact));
      if (!began && (await host.bucket.list(`${artifact}/`)).length === 0) throw refused(`There's nothing at ${artifact}.\n\n\`soft-delete list\` lists what's deleted.`);
      const caller = who.caller ?? {};
      const agent = caller.kind === "person" && caller.agent === true && caller.app == null;
      let id = began?.[0];
      let item = began?.[1];
      if (!id || !item) {
        const listings: Record<string, string> = {};
        if (APP.test(artifact)) {
          const listed = await host.bucket.read(listingKey(artifact));
          if (listed !== null) listings[artifact] = listed;
        }
        const deployed = await host.appsDeployed();
        const at = Date.now();
        id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
        item = {
          owner: ownerOf(artifact), artifacts: [artifact], listings,
          title: (deployedBy(deployed, app)?.title as string | undefined) ?? app ?? artifact,
          by: caller.kind === "person" ? (caller.user ?? "network") : (who.subject ?? "network"), agent, at, due: at + RETENTION,
        };
        host.transaction((sql) => put(sql, id!, item!));
      }
      await hide(host, item);
      await notify(host, item, "deleted", { item: id, agent: item.agent });
      return { item: id, artifact };
    }
    case "list": {
      const deployed = await host.appsDeployed();
      const rows = (await shown(host, who)).map(([id, one]) => {
        const first = one.artifacts[0] ?? "";
        const of = appOf(first);
        const names = !one.app && one.artifacts.length === 1 && (deployedBy(deployed, of)?.tools as unknown[] | undefined)?.includes("names") ? of : null;
        const iconApp = one.app?.name ?? of;
        return {
          item: id, state: one.erasing ? "purging" : "deleted", artifacts: one.artifacts, app: one.app?.name ?? null, title: one.title,
          icon: (deployedBy(deployed, iconApp)?.icon as string | undefined) ?? null, opens: opens(deployed, one), owner: one.owner, names,
          by: one.by, at: one.at, purges: one.due, why: one.why ?? null,
        };
      });
      return { deleted: rows.sort((a, b) => b.at - a.at) };
    }
    case "restore": {
      const id = arg("item");
      const item = await owned(host, who, id);
      if (item.erasing) throw refused("It's being deleted for good right now, and can't come back.");
      await host.setDeleted(item.artifacts, null);
      for (const name of item.artifacts.filter((a) => APP.test(a))) {
        const listed = item.listings?.[name];
        if (listed !== undefined) await host.bucket.writeIfAbsent(listingKey(name), listed);
        await host.bucket.remove([removedKey(name)]);
      }
      host.transaction((sql) => void sql.exec("delete from items where id = ?", id));
      await notify(host, item, "active");
      const deployed = await host.appsDeployed();
      return { restored: item.artifacts.map((artifact) => ({ artifact })), opens: opens(deployed, item), title: item.title };
    }
    case "purge": {
      const id = arg("item");
      await owned(host, who, id);
      return { purged: await purgeOne(host, id) };
    }
    case "purge_all": {
      const purged: string[] = [];
      let anyFailed = false;
      for (const [id] of await shown(host, who)) {
        try {
          purged.push(...(await purgeOne(host, id)));
        } catch {
          anyFailed = true;
        }
      }
      if (anyFailed) throw new Error("Some couldn't be deleted for good yet. They're tried again tomorrow.");
      return { purged };
    }
    case "expire": {
      // Temporary, with `migrateOld`.
      if (Array.isArray(args.recover)) host.transaction((sql) => (args.recover as { id: string; record: Item }[]).forEach(({ id, record }) => put(sql, id, record)));
      const left = await migrateOld(host, 3);
      return { purged: await expireAll(host), migrating: left };
    }
    default:
      throw refused(`There's no tool soft-delete_${name}.`);
  }
}
