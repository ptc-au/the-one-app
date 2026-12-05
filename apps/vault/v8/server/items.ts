// An item: its fields (a secret one sealed, never read back), its sites, who may use it, what kind it is, and its
// status as the app that keeps it says. Each item is a row of the Vault's database and an artifact's name,
// `<owner>/made/vault/<id>`, which soft delete deletes, restores and purges it by (`soft-delete.moved`), and which holds
// its contents. A secret field is sealed by `env.SECRETS` for the item and its sites: a person's to their own devices, a
// group's or the network's to the network's edge, so nothing here holds one.
import { RefusedError, StatusError, type ActorStorage, type CallContext, type Env, type InstalledApp, type JsonObject, type SealedSecret, type Subject } from "one";

export type Db = ActorStorage;
/** A field's value: as it is, or as its person's device sealed it to the edge (an input of `format: "edge"`). */
export type Given = string | { readonly typed: string };
export type Kind = "password" | "account" | "app_item";
export const KINDS: readonly Kind[] = ["password", "account", "app_item"];

/** Who of its person's own may use an item, beside the apps: their agents (`fetch`) and the commands they run (a handle). */
export const OWN = ["agents", "commands"] as const;

export interface Status {
  readonly state: "busy" | "needs_action";
  readonly message: string;
  readonly action?: { readonly label: string; readonly tool: string; readonly inputs?: JsonObject };
  readonly by: string | null;
}
export interface OAuth {
  readonly name: string;
  readonly token: string;
  readonly client: string;
  readonly expires: number;
  readonly sign_in?: string;
  /** Who's renewing its tokens, so only they spend its refresh token: a random id, and when they began. */
  readonly renewing?: { readonly id: string; readonly at: number };
}
export interface Field {
  readonly name: string;
  readonly secret: boolean;
  readonly value: string | null;
  readonly sealed: string | null;
  readonly length: number | null;
  readonly sha256: string | null;
}
export interface Contents {
  readonly key: string;
  readonly size: number;
  readonly at: number;
}
export interface Item {
  readonly id: string;
  readonly name: string;
  readonly kind: Kind;
  readonly type: { readonly app: string; readonly name: string } | null;
  readonly app: string | null;
  readonly hosts: readonly string[];
  readonly access: readonly string[];
  readonly oauth: OAuth | null;
  readonly status: Status | null;
  readonly added: { readonly by: string | null; readonly from: string; readonly at: number } | null;
  readonly asked_away: string | null;
  readonly changed: number;
  readonly fields: readonly Field[];
  readonly contents: Readonly<Record<string, Contents>>;
}
export interface ItemType {
  readonly id: string;
  readonly app: string;
  readonly title: string | null;
  readonly icon: string | null;
  readonly trusted: boolean;
  readonly name: string;
  readonly prefix: string;
  readonly section: string;
  readonly component: string | null;
  readonly create: JsonObject | null;
}

export const now = () => Math.floor(Date.now() / 1000);

export function random(bytes: number): string {
  const raw = String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)));
  return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function base64(bytes: Uint8Array): string {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(raw);
}

