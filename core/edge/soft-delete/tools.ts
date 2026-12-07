// What Soft Delete does: the 6 `soft-delete_*` tools, `changing` (what Backups must skip) and `renamed`, as
// `serve/soft_delete.rs` has them on a server, over `Host`: its database in transactions, the bucket where an
// artifact's blobs wait aside, and the platform (who owns what, the apps deployed, the hook an app hears). Each step
// that touches more than one of those is its own transaction, so a purge or a move cut short is finished by the daily
// `expire`.
import type { Principal, Row, Sql } from "../permissions/graph.ts";
import { Refused, asking } from "../permissions/graph.ts";
import {
  APP, MADE, RETENTION, STALE, appOf, asidePrefix, changingPrefixes, freeName, listingKey, moveItem, ownerOf, purgeDue, renamedIn, type Event, type Item,
} from "./items.ts";

export type Host = {
  transaction<T>(work: (sql: Sql) => T): T;
  bucket: {
    list(prefix: string): Promise<string[]>;
    moved(from: string, to: string): Promise<void>;
    remove(key: string): Promise<void>;
    read(key: string): Promise<string | null>;
    writeIfAbsent(key: string, text: string): Promise<void>;
  };
  /** Why `who` isn't `relation` of `artifact`, or `null` where they are (`Permissions.reach`). */
  reach(who: string, relation: string, artifact: string): Promise<string | null>;
  /** What a server answers of the platform (`one/platform`, as `app` soft-delete), for `who`. */
  platform(what: string, args: unknown, who: Principal): Promise<any>;
};

const refused = (why: string) => new Refused(why);
const housekeeping = (subject = "network"): Principal => ({ actor: null, subject, caller: { kind: "housekeeping" } });

const parse = (row: Row) => JSON.parse(row.record as string) as Item;

const get = (sql: Sql, id: string): Item | null => {
  const row = sql.exec("select record from items where id = ?", id)[0];
  return row ? parse(row) : null;
};

const all = (sql: Sql): [string, Item][] => sql.exec("select id, record from items").map((r) => [r.id as string, parse(r)]);

function change(sql: Sql, id: string, event: Event, now: number): Item {
  const next = moveItem(get(sql, id), event, now);
  sql.exec("insert or replace into items (id, record) values (?, ?)", id, JSON.stringify(next));
  return next;
}

const taken = async (host: Host, name: string) => (await host.bucket.list(`${name}/`)).length > 0;

/** What Backups skips because Soft Delete is moving or erasing it (`backups.changing`). */
export const changing = (host: Host) => changingPrefixes(host.transaction(all));

/** Rewrites `old` to `to` across every record (`renames.rs::rename`). */
export const renamed = (host: Host, old: string, to: string) =>
  host.transaction((sql) => {
    for (const row of sql.exec("select id, record from items")) {
      sql.exec("update items set record = ? where id = ?", JSON.stringify(renamedIn(JSON.parse(row.record as string), old, to)), row.id);
    }
  });

async function owner(host: Host, who: Principal, name: string): Promise<void> {
  const why = await host.reach(asking(who), "owner", name);
  if (why !== null) throw new Error(why);
}

async function owns(host: Host, who: Principal, item: Item): Promise<boolean> {
  if (item.app) {
    if (who.subject === item.owner) return (await host.platform("owns", { subject: item.owner }, who)) === true;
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
    const about: Record<string, unknown> = { ...extra, artifact: name, to };
    const as = item.as?.[name];
    if (to === "active" && as && as !== name) about.as = as;
    await host.platform("hooks.collect", { hook: "soft-delete.moved", about, subject: item.owner }, housekeeping(item.owner));
  }
}

async function movedAside(host: Host, item: Item, id: string): Promise<void> {
  for (const [n, name] of item.artifacts.entries()) {
    await host.bucket.moved(`${name}/`, asidePrefix(item, id, n));
    if (APP.test(name)) await host.bucket.remove(listingKey(name));
  }
}

