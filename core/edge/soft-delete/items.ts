// Soft Delete's records: what an item that's deleted is, and the names an artifact and its app's listing go by.
// Pure, so it needs no network to test.
import { idOf } from "../deploy/code.ts";
import { ownerOf as permissionsOwnerOf } from "../permissions/graph.ts";

/** The network's `soft-delete` database: one record per deleted item. */
export const SCHEMA = ["create table items (id text primary key, record text not null)"];

/** How long a deleted item can be restored before it's purged (30 days, ms). */
export const RETENTION = 30 * 86_400_000;
/** How long after a failed purge it's tried again (1 day, ms). */
export const RETRY = 86_400_000;

export const MADE = /^(users\/[^/]+|groups\/[^/]+|network)\/made\/([^/]+)\/([A-Za-z0-9_-]+)$/;
export const APP = /^(users\/[^/]+|groups\/[^/]+|network)\/apps\/([a-z][a-z0-9-]*)$/;
const OWN = /^(users\/[^/]+|groups\/[^/]+|network)\/own\/([a-z][a-z0-9_-]*)$/;

/** A deleted item. Its blobs stay where they are: Permissions refuses the artifact while it's deleted. */
export type Item = {
  owner: string;
  artifacts: string[];
  /** An app's listing among those deployed, taken off while it's deleted and put back on restore. */
  listings?: Record<string, string>;
  app?: { name: string };
  title: string;
  by: string;
  agent: boolean;
  at: number;
  /** When it's purged: 30 days after `at`, or a day after a purge failed. */
  due: number;
  /** A purge has started, so it can't be restored any more. */
  erasing?: boolean;
  /** Why the last purge failed. */
  why?: string;
};

/** The id (`idOf`) of the app an artifact belongs to: the one that made it, or the app itself. */
export const appOf = (name: string) => {
  const app = APP.exec(name);
  return app ? idOf(app[1]!, app[2]!) : (MADE.exec(name) ?? OWN.exec(name))?.[2];
};

export const ownerOf = (name: string) => permissionsOwnerOf(name) ?? "network";

/** Where an app's listing among those deployed is: `network/deployed/<owner>/<name>`. */
export const listingKey = (app: string) => `network/deployed/${ownerOf(app)}/${app.split("/").at(-1)}`;

/**
 * Where the network remembers a core app its owner deleted: `network/removed/<name>`. The edge's releases deploy the core's apps the
 * network doesn't list (`deploy.ts`), and skip these, as a built-in app deleted on a phone stays deleted. Deploying the app again
 * or restoring it takes it off.
 */
export const removedKey = (app: string) => `network/removed/${app.split("/").at(-1)}`;

/** Rewrites `old` to `to` wherever a JSON record names it (as a whole string, path prefix, or `::old/`). */
export function renamedIn(value: unknown, old: string, to: string): unknown {
  const rewrite = (s: string) => (s === old ? to : s.startsWith(`${old}/`) ? `${to}${s.slice(old.length)}` : s.replaceAll(`::${old}/`, `::${to}/`));
  if (typeof value === "string") return rewrite(value);
  if (Array.isArray(value)) return value.map((v) => renamedIn(v, old, to));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [rewrite(k), renamedIn(v, old, to)]));
  return value;
}
