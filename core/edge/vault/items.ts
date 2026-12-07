// Vault's items (all-Workers step 5): what's kept for an owner, `users/<name>`, `groups/<name>` or the network, in its
// `Vault` Durable Object's SQLite. Each item has fields, the sites its secrets go to (`hosts`), who may use it (`access`),
// a kind, a status its app sets, and maybe a sign-in (`oauth`). What names or describes an item is kept in plain text,
// which Cloudflare can read (Andre, 7 Dec); a secret field's value is kept only as the edge sealed it (`secrets.ts`),
// with its length and the first 8 hex of its SHA-256, and is never read back here.

/** A refusal for what the caller asked, as a server says one (`RefusedError`), which it hands on as its own. */
export class Failure extends Error {}

export const refused = (why: string) => new Failure(JSON.stringify({ name: "RefusedError", message: why }));
export const statusError = (code: string, reason: string, why: string) => new Failure(JSON.stringify({ name: "StatusError", code, reason, message: why }));

/** The migrations of a Vault's database: the server's, exactly, so its rows move in as they are. */
export const SCHEMA = [
  `create table if not exists items (
      id text primary key, name text not null, kind text not null, type text, app text, hosts text not null, access text not null,
      oauth text, status text, added text, asked_away text, changed integer not null, deleted integer
    ) without rowid`,
  "create unique index if not exists items_name on items (name collate nocase) where deleted is null",
  `create table if not exists fields (
      item text not null, name text not null, secret integer not null, value text, sealed text, length integer, sha256 text,
      position integer not null, primary key (item, name)
    ) without rowid`,
  "create table if not exists contents (item text not null, name text not null, key text not null, size integer not null, at integer not null, primary key (item, name)) without rowid",
  `create table if not exists requests (
      id text primary key, title text not null, fields text not null, hosts text not null, app text, type text, by text, why text,
      state text not null, at integer not null, item text
    ) without rowid`,
  `create table if not exists sign_ins (
      state text primary key, verifier text not null, service text not null, app text not null, item text not null, at integer not null,
      began text not null, apps text not null, ended text, ending text, browser text, finishing integer, kept text
    ) without rowid`,
  `create table if not exists handles (
      id text primary key, item text, field text, site text, value text, by text, at integer not null, expires integer not null,
      used integer, used_by text
    ) without rowid`,
  "alter table items add column tier text",
  // Chrome Profiles became part of Chrome: the items it kept, with their type and who may use them, are Chrome's.
  `update items set app = 'chrome', type = replace(type, '"chrome-profiles"', '"chrome"'), access = replace(access, '"chrome-profiles"', '"chrome"') where app = 'chrome-profiles'`,
];

/** Storage tier for a Vault item: `cloud` (edge-sealed, usable by Workers/schedules while devices sleep) or `device` (end-to-end sealed to the person's devices + optional recovery key). */
export type Tier = "cloud" | "device";

/** Who may use an item beside its apps: agents, and agents handing it to a command. */
export const OWN = ["agents", "commands"];

export type Row = Record<string, SqlStorageValue>;
export type Sql = { exec(query: string, ...bindings: unknown[]): Row[] };

export type Field = { name: string; secret: boolean; value: string | null; sealed: string | null; length: number | null; sha256: string | null };
export type Contents = { key: string; size: number; at: number };
export type TypeRef = { app: string; name: string };
export type OAuth = { name: string; token: string; client: string; expires: number; sign_in?: string; renewing?: { id: string; at: number } };
export type Action = { label: string; tool: string; inputs?: Record<string, unknown> };
export type Status = { state: string; message: string; action?: Action; by: string | null };
export type Added = { by: string | null; from: string; at: number };

export type Item = {
  id: string;
  name: string;
  kind: string;
  tier: Tier | null;
  type: TypeRef | null;
  app: string | null;
  hosts: string[];
  access: string[];
  oauth: OAuth | null;
  status: Status | null;
  added: Added | null;
  asked_away: string | null;
  changed: number;
  fields: Field[];
  contents: Record<string, Contents>;
};