async function back(host: Host, id: string): Promise<Item> {
  const item = host.transaction((sql) => get(sql, id));
  if (!item) throw new Error("item disappeared");
  const as = item.as ?? (() => { throw new Error("missing restore target"); })();
  for (const [n, name] of item.artifacts.entries()) await host.bucket.moved(asidePrefix(item, id, n), `${as[name] ?? name}/`);
  for (const name of item.artifacts.filter((a) => APP.test(a))) {
    const target = as[name] ?? name;
    const listed = item.listings?.[name] ?? (await host.bucket.read(`${target}/latest`).catch(() => null));
    if (listed !== null && listed !== undefined) await host.bucket.writeIfAbsent(listingKey(target), listed);
  }
  host.transaction((sql) => void sql.exec("delete from items where id = ?", id));
  await notify(host, item, "active");
  return item;
}

async function aside(host: Host, id: string): Promise<void> {
  const item = host.transaction((sql) => get(sql, id));
  if (!item) throw new Error("item disappeared");
  await movedAside(host, item, id);
  try {
    const done = host.transaction((sql) => change(sql, id, { kind: "moved" }, Date.now()));
    await notify(host, done, "deleted", { item: id, agent: done.agent });
  } catch (why) {
    if (host.transaction((sql) => get(sql, id))?.state === "active") return void (await back(host, id));
    throw why;
  }
}

async function gone(host: Host, id: string, item: Item): Promise<void> {
  host.transaction((sql) => void sql.exec("delete from items where id = ?", id));
  await notify(host, item, "purged");
}

function failed(host: Host, id: string, why: string, how: "partly" | "whole"): Error {
  try {
    host.transaction((sql) => change(sql, id, { kind: "fail", why, how }, Date.now()));
  } catch {
    // The record is as it was.
  }
  return new Error(`It couldn't be deleted for good yet. It's tried again tomorrow.\n\n${why}`);
}

async function purgeOne(host: Host, id: string, event: Event): Promise<string[]> {
  const item = host.transaction((sql) => change(sql, id, event, Date.now()));
  if (!item.moved) {
    try {
      await movedAside(host, item, id);
    } catch (why) {
      throw failed(host, id, String(why instanceof Error ? why.message : why), "whole");
    }
  }
  let erasing: Item;
  try {
    erasing = host.transaction((sql) => change(sql, id, { kind: "erasing" }, Date.now()));
  } catch (why) {
    throw failed(host, id, String(why instanceof Error ? why.message : why), "whole");
  }
  try {
    for (const n of erasing.artifacts.keys()) {
      for (const blob of await host.bucket.list(asidePrefix(erasing, id, n))) {
        await host.bucket.remove(blob).catch((error) => { throw new Error(`${blob} wasn't removed: ${error.message}`); });
      }
    }
    for (const name of erasing.artifacts.filter((a) => APP.test(a))) await host.bucket.remove(listingKey(name));
  } catch (why) {
    throw failed(host, id, String(why instanceof Error ? why.message : why), "partly");
  }
  let purged: Item;
  try {
    purged = host.transaction((sql) => change(sql, id, { kind: "purged" }, Date.now()));
  } catch (why) {
    throw failed(host, id, String(why instanceof Error ? why.message : why), "partly");
  }
  await gone(host, id, purged);
  return purged.artifacts;
}

/** Expires items past 30 days and finishes cut-short moves (`soft-delete_expire` and the daily schedule). */
export async function expireAll(host: Host): Promise<string[]> {
  const now = Date.now();
  const stale = now - STALE;
  const purged: string[] = [];
  for (const [id, item] of host.transaction(all)) {
    const since = item.since ?? 0;
    try {
      if (item.state === "active" && since < stale) await back(host, id);
      else if (item.state === "purged") await gone(host, id, item);
      else if (item.state === "purging" && since < stale) purged.push(...(await purgeOne(host, id, { kind: "resume", stale })));
      else if (item.state === "deleted" && !item.moved && item.at < stale) await aside(host, id);
      else if (purgeDue(item, now)) purged.push(...(await purgeOne(host, id, { kind: "purge" })));
    } catch (why) {
      console.log(`soft-delete couldn't expire ${id}: ${why instanceof Error ? why.message : why}`);
    }
  }
  return purged;
}

