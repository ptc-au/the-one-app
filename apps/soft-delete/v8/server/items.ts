// What's in Recently Deleted, and how each item moves: one row of `items` for each, the record as JSON, in this app's
// one database for the network. Every move is a turn of that database, so two at once never both see the item as it
// was. Deleting an artifact takes its blobs aside, byte for byte, to `<owner>/made/soft-delete/<id>/<n>/`, and leaves
// nothing at its name; the record is written before anything moves and says when everything has (`moved`), so a move
// cut short, as by its server stopping, is finished by the next to touch the item, or by the clock.
//
//     active ─delete─► deleted ─30 days, or Delete Now─► purging ─► purged
//     deleted ─Restore─► active, at its name, or beside it as notes-2 where something new is there since
//     purging ─fails─► deleted, tried again the next day
//     purging ─cut short─► purging, carried on by the clock
//
// Active and purged are no row at all: a row says so only while the work of getting there is under way.
import type { Artifacts, JsonObject, SqlStorage, Subject } from "one";

/** How long a deleted item can be restored, after which it's purged. */
export const RETENTION = 30 * 86_400_000;
/** How long after a purge failed it's tried again. */
const RETRY = 86_400_000;
/** How long work on an item may take before it's taken as cut short. */
export const STALE = 3_600_000;

export const MADE = /^(users\/[^/]+|groups\/[^/]+|network)\/made\/([^/]+)\/([A-Za-z0-9_-]+)$/;
export const APP = /^(users\/[^/]+|groups\/[^/]+|network)\/apps\/([a-z][a-z0-9-]*)$/;
const OWN = /^(users\/[^/]+|groups\/[^/]+|network)\/own\/([a-z][a-z0-9-]*)$/;

export interface Item {
  owner: Subject;
  artifacts: string[];
  /** An app's listing among those deployed, as it was when it went aside. */
  listings?: Record<string, string>;
  /** The app it was kept with, where it was what an app kept for someone when it was taken away from them. */
  app?: { name: string } | null;
  title: string;
  by: string;
  agent: boolean;
  at: number;
  state: "deleted" | "purging" | "active" | "purged";
  moved: boolean;
  since?: number;
  as?: Record<string, string>;
  why?: string;
  retry?: number;
  partly?: boolean;
  erasing?: boolean;
}

export type Event =
  | { delete: Omit<Item, "state" | "moved"> }
  | "moved"
  | { restore: Record<string, string> }
  | "purge"
  | "erasing"
  | { fail: string; how: "partly" | "whole" }
  | { resume: number }
  | "purged";

/** The transition table: where an item goes on `event` from `was` (`null`: it's active), or why it can't. */
export function move(was: Item | null, event: Event): { ok: Item } | { error: string } {
  const now = Date.now();
  if (!was) return typeof event === "object" && "delete" in event ? { ok: { ...event.delete, state: "deleted", moved: false } } : { error: "That isn't in Recently Deleted. `soft-delete list` lists what is." };
  if (was.state === "deleted") {
    if (event === "moved") return { ok: { ...was, moved: true } };
    if (typeof event === "object" && "restore" in event)
      return was.partly ? { error: "Part of it was deleted for good already, so it can't come back as it was. It's purged tomorrow." } : { ok: { ...was, state: "active", as: event.restore, since: now } };
    if (event === "purge") return { ok: { ...was, state: "purging", since: now } };
  }
  if (was.state === "purging") {
    if (event === "erasing") return { ok: { ...was, erasing: true } };
    // Whichever takes it over first wins, as the move is one turn. A record that never said since when is cut short.
    if (typeof event === "object" && "resume" in event) return (was.since ?? 0) < event.resume ? { ok: { ...was, since: now } } : { error: "It's being deleted for good right now." };
    if (typeof event === "object" && "fail" in event) {
      const { erasing: _, ...rest } = was;
      return { ok: { ...rest, state: "deleted", why: event.fail, retry: now + RETRY, partly: !!was.partly || event.how === "partly" } };
    }
    if (event === "purged") return { ok: { ...was, state: "purged" } };
    return { error: "It's being deleted for good right now." };
  }
  if (was.state === "active") return { error: "It was restored already." };
  if (was.state === "purged") return { error: "It was deleted for good already." };
  return { error: `An item that's ${was.state} can't be moved by ${JSON.stringify(event)}.` };
}