/** An item type an app keeps, as its `vault.types` hook says. */
export type ItemType = {
  id: string;
  app: string;
  title: string | null;
  icon: string | null;
  trusted: boolean;
  name: string;
  prefix: string;
  section: string;
  tier?: Tier;
  component: string | null;
  create: Record<string, unknown> | null;
};

/** What a new item is made as. */
export type Made = { kind: string; tier?: Tier; type: TypeRef | null; app: string | null; hosts: string[]; access: string[] };

/** What `write` changes on an item, in one transaction: fields kept, sites added, columns set. */
export type Changes = { fields?: Field[]; hosts?: string[]; set?: [string, unknown][] };

export const now = () => Math.floor(Date.now() / 1000);

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** `bytes` random bytes, in URL-safe base64 without padding. */
export const randomId = (bytes: number) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(value: string) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

/** The first 8 hex of `value`'s SHA-256, which tell it from another without saying it. */
export const sha256Short = async (value: string) => (await sha256Hex(value)).slice(0, 8);

export const artifactOf = (subject: string, id: string) => `${subject}/made/vault/${id}`;

export const unique = (values: Iterable<string>) => [...new Set(values)];

/** A field's name: letters, digits and _. */
export function fieldName(name: string) {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw refused("A field's name is letters, digits and _.");
  return name;
}