export async function sha256(value: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...hash.slice(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whose Vault a call is for. Someone's is theirs alone: nobody asks for another user's, the network's owner included. */
export function whose(ctx: CallContext): Subject {
  const subject = ctx.subject;
  if (subject === null) throw new RefusedError("A Vault is someone's: this call is nobody's.");
  if (subject.startsWith("users/") && ctx.caller.kind === "person" && ctx.caller.user !== subject) throw new RefusedError(`${subject}'s Vault is theirs alone.`);
  return subject;
}

export const artifact = (ctx: CallContext, id: string) => `${whose(ctx)}/made/vault/${id}`;

/**
 * Makes sure an item's artifact has a blob, `item`, as One Core kept the item's record there: soft delete finds what's
 * an artifact's to move aside by what's at its name, so an item with nothing there couldn't be deleted.
 */
export async function madeArtifact(env: Env<"BLOBS">, ctx: CallContext, id: string) {
  const name = artifact(ctx, id);
  const there = await env.BLOBS.open(name, "owner").catch(() => env.BLOBS.create(id));
  if (!(await there.head("item"))) await there.put("item", "{}");
}

/** The app that makes the call (its `caller`), or `null` for its person themselves, on a screen, in a terminal or by an agent. */
export function appOf(ctx: CallContext): string | null {
  const app = ctx.caller.kind === "link" ? undefined : ctx.caller.app;
  return app !== undefined && app !== "vault" ? app : null;
}

/**
 * Whether the call comes from its person's own screen (the One App on a device of theirs, or the web client in a browser
 * they signed in), or from `one` on a device of theirs, as Sign-In proves from the device it came from
 * (`calling_device`): the name a program gives is only what it says, so an assistant over the web is neither, whatever
 * it calls itself. An app's own call is neither.
 */
async function calling(env: Env<"APPS">, ctx: CallContext) {
  if (appOf(ctx) !== null || ctx.caller.kind !== "person" || ctx.caller.agent) return { screen: false, cli: false };
  return env.APPS.call<{ screen: boolean; cli: boolean }>("sign-in", "calling_device", {});
}

/** Whether the call is its person's own, made on a screen of theirs, where they read what they're doing. */
export const screen = async (env: Env<"APPS">, ctx: CallContext) => (await calling(env, ctx)).screen;

/** Whether the call is its person's own device's `one` CLI, rather than an assistant or an MCP client. */
export const cli = async (env: Env<"APPS">, ctx: CallContext) => (await calling(env, ctx)).cli;

/** What widens who may use a secret, or where it's sent, is its person's alone, on a screen of theirs. */
export async function person(env: Env<"APPS">, ctx: CallContext, what: string) {
  if (!(await screen(env, ctx))) throw new RefusedError(`${what} is its person's to do, in Vault on their device, where an agent's vault_request asks them.`);
}

/** Whether its person's device asked for this call, so a use of a secret in it isn't one while they're away. */
export const asked = (ctx: CallContext) => ctx.caller.kind === "person" && ctx.caller.device !== undefined;

export function fieldName(name: string): string {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new RefusedError("A field's name is letters, digits and _.");
  return name;
}

/** A site is a host's name, with its port if it has one: never a path, so a secret goes to all of it or none. */
export function sitesOf(hosts: readonly string[]): string[] {
  return hosts.map((site) => {
    const found = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([a-z0-9.-]+(?::\d+)?)(?:[/?#]|$)/.exec(site);
    if (!found?.[1]) throw new RefusedError("A site is a host's name, like api.example.com.");
    return found[1];
  });
}

/** A URL's site: its host, with its port if that isn't https's own. What's sent travels encrypted. */
export function siteOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RefusedError("That isn't a web address.");
  }
  if (parsed.protocol !== "https:") throw new RefusedError("A request goes to an https address.");
  return parsed.port === "" ? parsed.hostname : `${parsed.hostname}:${parsed.port}`;
}

/** Whether a request to `url` goes to one of `hosts`, with nobody named before its site (`user@`). */
export function goesTo(url: string, hosts: readonly string[]): boolean {
  const parsed = new URL(url);
  return parsed.username === "" && parsed.password === "" && hosts.includes(siteOf(url));
}

/** The sites an item's secrets are sealed for: its own, and its sign-in's token address, where its refresh token goes. */
export const sites = (item: Item) => [...new Set([...item.hosts, ...(item.oauth ? [siteOf(item.oauth.token)] : [])])];

const json = <T>(text: string | null | ArrayBuffer | number): T | null => (typeof text === "string" ? (JSON.parse(text) as T) : null);

type Row = Record<string, string | number | null>;

function read(db: Db, row: Row): Item {
  const id = row.id as string;
  const fields = db.sql.exec<Row>("select * from fields where item = ? order by position", id).toArray();
  const contents = db.sql.exec<Row>("select * from contents where item = ?", id).toArray();
  return {
    id,
    name: row.name as string,
    kind: row.kind as Kind,
    type: json(row.type),
    app: row.app as string | null,
    hosts: json<string[]>(row.hosts) ?? [],
    access: json<string[]>(row.access) ?? [],
    oauth: json(row.oauth),
    status: json(row.status),
    added: json(row.added),
    asked_away: row.asked_away as string | null,
    changed: row.changed as number,
    fields: fields.map((f) => ({
      name: f.name as string,
      secret: f.secret === 1,
      value: f.value as string | null,
      sealed: f.sealed as string | null,
      length: f.length as number | null,
      sha256: f.sha256 as string | null,
    })),
    contents: Object.fromEntries(contents.map((c) => [c.name as string, { key: c.key as string, size: c.size as number, at: c.at as number }])),
  };
}

/** The item named `name`, any case, unless soft delete has it aside. */
export function find(db: Db, name: string): Item | null {
  const row = db.sql.exec<Row>("select * from items where name = ? collate nocase and deleted is null", name).toArray()[0];
  return row ? read(db, row) : null;
}

export function found(db: Db, name: string): Item {
  return find(db, name) ?? refuse(`There's no item named ${name} in the Vault.`);
}

/**
 * The item `name`, or else, for an app's code, one of the accounts the app `name` signed in to (as Google Account's
 * are for every Google app): the one `account` names, whole or by a part only it has, or the first where it names none.
 */
export function picked(db: Db, name: string, account: string | undefined, app: string | null): { item: Item; account: string | null } {
  const named = find(db, name);
  if (named || app === null) return { item: named ?? refuse(`There's no item named ${name} in the Vault.`), account: null };
  const kept = everything(db).filter((i) => i.app === name && i.oauth !== null);
  // An account is the item's name after its type's or service's: Google owner@example.com is owner@example.com.
  const accounts = kept.map((i) => {
    const prefix = `${i.oauth?.name ?? i.type?.name} `;
    return { item: i, account: i.name.startsWith(prefix) ? i.name.slice(prefix.length) : i.name };
  });
  if (accounts.length === 0)
    throw new StatusError({ code: "failed_precondition", reason: "NOT_SIGNED_IN", message: `Sign in to an account first: ${name}_sign_in gives the link.` });
  if (!account) return accounts[0]!;
  const wanted = account.toLowerCase();
  const containing = accounts.filter((a) => a.account.toLowerCase().includes(wanted));
  const one = accounts.find((a) => a.account.toLowerCase() === wanted) ?? (containing.length === 1 ? containing[0] : undefined);
  return one ?? refuse(`No one account matches "${account}". They are: ${accounts.map((a) => a.account).join(", ")}.`);
}

export function byId(db: Db, id: string): Item | null {
  const row = db.sql.exec<Row>("select * from items where id = ? and deleted is null", id).toArray()[0];
  return row ? read(db, row) : null;
}

export const everything = (db: Db) =>
  db.sql.exec<Row>("select * from items where deleted is null order by name collate nocase").toArray().map((row) => read(db, row));

export const taken = (db: Db, name: string, id?: string) =>
  db.sql.exec("select id from items where name = ? collate nocase and deleted is null and id != ?", name, id ?? "").toArray().length > 0;

export function refuse(message: string): never {
  throw new RefusedError(message);
}

/** The item, if `by` may use it: its person, an app with access, or agents or their commands where its person let them. */
export function may(item: Item, by: "person" | "agents" | "commands" | { readonly app: string }): Item {
  if (by === "agents" && !item.access.includes("agents")) refuse(`${item.name} isn't one agents may use. Ask its person, with vault_request.`);
  if (by === "commands" && !item.access.includes("commands"))
    refuse(`${item.name} isn't one agents may hand to a command. Its person switches on Commands for it, in the Vault on their device.`);
  if (typeof by === "object" && !item.access.includes(by.app)) refuse(`${item.name} isn't switched on for ${by.app}. Its person switches it on, in the Vault.`);
  return item;
}

/** A new item: what's made of it before it has a name. */
export interface Made {
  readonly kind: Kind;
  readonly type: { readonly app: string; readonly name: string } | null;
  readonly app: string | null;
  readonly hosts: readonly string[];
  readonly access: readonly string[];
}

export const password = (hosts: readonly string[]): Made => ({ kind: "password", type: null, app: null, hosts: sitesOf(hosts), access: [] });

/** What `app` keeps: an item of its type where the name is of one it registered, else an account, with access for it alone. */
export function keptBy(types: readonly ItemType[], app: string, name: string, hosts: readonly string[] = []): Made {
  const type = typeOf(types, app, name);
  return { kind: type ? "app_item" : "account", type: type ? { app, name: type.name } : null, app, hosts: sitesOf(hosts), access: [app] };
}

export const typeOf = (types: readonly ItemType[], app: string, name: string) => types.find((t) => t.app === app && name.startsWith(t.prefix));

/**
 * Writes an item in one turn, with no `await` between reading what's there and writing: `fields` as sealed already
 * (`sealed`), and what else changes. A new one is made from `made` where there's none named so.
 */
export function write(
  db: Db,
  id: string,
  name: string,
  made: Made | null,
  changes: { readonly fields?: readonly Field[]; readonly hosts?: readonly string[]; readonly set?: Readonly<Record<string, unknown>> },
): Item {
  if (byId(db, id) === null) {
    if (made === null) refuse(`There's no item named ${name} in the Vault.`);
    if (name.trim() === "") refuse("An item has a name.");
    if (taken(db, name)) refuse(`There's an item named ${name} already.`);
    db.sql.exec(
      "insert into items (id, name, kind, type, app, hosts, access, changed) values (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      name,
      made.kind,
      made.type && JSON.stringify(made.type),
      made.app,
      JSON.stringify(made.hosts),
      JSON.stringify(made.access),
      now(),
    );
  }
  if (changes.hosts) {
    const had = byId(db, id)?.hosts ?? [];
    db.sql.exec("update items set hosts = ? where id = ?", JSON.stringify([...new Set([...had, ...changes.hosts])]), id);
  }
  for (const [column, value] of Object.entries(changes.set ?? {}))
    db.sql.exec(`update items set ${column} = ? where id = ?`, value === null || typeof value === "string" ? value : JSON.stringify(value), id);
  for (const field of changes.fields ?? []) {
    const at = db.sql.exec<{ n: number }>("select coalesce(max(position), -1) + 1 as n from fields where item = ?", id).one().n;
    db.sql.exec(
      "insert into fields (item, name, secret, value, sealed, length, sha256, position) values (?, ?, ?, ?, ?, ?, ?, ?) " +
        "on conflict (item, name) do update set secret = excluded.secret, value = excluded.value, sealed = excluded.sealed, length = excluded.length, sha256 = excluded.sha256",
      id,
      field.name,
      field.secret ? 1 : 0,
      field.value,
      field.sealed,
      field.length,
      field.sha256,
      at,
    );
  }
  db.sql.exec("update items set changed = ? where id = ?", now(), id);
  return byId(db, id) ?? refuse(`There's no item named ${name} in the Vault.`);
}

/**
 * Fields as they're kept: each secret one sealed by `env.SECRETS` for the item and its sites, all in one ask. A value is
 * given as it is, or as its person's device sealed it to the edge (`typed`), which no server opens: one that isn't
 * secret comes back from the edge as it is, where their device signed that it isn't.
 */
export async function sealed(
  env: Env<"SECRETS">,
  item: string,
  hosts: readonly string[],
  fields: readonly (readonly [name: string, value: Given, secret: boolean])[],
): Promise<Field[]> {
  const secret = Object.fromEntries(fields.filter(([, , s]) => s).map(([name, value]) => [fieldName(name), value]));
  const typed = Object.fromEntries(
    fields.flatMap(([name, value, s]) => (s || typeof value === "string" ? [] : [[fieldName(name), { typed: value.typed, secret: false as const }]])),
  );
  const [kept, shown] = await Promise.all([
    Object.keys(secret).length === 0 ? {} : env.SECRETS.seal(item, secret, hosts),
    Object.keys(typed).length === 0 ? {} : env.SECRETS.seal(item, typed, hosts),
  ]);
  return fields.map(([name, value, isSecret]) => {
    const k = (kept as Readonly<Record<string, SealedSecret>>)[name];
    return isSecret && k
      ? { name, secret: true, value: null, sealed: k.sealed, length: k.length, sha256: k.sha256 }
      : { name: fieldName(name), secret: false, value: typeof value === "string" ? value : (shown as Readonly<Record<string, { value: string }>>)[name].value, sealed: null, length: null, sha256: null };
  });
}

/** An item's secret fields sealed again for more sites, as the edge sends each only to the sites it was sealed for. */
export async function resealed(env: Env<"SECRETS">, item: Item, artifactName: string, more: readonly string[]): Promise<{ hosts: string[]; fields: Field[] }> {
  const hosts = [...new Set([...item.hosts, ...sitesOf(more)])];
  if (hosts.length === item.hosts.length) return { hosts, fields: [] };
  const secret = item.fields.filter((f) => f.secret && f.sealed !== null);
  if (secret.length === 0) return { hosts, fields: [] };
  const all = [...new Set([...hosts, ...(item.oauth ? [siteOf(item.oauth.token)] : [])])];
  const kept = await env.SECRETS.seal(artifactName, Object.fromEntries(secret.map((f) => [f.name, { sealed: f.sealed as string }])), all);
  return {
    hosts,
    fields: secret.map((f) => {
      const k = kept[f.name];
      return k ? { ...f, sealed: k.sealed, length: k.length, sha256: k.sha256 } : f;
    }),
  };
}

export const field = (item: Item, name: string) => item.fields.find((f) => f.name === name);

/**
 * The item as it is now, in the turn its sealed fields are written: refused where another call changed it while they
 * were sealed (or its person was asked), as one may at any `await`, so that a site added since that `hosts` (what they
 * were sealed for) lacks, or a field `resealed` from `before` that's since changed, isn't lost by this write.
 */
export function stillSealed(db: Db, before: Item | null, hosts: readonly string[] | null, resealed: readonly Field[] = []): Item | null {
  if (before === null) return null;
  const now = byId(db, before.id) ?? refuse(`${before.name} was removed from the Vault while this was being saved.`);
  const added = hosts !== null && now.hosts.some((h) => !hosts.includes(h));
  if (added || resealed.some((f) => field(now, f.name)?.sealed !== field(before, f.name)?.sealed))
    refuse(`${before.name} was changed in the Vault while this was being saved: try again.`);
  return now;
}

/** Whether `item` keeps `made` as it is, and sends its secrets to all of `hosts` already. */
export function holds(item: Item, made: Field, hosts: readonly string[]): boolean {
  const kept = field(item, made.name);
  if (!kept || kept.secret !== made.secret || sitesOf(hosts).some((h) => !item.hosts.includes(h))) return false;
  return kept.secret ? kept.sha256 === made.sha256 && kept.length === made.length : kept.value === made.value;
}

/** The item types of the apps whoever this runs for has (`vault.types`). One that doesn't say what one must is left out. */
export async function types(env: Env<"HOOKS" | "APPS">): Promise<ItemType[]> {
  const [parts, running] = await Promise.all([env.HOOKS.collect("types", {}), env.APPS.list()]);
  const apps = new Map<string, InstalledApp>(running.map((a) => [a.name, a]));
  const out: ItemType[] = [];
  for (const [name, part] of Object.entries(parts).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const app = apps.get(name);
    if (!app) continue;
    for (const type of Array.isArray(part) ? part : [part]) {
      if (typeof type !== "object" || type === null || Array.isArray(type)) continue;
      const t = type as JsonObject;
      if (typeof t.name !== "string" || typeof t.prefix !== "string" || t.prefix === "" || typeof t.section !== "string") continue;
      out.push({
        id: `${name}/${t.name}`,
        app: name,
        title: app.title,
        icon: app.icon,
        trusted: app.trusted,
        name: t.name,
        prefix: t.prefix,
        section: t.section,
        component: typeof t.component === "string" ? t.component : null,
        create: typeof t.create === "object" && t.create !== null && !Array.isArray(t.create) ? (t.create as JsonObject) : null,
      });
    }
  }
  return out;
}

/**
 * Moves an item's status, as the app that keeps it says: `ready`, which keeps nothing; `busy`, with a `message`; or
 * `needs_action`, with a `message` and the one `action` that fixes it. Any moves to any other, and to itself with new words.
 */
export function status(db: Db, item: Item, app: string, state: string, message?: string, action?: JsonObject): void {
  if (item.app !== app) refuse(`Only the app that keeps ${item.name} says how it is, and ${app} doesn't.`);
  let said: Status | null;
  if (state === "ready") said = null;
  else if (state === "busy" && typeof message === "string") said = { state: "busy", message, by: app };
  else if (state === "needs_action" && typeof message === "string" && action) {
    if (typeof action.label !== "string" || typeof action.tool !== "string") refuse("An action has a label and a tool of the app's, with its inputs.");
    const inputs = typeof action.inputs === "object" && action.inputs !== null && !Array.isArray(action.inputs) ? (action.inputs as JsonObject) : undefined;
    said = { state: "needs_action", message, action: { label: action.label, tool: action.tool, ...(inputs ? { inputs } : {}) }, by: app };
  } else refuse("An item is ready, busy with a message, or needs_action with why and an action.");
  if (JSON.stringify(item.status) !== JSON.stringify(said)) write(db, item.id, item.name, null, { set: { status: said } });
}

/** Tells a user's own Vault's person, opening the Vault where `section` says when it's tapped. A group's or the network's has owners, whom this doesn't know. */
export async function notify(env: Env<"APPS">, ctx: CallContext, title: string, text: string, section: string, app?: string) {
  if (!whose(ctx).startsWith("users/")) return;
  await env.APPS.call("notifications", "send", { title: title.slice(0, 120), text, section, ...(app ? { app } : {}) });
}

export const accounts = (ctx: CallContext, item: string) =>
  `accounts#item=${encodeURIComponent(item)}&owner=${encodeURIComponent(whose(ctx))}`;

/**
 * Uses an item's secret (`use`), saying what a use while its person is away says: one the edge refused, with no call
 * their device signed and no grant of theirs, asks them to allow it, on the item and once in a notification; one
 * that worked while away clears that ask, which nothing else does. A use they asked for says nothing of a grant.
 */
export async function away<T>(env: Env<"DB" | "APPS">, ctx: CallContext, item: Item, use: () => Promise<T>, unproven: (used: T) => string | null = () => null): Promise<T> {
  let used: T;
  try {
    used = await use();
  } catch (why) {
    if (!(why instanceof StatusError) || why.reason !== "VAULT_AWAY") throw why;
    await askAway(env, ctx, item);
    throw new RefusedError(`${item.name} is used while its person is away only once they allow it, on it in Vault (${why.message}).`);
  }
  // One the edge opened for nobody's asking, while it still does (`apps/vault/edge/secrets.ts`), asks too.
  if (unproven(used) !== null) {
    await askAway(env, ctx, item);
    return used;
  }
  const now = byId(env.DB, item.id);
  if (!asked(ctx) && now?.status?.action?.tool === "grant") write(env.DB, item.id, item.name, null, { set: { status: null } });
  return used;
}

async function askAway(env: Env<"DB" | "APPS">, ctx: CallContext, item: Item) {
  const kept = byId(env.DB, item.id);
  if (!kept || kept.status?.state === "needs_action") return;
  const action = { label: "Allow", tool: "grant", inputs: { tool: "vault_use", arguments: { item: artifact(ctx, item.id) }, name: `${item.name} used while you're away` } };
  // The notification is once for the item (`asked_away`), which a cleared ask keeps: an ask cleared and set again by
  // the next job sent it every 10 minutes to two people at PTC (5 Dec).
  const first = kept.asked_away === null;
  write(env.DB, item.id, item.name, null, {
    set: { status: { state: "needs_action", message: "Your apps use it while you're away", action, by: "sign-in" }, ...(first ? { asked_away: random(9) } : {}) },
  });
  if (first)
    await notify(env, ctx, `Allow ${item.name} while you're away`, "Your apps use it when you aren't using them. Open it in Vault to allow it.", accounts(ctx, item.name));
}

/** An item as `list` gives it: never a secret field's value. */
export function listed(ctx: CallContext, item: Item, kinds: readonly ItemType[]) {
  const type = item.type && kinds.find((t) => t.app === item.type?.app && t.name === item.type.name);
  const apps = [...new Set(item.access.filter((who) => !(OWN as readonly string[]).includes(who)))].sort();
  return {
    name: item.name,
    artifact: artifact(ctx, item.id),
    kind: item.kind,
    type: type ? type.id : null,
    status: item.status,
    fields: item.fields.map((f) => (f.secret ? { name: f.name, secret: true } : { name: f.name, secret: false, value: f.value })),
    hosts: item.hosts,
    access: [...OWN.filter((o) => item.access.includes(o)), ...apps],
    sign_in: item.oauth !== null,
    added: item.added,
    changed: item.changed,
  };
}