/** The name of the app an artifact is of: the one that made it, or the app it is. */
export const appOf = (name: string) => (MADE.exec(name) ?? APP.exec(name) ?? OWN.exec(name))?.[2] ?? null;
/** Whose an artifact is, by its name. */
export const ownerOf = (name: string): Subject => (/^(users\/[^/]+|groups\/[^/]+)\//.exec(name)?.[1] ?? "network") as Subject;
/** Where an app's listing among those deployed is, which says its live build: it goes as the app does. */
const listing = (app: string) => `network/deployed/${app.replace(/\/apps\/[^/]+$/, "")}/${app.split("/").pop()}`;
/** Where an item's artifact `n` waits while it's deleted. */
const aside = (item: Item, id: string, n: number) => `${item.owner}/made/soft-delete/${id}/${n}/`;

/** Whether nothing moves an item's blobs: it's deleted, all of it aside, and no purge failed part way. */
const atRest = (item: Item) => item.state === "deleted" && item.moved && !item.partly;

/** Someone renamed: `old` becomes `to` wherever a record names it, as a whole name or the start of one. */
export function renamedIn(value: unknown, old: string, to: string): unknown {
  if (typeof value === "string") return value === old ? to : value.startsWith(`${old}/`) ? to + value.slice(old.length) : value.replaceAll(`::${old}/`, `::${to}/`);
  if (Array.isArray(value)) return value.map((one) => renamedIn(one, old, to));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, one]) => [renamedIn(key, old, to), renamedIn(one, old, to)]));
  return value;
}

/** What `Items` reaches: its database, every artifact's blobs, and the apps that hook `moved`, asked as the item's owner. */
export interface Reach {
  readonly sql: SqlStorage;
  readonly artifacts: Pick<Artifacts, "list" | "move" | "get" | "put" | "delete">;
  moved(owner: Subject, about: JsonObject): Promise<unknown>;
}

export class Items {
  readonly reach: Reach;
  constructor(reach: Reach) {
    this.reach = reach;
  }

  all(): [string, Item][] {
    return this.reach.sql.exec<{ id: string; record: string }>("select id, record from items").toArray().map((row) => [row.id, JSON.parse(row.record)]);
  }

  get(id: string): Item | null {
    const row = this.reach.sql.exec<{ record: string }>("select record from items where id = ?", id).toArray()[0];
    return row ? JSON.parse(row.record) : null;
  }

  /** Moves an item's record by `event`, as `move` says, in one turn. */
  change(id: string, event: Event): { ok: Item } | { error: string } {
    const moved = move(this.get(id), event);
    if ("ok" in moved) this.reach.sql.exec("insert or replace into items (id, record) values (?, ?)", id, JSON.stringify(moved.ok));
    return moved;
  }