/** Sites as hosts' names, with a port where they have one: never a path, so a secret goes to all of a site or none. */
export function sitesOf(hosts: string[]) {
  return hosts.map((site) => {
    const scheme = site.match(/^[a-z][a-z0-9+.-]*:\/\//);
    const rest = scheme ? site.slice(scheme[0].length) : site;
    const hostport = rest.split(/[/?#]/)[0];
    const [host, port] = hostport.split(":", 2) as [string, string | undefined];
    const valid = /^[a-z0-9.-]+$/.test(host) && (port === undefined ? !hostport.includes(":") : /^[0-9]+$/.test(port) && hostport.split(":").length === 2);
    if (!valid) throw refused("A site is a host's name, like api.example.com.");
    return hostport;
  });
}

/** A URL's site: its host, with its port if that isn't https's own. What's sent travels encrypted. */
export function siteOf(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refused("That isn't a web address.");
  }
  if (url.protocol !== "https:") throw refused("A request goes to an https address.");
  if (!url.hostname) throw refused("That isn't a web address.");
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}

/** The sites an item's secrets are sealed for: its own, and its sign-in's token address's. */
export const sites = (item: Item) => unique([...item.hosts, ...(item.oauth ? [siteOf(item.oauth.token)] : [])]);

const parsed = <T>(text: SqlStorageValue | undefined): T | null => {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

/** Parsed device-tier E2EE ciphertext envelope stored in `fields.sealed`. */
export interface DeviceEnvelope {
  v: 1;
  tier: "device";
  ct: string;
  slots: Record<string, string>;
  id?: string;
  length?: number;
  sha256?: string;
}

const isBase64 = (s: string) => s.length > 0 && s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);
const isHexKey = (s: string) => /^[0-9a-f]{64}$/.test(s);

/** Returns true if `sealed` is a device-tier JSON envelope rather than an edge-sealed base64 ciphertext. */
export const isDeviceSealed = (sealed: string | null | undefined): boolean =>
  typeof sealed === "string" && sealed.trimStart().startsWith("{");

/**
 * Validates a device-tier E2EE ciphertext envelope (`v: 1, tier: "device"`).
 * Rejects malformed envelopes or any envelope containing a slot for the edge's public key.
 */
export function parseDeviceEnvelope(raw: string, edgePublicKey?: string | null): DeviceEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw refused("Device-encrypted secret must be a valid ciphertext envelope.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw refused("Device-encrypted secret must be a JSON object.");
  }
  const env = parsed as Record<string, unknown>;
  if (env.v !== 1 || env.tier !== "device") throw refused("Unsupported device-encrypted secret format.");
  if (typeof env.ct !== "string" || !isBase64(env.ct)) throw refused("Device-encrypted ciphertext is invalid.");
  if (!env.slots || typeof env.slots !== "object" || Array.isArray(env.slots)) throw refused("Device-encrypted secret has no recipient slots.");
  const slots: Record<string, string> = {};
  for (const [k, v] of Object.entries(env.slots as Record<string, unknown>)) {
    if (k !== "recovery" && !isHexKey(k)) throw refused(`Invalid device slot key: ${k}.`);
    if (edgePublicKey && k.toLowerCase() === edgePublicKey.toLowerCase()) {
      throw refused("A device-only secret cannot include a slot for the edge.");
    }
    if (typeof v !== "string" || !isBase64(v)) throw refused(`Invalid X-Wing slot ciphertext for ${k}.`);
    slots[k] = v;
  }
  if (Object.keys(slots).length === 0) throw refused("Device-encrypted secret must have at least one recipient slot.");
  const id = typeof env.id === "string" && /^[A-Za-z0-9_-]{8,32}$/.test(env.id) ? env.id : undefined;
  const length = typeof env.length === "number" && Number.isInteger(env.length) && env.length >= 0 ? env.length : undefined;
  const sha256 = typeof env.sha256 === "string" && /^[0-9a-f]{8}$/.test(env.sha256) ? env.sha256 : undefined;
  return { v: 1, tier: "device", ct: env.ct, slots, ...(id && { id }), ...(length !== undefined && { length }), ...(sha256 && { sha256 }) };
}

/** Strips transient creation metadata (`id`, `length`, `sha256`) so only `{ v, tier, ct, slots }` is stored in `fields.sealed`. */
export const storedDeviceEnvelope = (env: DeviceEnvelope): string =>
  JSON.stringify({ v: 1, tier: "device", ct: env.ct, slots: env.slots });

/**
 * Classifies the default storage tier for an item based on its owner, type, and usage:
 * - Network and group Vaults are always `cloud`.
 * - Registered app types use their declared `tier` (defaulting to `cloud`).
 * - OAuth accounts and app-kept items are `cloud`.
 * - Plain items (`kind === "password"`) in a user's Vault stay `cloud` if they have websites or app/agent access
 *   (API keys, OAuth clients); personal passwords, recovery codes, and private secrets default to `device`.
 */
export function defaultTier(
  subject: string,
  item: Pick<Item, "kind" | "type" | "oauth" | "hosts" | "access">,
  types: ItemType[],
): Tier {
  if (!subject.startsWith("users/")) return "cloud";
  if (item.type) {
    const declared = types.find((t) => t.app === item.type!.app && t.name === item.type!.name)?.tier;
    return declared === "device" ? "device" : "cloud";
  }
  if (item.oauth || item.kind === "account" || item.kind === "app_item") return "cloud";
  if (item.hosts.length > 0 || item.access.length > 0) return "cloud";
  return "device";
}

function read(sql: Sql, row: Row): Item {
  const id = String(row.id);
  const fields = sql.exec("select * from fields where item = ? order by position", id).map((f) => ({
    name: String(f.name),
    secret: f.secret === 1,
    value: (f.value as string | null) ?? null,
    sealed: (f.sealed as string | null) ?? null,
    length: (f.length as number | null) ?? null,
    sha256: (f.sha256 as string | null) ?? null,
  }));
  const contents: Record<string, Contents> = {};
  for (const c of sql.exec("select * from contents where item = ? order by name", id)) contents[String(c.name)] = { key: String(c.key), size: Number(c.size ?? 0), at: Number(c.at ?? 0) };
  return {
    id,
    name: String(row.name),
    kind: String(row.kind),
    tier: row.tier === "cloud" || row.tier === "device" ? row.tier : null,
    type: parsed<TypeRef>(row.type),
    app: (row.app as string | null) ?? null,
    hosts: parsed<string[]>(row.hosts) ?? [],
    access: parsed<string[]>(row.access) ?? [],
    oauth: parsed<OAuth>(row.oauth),
    status: parsed<Status>(row.status),
    added: parsed<Added>(row.added),
    asked_away: (row.asked_away as string | null) ?? null,
    changed: Number(row.changed ?? 0),
    fields,
    contents,
  };
}

export function find(sql: Sql, name: string): Item | null {
  const [row] = sql.exec("select * from items where name = ? collate nocase and deleted is null", name);
  return row ? read(sql, row) : null;
}

export function found(sql: Sql, name: string): Item {
  const item = find(sql, name);
  if (!item) throw refused(`There's no item named ${name} in the Vault.`);
  return item;
}

export function byId(sql: Sql, id: string): Item | null {
  const [row] = sql.exec("select * from items where id = ? and deleted is null", id);
  return row ? read(sql, row) : null;
}

export const everything = (sql: Sql) => sql.exec("select * from items where deleted is null order by name collate nocase").map((row) => read(sql, row));

export const taken = (sql: Sql, name: string, id: string | null = null) =>
  sql.exec("select id from items where name = ? collate nocase and deleted is null and id != ?", name, id ?? "").length > 0;

/** `name`, or the first of `name 2`, `name 3`… that no other item has. */
export function free(sql: Sql, name: string, id: string | null = null) {
  let candidate = name;
  for (let n = 2; taken(sql, candidate, id); n++) candidate = `${name} ${n}`;
  return candidate;
}

export const field = (item: Item, name: string) => item.fields.find((f) => f.name === name);

/**
 * The item `name` names, or where it names an app's sign-ins (`gmail`), the one of its accounts `account` picks: the
 * one that's it, or the only one that has it in its name, or the first where none is asked for. With the account.
 */
export function picked(sql: Sql, name: string, account: string | null, app: string | null): [Item, string | null] {
  const named = find(sql, name);
  if (named) return [named, null];
  if (!app) throw refused(`There's no item named ${name} in the Vault.`);
  const accounts = everything(sql)
    .filter((item) => item.app === name && item.oauth)
    .map((item) => {
      const service = item.oauth?.name ?? item.type?.name ?? "";
      return [item, item.name.startsWith(`${service} `) ? item.name.slice(service.length + 1) : item.name] as [Item, string];
    });
  if (accounts.length === 0) throw statusError("failed_precondition", "NOT_SIGNED_IN", `Sign in to an account first: ${name}_sign_in gives the link.`);
  if (!account) return accounts[0];
  const wanted = account.toLowerCase();
  const exact = accounts.find(([, a]) => a.toLowerCase() === wanted);
  if (exact) return exact;
  const containing = accounts.filter(([, a]) => a.toLowerCase().includes(wanted));
  if (containing.length === 1) return containing[0];
  throw refused(`No one account matches "${account}". They are: ${accounts.map(([, a]) => a).join(", ")}.`);
}

/** That `by` may use `item`: agents, agents handing it to a command, or an app, by its name. */
export function may(item: Item, by: "agents" | "commands" | { app: string }) {
  if (by === "agents") {
    if (!item.access.includes("agents")) throw refused(`${item.name} isn't one agents may use. Ask its person, with vault_request.`);
  } else if (by === "commands") {
    if (!item.access.includes("commands")) throw refused(`${item.name} isn't one agents may hand to a command. Its person switches on Commands for it, in the Vault on their device.`);
  } else if (!item.access.includes(by.app)) throw refused(`${item.name} isn't switched on for ${by.app}. Its person switches it on, in the Vault.`);
  return item;
}

export const passwordMade = (hosts: string[], tier?: Tier): Made => ({ kind: "password", ...(tier && { tier }), type: null, app: null, hosts: sitesOf(hosts), access: [] });

export const typeOf = (types: ItemType[], app: string, name: string) => types.find((t) => t.app === app && name.startsWith(t.prefix));

/** An item an app keeps: one of its types where its name says so, or an account. */
export function keptBy(types: ItemType[], app: string, name: string, hosts: string[]): Made {
  const found = typeOf(types, app, name);
  return { kind: found ? "app_item" : "account", tier: found?.tier ?? "cloud", type: found ? { app, name: found.name } : null, app, hosts: sitesOf(hosts), access: [app] };
}

/** A column's value as it's kept: text as it is, anything else as its JSON. */
const column = (value: unknown) => (value === null || value === undefined ? null : typeof value === "string" ? value : JSON.stringify(value));

const COLUMNS = new Set(["status", "access", "oauth", "added", "asked_away", "name", "tier"]);

/** Makes or changes an item, in one transaction: made as `made` where it isn't there, with `changes`; its `changed` now. */
export function write(sql: Sql, id: string, name: string, made: Made | null, changes: Changes = {}): Item {
  if (!byId(sql, id)) {
    if (!made) throw refused(`There's no item named ${name} in the Vault.`);
    if (!name.trim()) throw refused("An item has a name.");
    if (taken(sql, name)) throw refused(`There's an item named ${name} already.`);
    sql.exec(
      "insert into items (id, name, kind, tier, type, app, hosts, access, changed) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      name,
      made.kind,
      made.tier ?? null,
      made.type ? JSON.stringify({ app: made.type.app, name: made.type.name }) : null,
      made.app,
      JSON.stringify(made.hosts),
      JSON.stringify(made.access),
      now(),
    );
  }
  if (changes.hosts) {
    const had = byId(sql, id)?.hosts ?? [];
    sql.exec("update items set hosts = ? where id = ?", JSON.stringify(unique([...had, ...changes.hosts])), id);
  }
  for (const [name_, value] of changes.set ?? []) {
    if (!COLUMNS.has(name_)) throw new Error(`items has no column ${name_} to set`);
    sql.exec(`update items set ${name_} = ? where id = ?`, column(value), id);
  }
  for (const f of changes.fields ?? []) {
    const [{ n }] = sql.exec("select coalesce(max(position), -1) + 1 as n from fields where item = ?", id);
    sql.exec(
      "insert into fields (item, name, secret, value, sealed, length, sha256, position) values (?, ?, ?, ?, ?, ?, ?, ?) " +
        "on conflict (item, name) do update set secret = excluded.secret, value = excluded.value, sealed = excluded.sealed, length = excluded.length, sha256 = excluded.sha256",
      id,
      f.name,
      f.secret ? 1 : 0,
      f.value,
      f.sealed,
      f.length,
      f.sha256,
      n,
    );
  }
  sql.exec("update items set changed = ? where id = ?", now(), id);
  const item = byId(sql, id);
  if (!item) throw refused(`There's no item named ${name} in the Vault.`);
  return item;
}

/** The item as it is now, where nothing that was sealed for it changed while this was being saved: no site added, no field sealed again. */
export function stillSealed(sql: Sql, before: Item | null, hosts: string[] | null, resealed: Field[]): Item | null {
  if (!before) return null;
  const item = byId(sql, before.id);
  if (!item) throw refused(`${before.name} was removed from the Vault while this was being saved.`);
  const added = hosts !== null && item.hosts.some((h) => !hosts.includes(h));
  const changed = resealed.some((f) => (field(item, f.name)?.sealed ?? null) !== (field(before, f.name)?.sealed ?? null));
  if (added || changed) throw refused(`${before.name} was changed in the Vault while this was being saved: try again.`);
  return item;
}

/** Whether `item` holds `made` already, for `hosts`: the same value, or the same secret by its length and hash. */
export function holds(item: Item, made: Field, hosts: string[]) {
  const kept = field(item, made.name);
  if (!kept || kept.secret !== made.secret || sitesOf(hosts).some((h) => !item.hosts.includes(h))) return false;
  return kept.secret ? kept.sha256 === made.sha256 && kept.length === made.length : kept.value === made.value;
}

/** A status as it's kept, so two are compared by what they say. */
const said = (status: Status | null) =>
  status === null ? null : JSON.stringify({ state: status.state, message: status.message, ...(status.action && { action: { label: status.action.label, tool: status.action.tool, ...(status.action.inputs && { inputs: status.action.inputs }) } }), by: status.by ?? null });

/** Sets how `item` is, as the app that keeps it says: ready, busy with a message, or needs_action with why and an action. */
export function statusSet(sql: Sql, item: Item, app: string, state: string, message: string | null, action: unknown) {
  if (item.app !== app) throw refused(`Only the app that keeps ${item.name} says how it is, and ${app} doesn't.`);
  const wrong = "An item is ready, busy with a message, or needs_action with why and an action.";
  let status: Status | null;
  if (state === "ready") status = null;
  else if (state === "busy") {
    if (message === null) throw refused(wrong);
    status = { state: "busy", message, by: app };
  } else if (state === "needs_action") {
    if (message === null || typeof action !== "object" || action === null || Array.isArray(action)) throw refused(wrong);
    const { label, tool, inputs } = action as Record<string, unknown>;
    if (typeof label !== "string" || typeof tool !== "string") throw refused("An action has a label and a tool of the app's, with its inputs.");
    status = { state: "needs_action", message, action: { label, tool, ...(typeof inputs === "object" && inputs !== null && !Array.isArray(inputs) && { inputs: inputs as Record<string, unknown> }) }, by: app };
  } else throw refused(wrong);
  if (said(item.status) !== said(status)) write(sql, item.id, item.name, null, { set: [["status", status === null ? null : JSON.parse(said(status)!)]] });
}

export const accountsSection = (subject: string, item: string) => `accounts#item=${encodeURIComponent(item)}&owner=${encodeURIComponent(subject)}`;

/** An item as its person sees it in the Vault: a secret field's value never. */
export function listed(subject: string, item: Item, types: ItemType[]) {
  const type = item.type ? (types.find((k) => k.app === item.type!.app && k.name === item.type!.name)?.id ?? null) : null;
  const apps = unique(item.access.filter((who) => !OWN.includes(who))).sort();
  const target = defaultTier(subject, item, types);
  const migrating = item.tier === null && target === "device" && item.fields.some((f) => f.secret && f.sealed && !isDeviceSealed(f.sealed));
  return {
    name: item.name,
    artifact: artifactOf(subject, item.id),
    kind: item.kind,
    tier: item.tier ?? (migrating ? "cloud" : target),
    ...(migrating && { migrating: true }),
    type,
    status: item.status,
    fields: item.fields.map((f) => (f.secret ? { name: f.name, secret: true } : { name: f.name, secret: false, value: f.value })),
    hosts: item.hosts,
    access: [...OWN.filter((own) => item.access.includes(own)), ...apps],
    sign_in: item.oauth !== null,
    added: item.added,
    changed: item.changed,
  };
}

/**
 * What an item's status becomes where an app used it while its person was away, and it isn't allowed for that: asks
 * them to allow it (`grant`), with a token where it's the first time, to tell them once. Nothing where it asks them already.
 */
export function askAway(item: Item, subject: string): { status: Status; first: string | null } | null {
  if (item.status?.state === "needs_action") return null;
  return {
    status: {
      state: "needs_action",
      message: "Your apps use it while you're away",
      action: { label: "Allow", tool: "grant", inputs: { tool: "vault_use", arguments: { item: artifactOf(subject, item.id) }, name: `${item.name} used while you're away` } },
      by: "sign-in",
    },
    first: item.asked_away === null ? randomId(9) : null,
  };
}