const deployedBy = (apps: any[], name: string | undefined) => (name ? apps.find((one) => String(one.app).split("/").at(-1) === name) : undefined);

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
      if (APP.test(artifact) && app && (await host.platform("core.ownsNamespace", { name: app }, who)) === true) throw refused(`${artifact} is part of One Core and can't be deleted.`);
      await owner(host, who, artifact).catch((why) => { throw refused(why.message); });
      if (!(await taken(host, artifact))) throw refused(`There's nothing at ${artifact}.\n\n\`soft-delete list\` lists what's deleted.`);
      const isApp = APP.test(artifact);
      const listings: Record<string, string> = {};
      if (isApp) {
        const listed = await host.bucket.read(listingKey(artifact));
        if (listed !== null) listings[artifact] = listed;
      }
      const caller = who.caller ?? {};
      const agent = caller.kind === "person" && caller.agent === true && caller.app == null;
      const by = caller.kind === "person" ? (caller.user ?? "network") : (who.subject ?? "network");
      const deployed = (await host.platform("apps.deployed", {}, who)) as any[];
      const title = (deployedBy(deployed, app)?.title as string | undefined) ?? app ?? artifact;
      const id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const item: Item = { owner: ownerOf(artifact), artifacts: [artifact], listings, title, by, agent, at: Date.now(), state: "deleted", moved: false };
      host.transaction((sql) => change(sql, id, { kind: "delete", item }, Date.now()));
      await aside(host, id);
      return { item: id, artifact };
    }
    case "list": {
      const deployed = (await host.platform("apps.deployed", {}, who)) as any[];
      const rows: [number, unknown][] = (await shown(host, who))
        .filter(([, one]) => one.state === "deleted" || one.state === "purging")
        .map(([id, one]) => {
          const first = one.artifacts[0] ?? "";
          const of = appOf(first);
          const names = !one.app && one.artifacts.length === 1 && (deployedBy(deployed, of)?.tools as unknown[] | undefined)?.includes("names") ? of : null;
          const iconApp = one.app?.name ?? of;
          return [one.at, {
            item: id, state: one.state, artifacts: one.artifacts, app: one.app?.name ?? null, title: one.title,
            icon: (deployedBy(deployed, iconApp)?.icon as string | undefined) ?? null, opens: opens(deployed, one), owner: one.owner, names,
            by: one.by, at: one.at, purges: one.at + RETENTION, why: one.why ?? null,
          }];
        });
      rows.sort((a, b) => b[0] - a[0]);
      return { deleted: rows.map(([, v]) => v) };
    }
    case "restore": {
      const id = arg("item");
      const item = await owned(host, who, id);
      const isApp = item.artifacts.some((a) => APP.test(a));
      void isApp;
      const as: Record<string, string> = {};
      for (const name of item.artifacts) as[name] = item.moved && (await taken(host, name)) ? await freeName(name, (n) => taken(host, n)) : name;
      const done = host.transaction((sql) => change(sql, id, { kind: "restore", as }, Date.now()));
      const restored = done.moved ? await back(host, id) : done;
      const deployed = (await host.platform("apps.deployed", {}, who)) as any[];
      return {
        restored: restored.artifacts.map((artifact) => ({ artifact, as: restored.as?.[artifact] ?? artifact })),
        opens: opens(deployed, restored),
        title: restored.title,
      };
    }
    case "purge": {
      const id = arg("item");
      await owned(host, who, id);
      return { purged: await purgeOne(host, id, { kind: "purge" }) };
    }
    case "purge_all": {
      const purged: string[] = [];
      let anyFailed = false;
      for (const [id, one] of await shown(host, who)) {
        if (one.state !== "deleted") continue;
        try {
          purged.push(...(await purgeOne(host, id, { kind: "purge" })));
        } catch {
          anyFailed = true;
        }
      }
      if (anyFailed) throw new Error("Some couldn't be deleted for good yet. They're tried again tomorrow.");
      return { purged };
    }
    case "expire":
      return { purged: await expireAll(host) };
    default:
      throw refused(`There's no tool soft-delete_${name}.`);
  }
}