  /** Takes the artifact `name` aside as one item: its id. */
  async delete(name: string, by: string, agent: boolean, title: string): Promise<string> {
    const listings: Record<string, string> = {};
    if (APP.test(name)) {
      const listed = await this.reach.artifacts.get(listing(name));
      if (listed) listings[name] = await listed.text();
    }
    const id = [...crypto.getRandomValues(new Uint8Array(12))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const done = this.change(id, { delete: { owner: ownerOf(name), artifacts: [name], listings, title, by, agent, at: Date.now() } });
    if ("error" in done) throw new Error(done.error);
    await this.aside(id);
    return id;
  }

  /** Takes each artifact of an item aside, says so once it's all there, then tells whoever keeps a list. One restored meanwhile is put back by this. */
  async aside(id: string) {
    const item = this.get(id)!;
    await this.movedAside(item, id);
    const done = this.change(id, "moved");
    if ("ok" in done) return void (await this.notify(done.ok, "deleted", { item: id, agent: done.ok.agent }));
    if (this.get(id)?.state === "active") return void (await this.back(id));
    throw new Error(done.error);
  }

  /** Restores an item: each artifact at its name, or beside something new there since. Gives its record as it was moved. */
  async restore(id: string): Promise<Item> {
    const item = this.get(id)!;
    const as: Record<string, string> = {};
    for (const name of item.artifacts) as[name] = item.moved && (await this.taken(name)) ? await this.free(name) : name;
    // Restored while it's still moving aside, whatever is moving it puts it back once that's done (`aside`).
    const done = this.change(id, { restore: as });
    if ("error" in done) throw new Error(done.error);
    return done.ok.moved ? this.back(id) : done.ok;
  }

  /** Purges an item, or says why it couldn't: what was purged, or `{ error }`. */
  async purge(id: string, event: Event = "purge"): Promise<string[] | { error: string }> {
    try {
      const done = this.change(id, event);
      if ("error" in done) return done;
      if (!done.ok.moved) await this.movedAside(done.ok, id);
      return await this.erase(id, (this.change(id, "erasing") as { ok: Item }).ok);
    } catch (error) {
      const why = (error as Error).message;
      const item = this.get(id);
      return item?.state === "purging" ? this.failed(id, why, item.erasing ? "partly" : "whole") : { error: why };
    }
  }

  /** What the clock does with an item: purges one that's due, and finishes any work cut short. What it purged, and whether it changed. */
  async expire(id: string, item: Item, stale: number): Promise<[string[], boolean]> {
    const since = item.since ?? 0;
    if (item.state === "active" && since < stale) return (await this.back(id), [[], true]);
    if (item.state === "purged") return (await this.gone(id, item), [[], true]);
    if (item.state === "purging" && since < stale) return this.purged(await this.purge(id, { resume: stale }));
    if (item.state === "deleted" && !item.moved && item.at < stale) return (await this.aside(id), [[], true]);
    if (item.state === "deleted" && item.at + RETENTION <= Date.now() && (item.retry ?? 0) <= Date.now()) return this.purged(await this.purge(id));
    return [[], false];
  }

  private purged = (done: string[] | { error: string }): [string[], boolean] => (Array.isArray(done) ? [done, true] : [[], true]);

  /** What of the bucket may be moving at any moment, a blob at a time: everything of an item that isn't at rest, and what's aside. */
  changing(): string[] {
    const prefixes = new Set<string>();
    for (const [id, item] of this.all())
      item.artifacts.forEach((name, n) => {
        prefixes.add(aside(item, id, n));
        if (!atRest(item)) [name, ...Object.values(item.as ?? {})].forEach((one) => prefixes.add(`${one}/`));
      });
    return [...prefixes];
  }

  /** Erases each artifact of an item where it's aside; then it's purged, and its row goes. */
  private async erase(id: string, item: Item): Promise<string[] | { error: string }> {
    for (const [n] of item.artifacts.entries()) {
      for (const blob of await this.reach.artifacts.list(aside(item, id, n))) {
        try {
          await this.reach.artifacts.delete(blob);
        } catch (error) {
          return this.failed(id, `${blob} wasn't removed: ${(error as Error).message}`, "partly");
        }
      }
    }
    for (const name of item.artifacts.filter((one) => APP.test(one))) await this.reach.artifacts.delete(listing(name));
    await this.gone(id, (this.change(id, "purged") as { ok: Item }).ok);
    return item.artifacts;
  }

  private failed(id: string, why: string, how: "partly" | "whole") {
    this.change(id, { fail: why, how });
    return { error: `It couldn't be deleted for good yet. It's tried again tomorrow.\n\n${why}` };
  }

  private async gone(id: string, item: Item) {
    this.reach.sql.exec("delete from items where id = ?", id);
    await this.notify(item, "purged");
  }

  private async movedAside(item: Item, id: string) {
    for (const [n, name] of item.artifacts.entries()) {
      await this.reach.artifacts.move(`${name}/`, aside(item, id, n));
      if (APP.test(name)) await this.reach.artifacts.delete(listing(name));
    }
  }

  /** Puts what's aside back where its record says, and then it's active: its row goes. */
  private async back(id: string): Promise<Item> {
    const item = this.get(id)!;
    for (const [n, name] of item.artifacts.entries()) await this.reach.artifacts.move(aside(item, id, n), `${item.as![name]}/`);
    // An app comes back listed as it was, or, deleted before its record kept its listing, as its files' copy says.
    for (const name of item.artifacts.filter((one) => APP.test(one))) {
      const as = item.as![name];
      const listed = item.listings?.[name] ?? (await (await this.reach.artifacts.get(`${as}/latest`))?.text());
      if (listed) await this.reach.artifacts.put(listing(as), listed, { onlyIf: { etagDoesNotMatch: "*" } });
    }
    this.reach.sql.exec("delete from items where id = ?", id);
    await this.notify(item, "active");
    return item;
  }

  /** Tells the apps that hook `moved` of each artifact's move, as its owner. */
  private async notify(item: Item, to: string, extra: JsonObject = {}) {
    for (const name of item.artifacts) {
      const as = to === "active" && item.as?.[name] !== name ? { as: item.as![name] } : {};
      await this.reach.moved(item.owner, { ...as, ...extra, artifact: name, to });
    }
  }

  /** Whether something is at a name now. */
  async taken(name: string) {
    return (await this.reach.artifacts.list({ prefix: `${name}/`, limit: 1 })).objects.length > 0;
  }

  /** The first name beside it that's free, as Finder names a copy: notes-2, then notes-3. */
  private async free(name: string) {
    const numbered = /^(.*)-(\d+)$/.exec(name);
    const [base, from] = numbered ? [numbered[1], Number(numbered[2]) + 1] : [name, 2];
    for (let n = from; ; n++) if (!(await this.taken(`${base}-${n}`))) return `${base}-${n}`;
  }
}
