// Soft Delete's rules: what an item that's deleted goes through, and the names it's kept and brought back under. Pure,
// so the model checker runs this very code (`checks/soft-delete.ts`). The words and the records are those of
// `core/runtime/src/serve/soft_delete.rs`, which this replaces on Workers:
//
//   active  ─delete─►  deleted ─30d / purge─► purging ─► purged
//   deleted ─restore─► active (at its name, or beside it as `<name>-2` if taken)
//   purging ─fail─►    deleted (retried the next day)
//   purging ─stale─►   purging (resumed by daily expire)
import { Refused, ownerOf as permissionsOwnerOf } from "../permissions/graph.ts";

/** The 1 migration of the network's `soft-delete` database. */
export const SCHEMA = ["create table items (id text primary key, record text not null)"];

/** How long a deleted item can be restored before it's purged (30 days, ms). */
export const RETENTION = 30 * 86_400_000;
/** How long after a failed purge it's tried again (1 day, ms). */
export const RETRY = 86_400_000;
/** How long an in-progress move may take before it's treated as cut short (1 hour, ms). */
export const STALE = 3_600_000;

export const MADE = /^(users\/[^/]+|groups\/[^/]+|network)\/made\/([^/]+)\/([A-Za-z0-9_-]+)$/;
export const APP = /^(users\/[^/]+|groups\/[^/]+|network)\/apps\/([a-z][a-z0-9-]*)$/;
const OWN = /^(users\/[^/]+|groups\/[^/]+|network)\/own\/([a-z][a-z0-9-]*)$/;
const NUMBERED = /^(.*)-(\d+)$/;

export type Item = {
  owner: string;
  artifacts: string[];
  listings?: Record<string, string>;
  app?: { name: string };
  title: string;
  by: string;
  agent: boolean;
  at: number;
  state: string;
  moved: boolean;
  since?: number;
  as?: Record<string, string>;
  why?: string;
  retry?: number;
  partly?: boolean;
  erasing?: boolean;
};

export type Event =
  | { kind: "delete"; item: Item }
  | { kind: "moved" }
  | { kind: "restore"; as: Record<string, string> }
  | { kind: "purge" }
  | { kind: "erasing" }
  | { kind: "fail"; why: string; how: "partly" | "whole" }
  | { kind: "resume"; stale: number }
  | { kind: "purged" };

/** Whether a deleted item is due to be purged at `now`: past the 30-day window, or a failed purge whose retry has come. */
export const purgeDue = (item: Item, now: number) => item.state === "deleted" && (item.at + RETENTION <= now || item.retry !== undefined) && (item.retry ?? 0) <= now;

/** Where an item goes on `event` from `was` (`null` = active) at `now`, or why it can't (`Refused`). */
export function moveItem(was: Item | null, event: Event, now: number): Item {
  if (!was) {
    if (event.kind === "delete") return { ...event.item, state: "deleted", moved: false };
    throw new Refused("That isn't in Recently Deleted. `soft-delete list` lists what is.");
  }
  switch (was.state) {
    case "deleted":
      switch (event.kind) {
        case "moved": return { ...was, moved: true };
        case "restore":
          if (was.partly) throw new Refused("Part of it was deleted for good already, so it can't come back as it was. It's purged tomorrow.");
          return { ...was, state: "active", as: event.as, since: now };
        case "purge": return { ...was, state: "purging", since: now };
        default: throw new Refused(`An item that's deleted can't be moved by ${event.kind}.`);
      }
    case "purging":
      switch (event.kind) {
        case "erasing": return { ...was, erasing: true };
        case "resume":
          if ((was.since ?? 0) < event.stale) return { ...was, since: now };
          throw new Refused("It's being deleted for good right now.");
        case "fail": {
          const { erasing: _, ...rest } = was;
          return { ...rest, state: "deleted", why: event.why, retry: now + RETRY, partly: (was.partly ?? false) || event.how === "partly" };
        }
        case "purged": return { ...was, state: "purged" };
        default: throw new Refused("It's being deleted for good right now.");
      }
    case "active": throw new Refused("It was restored already.");
    case "purged": throw new Refused("It was deleted for good already.");
    default: throw new Refused(`An item that's ${was.state} can't be moved by ${event.kind}.`);
  }
}

/** The name of the app an artifact belongs to: the one that made it, or the app itself. */
export const appOf = (name: string) => (MADE.exec(name) ?? APP.exec(name) ?? OWN.exec(name))?.[2];

export const ownerOf = (name: string) => permissionsOwnerOf(name) ?? "network";

/** Where an app's listing among those deployed is: `network/deployed/<owner>/<name>`. */
export const listingKey = (app: string) => `network/deployed/${ownerOf(app)}/${app.split("/").at(-1)}`;

/** Where an item's artifact `n` waits while it's deleted. */
export const asidePrefix = (item: Item, id: string, n: number) => `${item.owner}/made/soft-delete/${id}/${n}/`;

const atRest = (item: Item) => item.state === "deleted" && item.moved && !item.partly;

/** What of the bucket may be moving at any moment (for `backups.changing`): every item's aside prefix, and for items not at rest, their original and restored prefixes. */
export function changingPrefixes(items: [string, Item][]): string[] {
  const prefixes = new Set<string>();
  for (const [id, item] of items) {
    item.artifacts.forEach((name, n) => {
      prefixes.add(asidePrefix(item, id, n));
      if (!atRest(item)) {
        prefixes.add(`${name}/`);
        for (const target of Object.values(item.as ?? {})) prefixes.add(`${target}/`);
      }
    });
  }
  return [...prefixes].sort();
}

/** Rewrites `old` to `to` wherever a JSON record names it (as a whole string, path prefix, or `::old/`). */
export function renamedIn(value: unknown, old: string, to: string): unknown {
  const rewrite = (s: string) => (s === old ? to : s.startsWith(`${old}/`) ? `${to}${s.slice(old.length)}` : s.replaceAll(`::${old}/`, `::${to}/`));
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((v) => renamedIn(v, old, to));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [rewrite(k), renamedIn(v, old, to)]));
  return value;
}

/** `name` made free by a number: `name-2`, or the next of `name-<n>`. */
export function freeName(name: string, taken: (candidate: string) => Promise<boolean>): Promise<string> {
  const caps = NUMBERED.exec(name);
  const [base, from] = caps ? [caps[1], Number(caps[2]) + 1] : [name, 2];
  return (async () => {
    for (let n = from; ; n++) if (!(await taken(`${base}-${n}`))) return `${base}-${n}`;
  })();
}
