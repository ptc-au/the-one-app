// The Vault: the one place for everything someone has given access to, used without being seen: keys, passwords,
// sign-ins, accounts and Chrome profiles. Each is an item (`items.ts`), a row of their Vault's database whose secret
// fields `env.SECRETS` seals: a person's to their own devices, a group's or the network's to the network's edge. Who
// may use each is one list on it; what's asked of its person waits in `requests`; a sign-in to an outside service is
// `sign-in.ts`; and a secret leaves only inside a web request to one of its item's sites (`env.SECRETS.fetch`), or sealed to
// the device that runs a command its person's agents run, by a handle. No tool here answers with a secret.
//
// Its tools act for its person, or for the app that calls them (its `caller`): `fetch`, `items`, `sign_in`, `state`,
// `access` and `redeem`, and the internal ones an app's own code calls (`keep`, `jwt`, `contents_write`…).
import { Actor, defineApp, mutation, onHook, query, RefusedError, StatusError, type CallContext, type Env, type JsonObject } from "one";
import * as signIn from "./sign-in.ts";
import {
  accounts,
  appOf,
  artifact,
  away,
  base64,
  byId,
  cli,
  everything,
  field,
  fieldName,
  find,
  found,
  madeArtifact,
  picked,
  holds,
  KINDS,
  keptBy,
  listed,
  may,
  notify,
  now,
  password,
  person,
  random,
  refuse,
  resealed,
  screen,
  sealed,
  sha256,
  sitesOf,
  status,
  stillSealed,
  taken,
  typeOf,
  types,
  whose,
  write,
  type Db,
  type Item,
  type Made,
} from "./items.ts";

// How long a request waits for its person, how long one that ended is kept, how long a handle may be used for, and
// how long one is kept as the log of it, in seconds. The most of an answer's body an agent's `fetch` gives, in bytes.
const WAITS = 7 * 86_400;
const KEPT = 30 * 86_400;
const LASTS = 300;
const MOST = 256 * 1024;
const REQUEST_STATES = ["waiting", "allowed", "declined", "expired"] as const;
const READINESS = ["not_set_up", "no_server", "device_lacks_key", "ready"] as const;

/** What can expire in a Vault, let go by its alarm, which every write that leaves something to expire sets. */
export class Vault extends Actor<Env<"APPS">> {
  override async alarm() {
    const subject = this.ctx.id.name;
    for (const r of expire(this.ctx.storage)) {
      const who = await asker(this.env, r.app, r.by);
      if (subject.startsWith("users/"))
        await this.env.APPS.call("notifications", "send", { title: `${who}'s request for ${r.title} expired`.slice(0, 120), text: `Nobody answered it in a week. ${who} can ask again.`, section: "accounts" });
    }
    await arm(this.ctx.storage);
  }
}

export const app = defineApp({
  name: "vault",
  title: "Vault",
  subtitle: "Passwords and keys, kept safe",
  about: "Keeps your passwords, keys and sign-ins, and lets your apps and your AI use them without ever seeing them. You choose who may use each one.",
  category: "Privacy & Security",
  icon: "client/icon.svg",
  // Nothing looks into it as it runs (`server-debug`): what it's given and keeps are people's keys and sign-ins.
  sensitive: true,
  encrypted: "made/vault/items",
  database: Vault,
  migrations: [
    `create table items (
      id text primary key, name text not null, kind text not null, type text, app text, hosts text not null, access text not null,
      oauth text, status text, added text, asked_away text, changed integer not null, deleted integer
    ) without rowid`,
    "create unique index items_name on items (name collate nocase) where deleted is null",
    `create table fields (
      item text not null, name text not null, secret integer not null, value text, sealed text, length integer, sha256 text,
      position integer not null, primary key (item, name)
    ) without rowid`,
    "create table contents (item text not null, name text not null, key text not null, size integer not null, at integer not null, primary key (item, name)) without rowid",
    `create table requests (
      id text primary key, title text not null, fields text not null, hosts text not null, app text, type text, by text, why text,
      state text not null, at integer not null, item text
    ) without rowid`,
    `create table sign_ins (
      state text primary key, verifier text not null, service text not null, app text not null, item text not null, at integer not null,
      began text not null, apps text not null, ended text, ending text, browser text, finishing integer, kept text
    ) without rowid`,
    `create table handles (
      id text primary key, item text, field text, site text, value text, by text, at integer not null, expires integer not null,
      used integer, used_by text
    ) without rowid`,
  ],
  requires: {
    encryption: "to say whose devices and servers hold your key",
    notifications: "to tell you when an agent saves something to your Vault",
    "soft-delete": "to delete and restore your items",
    permissions: "to let an app reach an item's contents",
  },
  hooks: [
    {
      name: "types",
      kind: "collect",
      // An untrusted app's part is only data, drawn by its own page in a frame.
      untrusted: true,
      description:
        "The kinds of item an app keeps in its people's Vaults, which the Vault lists and opens as the app says. " +
        "It's about nothing. An app with item types answers with its list of them, each a map: `name`, one item " +
        "of it as a person reads it (Chrome profile); `prefix`, what its items' names start with, for the items " +
        'switched on for the app ("Chrome profile: "), what follows being the item as a person reads it; and ' +
        "`section`, the heading it's listed under (Chrome Profiles, or Accounts, which several apps' types share). " +
        "`component` names a Solid component the app's client exports (client/package.json's `exports`, as " +
        "./<component>), which draws one item beside the list, given `item` and `subject`; and `create` is how one " +
        'is added: `{tool: "create", name: true}` asks its person for a name first.',
    },
  ],
  settings: [{ in: "settings", name: "Vault", component: "accounts", icon: "client/icon.svg", group: "network", order: 3, badge: "badge" }],
});

const item = { type: "string", description: "The item's name" } as const;
const hosts = { type: "array", items: { type: "string" }, description: "The sites its secrets are sent to, like api.example.com" } as const;
const namedDevice = { type: "object", properties: { device: { type: "string" }, name: { type: "string" } }, required: ["device", "name"] } as const;
const by = { type: "string", format: "device-name", description: "Your device fills this in" } as const;

/** The app that calls, or a refusal for a tool that's its person's. */
function forApp(ctx: CallContext, tool: string): string {
  return appOf(ctx) ?? refuse(`vault_${tool} is for an app's code, and acts for the app that calls it.`);
}

function forPerson(ctx: CallContext, tool: string) {
  if (appOf(ctx) !== null) refuse(`vault_${tool} is its person's, not an app's. An app calls fetch, items, sign_in, state, access, redeem.`);
}

/** Who asks, as a person reads it: the app's title, the agent's name, or an agent. */
async function asker(env: Env<"APPS">, app: string | null, by: string | null): Promise<string> {
  if (app && app !== "agents") return (await env.APPS.list()).find((a) => a.name === app)?.title ?? app;
  return by ?? "An agent";
}

/** When a request next waits a week or ended a month ago, or a handle's value goes or it's a month old: the alarm's time. */
async function arm(db: Db) {
  const next = db.sql
    .exec<{ next: number | null }>(
      `select min(next) as next from (
         select min(case when state = 'waiting' then at + ? else at + ? end) as next from requests
         union all select min(case when value is not null then expires else at + ? end) from handles)`,
      WAITS,
      KEPT,
      KEPT,
    )
    .one().next;
  if (next === null) await db.deleteAlarm();
  else await db.setAlarm(next * 1000);
}

/** What waited a week is `expired`, what a browser sent for a handle goes once its time is over, and what ended a month ago is let go. */
function expire(db: Db) {
  const t = now();
  db.sql.exec("update handles set value = null where value is not null and expires <= ?", t);
  db.sql.exec("delete from handles where at < ?", t - KEPT);
  const expired = db.sql
    .exec<{ title: string; app: string | null; by: string | null }>("update requests set state = 'expired' where state = 'waiting' and at < ? returning title, app, by", t - WAITS)
    .toArray();
  db.sql.exec("delete from requests where state != 'waiting' and at < ?", t - KEPT);
  return expired;
}

// Sites an item that's there doesn't send its secrets to yet are its person's to add.
async function newHosts(env: Env<"APPS">, ctx: CallContext, there: Item | null, given: readonly string[]) {
  const more = there ? sitesOf(given).filter((h) => !there.hosts.includes(h)) : [];
  if (there && more.length > 0) await person(env, ctx, `Sending ${there.name}'s secrets to ${more.join(", ")}`);
}

// An item's field is about to be replaced or removed: where an agent does it, its person is told once.
async function replaced(env: Env<"APPS">, ctx: CallContext, there: Item, name: string, what: "replaced" | "removed") {
  if (!(await screen(env, ctx)) && !(await cli(env, ctx))) await notify(env, ctx, `An agent changed ${there.name}`, `It ${what} ${name}.`, accounts(ctx, there.name));
}

// What a browser of the person's shows, by the field names it's given: Chrome writes it into a blob of this Vault's,
// which is gone once it's read. The browser is the person's who asks, whoever's Vault the call is for.
async function fromBrowser(env: Env<"APPS" | "BLOBS">, ctx: CallContext, session: string, fields: Record<string, JsonObject>, download?: string) {
  if (ctx.caller.kind !== "person") refuse("A browser is a person's: nobody is asking.");
  const key = `saving/${random(12)}`;
  await env.APPS.call("permissions", "share", { artifact: env.BLOBS.name, relation: "editor", who: "chrome" });
  try {
    await env.APPS.call("chrome", "upload", { session, artifact: env.BLOBS.name, key, fields, ...(download ? { download } : {}) }, { subject: ctx.caller.user });
    const sent = await (await env.BLOBS.get(key))?.json<{ site: string; values: Record<string, string> }>();
    if (!sent) throw new Error("The browser sent nothing.");
    if (Object.keys(sent.values).sort().join() !== Object.keys(fields).sort().join()) refuse("The browser sent other fields than were asked for.");
    return sent;
  } finally {
    await env.BLOBS.delete(key);
  }
}

export const list = query({
  description:
    "Lists the Vault's items: each one's fields (a secret one never with its value), the sites its secrets are\nsent to, the apps switched on for it and whether agents may use it. With them, the requests still\nwaiting for their person, and the apps that use the Vault.\n",
  noStore: true,
  placement: "server",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            artifact: { type: "string", description: "The artifact it is, which soft delete deletes and restores it by" },
            kind: { type: "string", enum: KINDS, description: "password, account (a sign-in, or what an app keeps for itself) or app_item (of an app's type)" },
            type: { type: ["string", "null"], description: "Its type's id, as `types` lists them, if it's an app_item" },
            status: { anyOf: [{ type: "object" }, { type: "null" }], description: "Null when it's ready; else busy with a message, or needs_action with why and an action, as its app says" },
            fields: {
              type: "array",
              items: {
                type: "object",
                properties: { name: { type: "string" }, secret: { type: "boolean" }, value: { type: ["string", "null"], description: "Only a field that isn't secret's" } },
                required: ["name", "secret"],
              },
            },
            hosts: { type: "array", items: { type: "string" }, description: "The sites its secrets are sent to" },
            access: { type: "array", items: { type: "string" }, description: "Who may use it: agents (with fetch), commands (with a handle), and the apps switched on for it" },
            sign_in: { type: "boolean", description: "Whether a sign-in made it" },
            added: { anyOf: [{ type: "object" }, { type: "null" }], description: "If a save from a browser made it: `by`, the device of the agent that saved it, `from`, the site, and `at`, when" },
            changed: { type: ["integer", "null"], description: "When it last changed, in seconds since 1970" },
          },
          required: ["name", "artifact", "kind", "type", "status", "fields", "hosts", "access", "sign_in"],
        },
      },
      requests: {
        type: "array",
        description: "The requests kept: those waiting for their person, and those that ended in the last month",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            state: { type: "string", enum: REQUEST_STATES },
            fields: { type: "array", items: { type: "object" } },
            hosts: { type: "array", items: { type: "string" } },
            app: { anyOf: [{ type: "object", properties: { name: { type: "string" }, title: { type: "string" } } }, { type: "null" }], description: "The app it's for, `name` and `title`, or null for agents" },
            by: { type: ["string", "null"], description: "The agent that asked, by its name, where one did" },
            why: { type: ["string", "null"] },
            item: {
              type: ["string", "null"],
              description:
                "The item it was allowed with, once it is: the one its person chose, or the one their new values made, named as the request is, or with a number after it where that name was taken",
            },
          },
          required: ["id", "title", "state", "fields", "hosts", "app", "by", "why", "item"],
        },
      },
      handles: {
        type: "array",
        description: "What's been handed to commands in the last month, newest first, never a value",
        items: {
          type: "object",
          properties: {
            handle: { type: "string" },
            item: { type: ["string", "null"], description: "The item it was of, with its `field`" },
            field: { type: ["string", "null"] },
            site: { type: ["string", "null"], description: "Or the site a browser showed it on" },
            by: { type: ["string", "null"], description: "The device of the agent that made it" },
            at: { type: "integer", description: "When it was made, in seconds since 1970" },
            state: { type: "string", enum: ["made", "used", "expired"] },
            used: { type: ["integer", "null"], description: "When it was used" },
            where: { type: ["string", "null"], description: "Where: the device, or the app that ran the command" },
          },
          required: ["handle", "item", "field", "site", "by", "at", "state", "used", "where"],
        },
      },
      apps: {
        type: "array",
        description: "The apps that use the Vault: `name`, which its tools start with, `title`, as a person reads it, and `icon`",
        items: {
          type: "object",
          properties: { name: { type: "string" }, title: { type: "string" }, icon: { type: ["string", "null"], description: "ui://icons/<sha256>/icon.<ext>" } },
          required: ["name", "title"],
        },
      },
      types: {
        type: "array",
        description: "The kinds of item apps keep here (`vault.types`)",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            app: { type: "string", description: "The app's name, which its tools start with" },
            title: { type: ["string", "null"], description: "The app's name, as a person reads it" },
            icon: { type: ["string", "null"], description: "The app's icon, a data: address" },
            trusted: { type: "boolean", description: "Whether its component is drawn in the Vault's page, or in a frame of its own" },
            name: { type: "string", description: "One item of it, as a person reads it" },
            prefix: { type: "string", description: "What its items' names start with" },
            section: { type: "string", description: "The heading it's listed under" },
            component: { type: ["string", "null"], description: "What the app's client exports that draws one" },
            create: { anyOf: [{ type: "object" }, { type: "null" }], description: "How one is added: a tool of the app's, or a page of its" },
          },
          required: ["id", "app", "title", "icon", "trusted", "name", "prefix", "section", "component", "create"],
        },
      },
    },
    required: ["items", "requests", "handles", "apps", "types"],
  },
  handler: async (_args, env: Env<"DB" | "APPS" | "HOOKS">, ctx) => {
    forPerson(ctx, "list");
    const [kinds, installed, deployed] = await Promise.all([types(env), env.APPS.list(), env.APPS.deployed()]);
    const titles = new Map(installed.map((a) => [a.name, a.title]));
    const usesVault = new Set(deployed.filter((d) => "vault" in d.requires).map((d) => d.app));
    const apps = installed
      .filter((a) => usesVault.has(a.app) || usesVault.has(a.name))
      .map((a) => ({ name: a.name, title: a.title || a.name, icon: a.icon }))
      .sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
    const requests = env.DB.sql.exec<Record<string, string | number | null>>("select * from requests order by at").toArray();
    const handles = env.DB.sql.exec<Record<string, string | number | null>>("select * from handles order by at desc").toArray();
    return {
      items: everything(env.DB).map((i) => listed(ctx, i, kinds)),
      requests: requests.map((r) => ({
        id: r.id as string,
        title: r.title as string,
        state: r.state as string,
        fields: JSON.parse(r.fields as string) as JsonObject[],
        hosts: JSON.parse(r.hosts as string) as string[],
        app: r.app && r.app !== "agents" ? { name: r.app as string, title: titles.get(r.app as string) ?? (r.app as string) } : null,
        by: r.by as string | null,
        why: r.why as string | null,
        item: r.item as string | null,
      })),
      handles: handles.map((h) => ({
        handle: h.id as string,
        item: h.item as string | null,
        field: h.field as string | null,
        site: h.site as string | null,
        by: h.by as string | null,
        at: h.at as number,
        state: h.used !== null ? "used" : (h.expires as number) > now() ? "made" : "expired",
        used: h.used as number | null,
        where: h.used_by as string | null,
      })),
      apps,
      types: kinds,
    };
  },
});

export const badge = query({
  description: "How many requests wait for their person, the red count on Vault in Settings",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { count: { type: "integer" } }, required: ["count"] },
  handler: (_args, env: Env<"DB">) => {
    try {
      return { count: env.DB.sql.exec<{ n: number }>("select count(*) as n from requests where state = 'waiting'").one().n };
    } catch (why) {
      if (why instanceof StatusError && why.reason === "KEY_NOT_SET_UP") return { count: 0 };
      throw why;
    }
  },
});

export const set = mutation({
  description:
    "Keeps a key, token or password someone pasted (or any field) in an item, making the item if there's none by\nthat name. Nobody reads a secret back, not you either. When the person has the value, use `request`\ninstead: never ask them to paste it into the chat. A secret is kept only as a plain tool on a device, which\nencrypts it: in code mode, or over the web, use `request` for one they pasted too. `hosts` are added to a\nnew item's; adding sites to one that's there is its person's, in the Vault, or by allowing a `request`.\nGiving the value it has already changes nothing. Replacing one it has keeps the earlier value for 30 days,\nwhich its person is told, and brings back from the Vault.\n",
  args: {
    type: "object",
    properties: {
      item,
      field: { type: "string", description: "The field's name, like token or password" },
      // The device seals it to the network's edge before it leaves, so the server passes on what it can't open.
      value: { type: "string", format: "edge", description: "The field's value. Your device encrypts it before it's sent" },
      secret: { type: "boolean", description: "Never shown again. True if left out: say false for a username" },
      hosts,
      if_unmodified_since: {
        type: "integer",
        description: "Seconds since 1970: refuses, as HTTP's If-Unmodified-Since does, where the item changed after it and the field holds another value",
      },
    },
    required: ["item", "field", "value"],
  },
  returns: { type: "object", properties: { item, field: { type: "string" } }, required: ["item", "field"] },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "BLOBS">, ctx) => {
    forPerson(ctx, "set");
    const secret = args.secret ?? true;
    const given = args.hosts ?? [];
    const there = find(env.DB, args.item);
    await newHosts(env, ctx, there, given);
    const id = there?.id ?? random(9);
    const made = password(given);
    const more = there ? await resealed(env, there, artifact(ctx, id), given) : { hosts: made.hosts, fields: [] };
    const [kept] = await sealed(env, artifact(ctx, id), more.hosts, [[args.field, { typed: args.value }, secret]]);
    // Checked and written in one turn, against the item as it is now.
    const now = stillSealed(env.DB, there, more.hosts, more.fields);
    if (now && holds(now, kept, given)) return { item: args.item, field: args.field };
    // Only a field that's there is replaced: one the item lacks is added whenever the item changed.
    if (now && args.if_unmodified_since !== undefined && field(now, args.field) && now.changed > args.if_unmodified_since)
      refuse(`${args.item} was changed in the Vault after ${args.if_unmodified_since}, so ${args.field} isn't replaced.`);
    const replacing = now !== null && field(now, args.field) !== undefined && !holds(now, kept, []);
    write(env.DB, id, args.item, made, { fields: [...more.fields, kept], hosts: more.hosts });
    if (replacing) await replaced(env, ctx, now, args.field, "replaced");
    await madeArtifact(env, ctx, id);
    return { item: args.item, field: args.field };
  },
});

export const save_from_browser = mutation({
  description:
    "Saves a secret from a browser of yours (Chrome's or Chrome Profiles' `session`) into the Vault without you\nseeing it, as a password manager's Save does: what elements on the page hold, or what's in a file the browser\ndownloaded, the whole of it or a value in its JSON. Into a new item, or one a save from a browser made, in the\nVault of whoever the call is for: yours, or a group's or the network's (`ONE_SUBJECT=groups/<name>`). The\nperson is notified, and sees who added it from where, with Undo. Answers each field's length and the first 8\nhex of its SHA-256, never its value. The download is deleted from the browser.\n",
  args: {
    type: "object",
    properties: {
      session: { type: "string", description: "The browser, by the session it was opened with" },
      item,
      fields: {
        type: "object",
        minProperties: 1,
        description:
          'What each field is taken from, by its name: {"client_secret": {"target": "e12"}}, or with `download`, {"client_id": {"json": "web.client_id", "secret": false}, "client_secret": {"json": "web.client_secret"}}',
        additionalProperties: {
          type: "object",
          properties: {
            target: { type: "string", description: "The element that holds it: its ref from the snapshot, like e12, or a unique selector" },
            json: { type: "string", description: "With `download`, where it is in the file's JSON, like web.client_secret. The whole file if left out" },
            secret: { type: "boolean", description: "Never shown again. True if left out: say false for a client_id" },
          },
        },
      },
      download: { type: "string", description: "A file the browser downloaded, by its name as Chrome saved it, to take the fields from" },
      hosts,
      by,
    },
    required: ["session", "item", "fields"],
  },
  returns: {
    type: "object",
    properties: {
      item,
      site: { type: "string", description: "The site it was saved from" },
      fields: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            secret: { type: "boolean" },
            length: { type: "integer", description: "How many characters it is" },
            sha256: { type: "string", description: "The first 8 hex of its SHA-256, to check it against" },
          },
          required: ["name", "secret", "length", "sha256"],
        },
      },
    },
    required: ["item", "site", "fields"],
  },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "BLOBS">, ctx) => {
    forPerson(ctx, "save_from_browser");
    const asked = args.fields as Readonly<Record<string, { target?: string; json?: string; secret?: boolean }>>;
    const secret = Object.fromEntries(Object.entries(asked).map(([name, about]) => [fieldName(name), about.secret ?? true]));
    const there = find(env.DB, args.item);
    if (there && there.added === null) refuse(`${there.name} is in the Vault already, made by its person. Save to a new item, or ask them, with request.`);
    const given = args.hosts ?? [];
    await newHosts(env, ctx, there, given);
    const taking = Object.fromEntries(
      Object.entries(asked).map(([name, about]) => [name, { ...(about.target ? { target: about.target } : {}), ...(about.json ? { json: about.json } : {}) }]),
    );
    const { site, values } = await fromBrowser(env, ctx, args.session, taking, args.download);
    const id = there?.id ?? random(9);
    const made = password(given);
    const all = [...new Set([...(there?.hosts ?? []), ...made.hosts])];
    const fields = await sealed(env, artifact(ctx, id), all, Object.entries(values).map(([name, value]) => [name, value, secret[name] ?? true] as const));
    stillSealed(env.DB, there, all);
    const saved = write(env.DB, id, args.item, made, { fields, hosts: made.hosts, set: { added: { by: args.by ?? null, from: site, at: now() } } });
    await madeArtifact(env, ctx, id);
    ctx.changed();
    await env.APPS.call("notifications", "send", {
      title: `An agent${args.by ? ` on ${args.by}` : ""} saved ${saved.name} to your Vault`.slice(0, 120),
      text: `From ${site}. Delete it in Vault if you didn't want it.`,
    });
    const kept = await Promise.all(
      Object.entries(values)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(async ([name, value]) => ({ name, secret: secret[name] ?? true, length: [...value].length, sha256: await sha256(value) })),
    );
    return { item: saved.name, site, fields: kept };
  },
});

export const handle = mutation({
  description:
    "Makes a handle to one secret, for a command to be handed once without you seeing it: a field of an item whose\nperson switched on Commands for it (`item`, `field`), or what a browser of yours shows, as `save_from_browser`\ntakes it (`session`, with `target`, or `download` and `json`). Use it once, within 5 minutes: `one vault run\n--handle <it> -- <command>` on a device of yours, Remote Shell's `run` or Containers' `exec` (`secrets`).\nAnswers the handle, and for a browser's, its site, length and the first 8 hex of its SHA-256.\n",
  args: {
    type: "object",
    properties: {
      item: { type: "string", description: "The item it's of, with `field`" },
      field: { type: "string", description: "The item's field, like client_secret" },
      session: { type: "string", description: "Or a browser, by the session it was opened with" },
      target: { type: "string", description: "With `session`, the element that holds it: its ref from the snapshot, like e12, or a unique selector" },
      download: { type: "string", description: "With `session`, a file the browser downloaded, by its name as Chrome saved it" },
      json: { type: "string", description: "With `download`, where it is in the file's JSON, like web.client_secret. The whole file if left out" },
      by,
    },
  },
  returns: {
    type: "object",
    properties: {
      handle: { type: "string", description: "What a command is run with, once" },
      expires: { type: "integer", description: "When it can't be used any more, in seconds since 1970" },
      site: { type: "string", description: "The site a browser's was on" },
      length: { type: "integer", description: "How many characters a browser's is" },
      sha256: { type: "string", description: "The first 8 hex of a browser's SHA-256, to check it against" },
    },
    required: ["handle", "expires"],
  },
  handler: async (args, env: Env<"DB" | "APPS" | "BLOBS">, ctx) => {
    forPerson(ctx, "handle");
    const id = random(18);
    const t = now();
    const insert = (item: string | null, f: string | null, site: string | null, value: string | null) =>
      env.DB.sql.exec("insert into handles (id, item, field, site, value, by, at, expires) values (?, ?, ?, ?, ?, ?, ?, ?)", id, item, f, site, value, args.by ?? null, t, t + LASTS);
    if (args.item !== undefined && args.field !== undefined && args.session !== undefined)
      refuse(`A handle is of an item's field (${args.item}, ${args.field}) or of what a browser shows, not both.`);
    if (args.item !== undefined && args.field !== undefined) {
      const there = may(found(env.DB, args.item), "commands");
      if (!field(there, args.field)) refuse(`${there.name} has no field named ${args.field}.`);
      insert(there.name, args.field, null, null);
      await arm(env.DB);
      return { handle: id, expires: t + LASTS };
    }
    if (args.session !== undefined) {
      const taking = { value: { ...(args.target ? { target: args.target } : {}), ...(args.json ? { json: args.json } : {}) } };
      const { site, values } = await fromBrowser(env, ctx, args.session, taking, args.download);
      const value = values.value ?? "";
      insert(null, null, site, value);
      await arm(env.DB);
      return { handle: id, expires: t + LASTS, site, length: [...value].length, sha256: await sha256(value) };
    }
    return refuse("Say what it's a handle to: an item and its field, or a browser's session with a target or a download.");
  },
});

export const redeem = mutation({
  description:
    "Spends a handle and gives its secret to what runs the command: sealed to the device that asks, which alone\nopens it, as `one vault run` does, or to the device a trusted app runs a command on (Remote Shell, Containers).\nOver the web it's refused. You don't call it: those do.\n",
  placement: "server",
  args: {
    type: "object",
    properties: {
      handle: { type: "string" },
      by,
      to: {
        type: "object",
        description: "The device that runs the command, sealed to which it's handed: its id and its X-Wing key (`env.DEVICE.sealingKey`)",
        properties: { device: { type: "string" }, x_wing: { type: "string" } },
        required: ["device", "x_wing"],
      },
    },
    required: ["handle", "to"],
  },
  returns: { type: "object", properties: { sealed: { type: "string", contentEncoding: "base64", description: "The secret, encrypted to the device's key" } }, required: ["sealed"] },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "DEVICES">, ctx) => {
    const caller = appOf(ctx);
    let where: string;
    if (caller !== null) {
      const trusted = (await env.APPS.list()).some((a) => a.name === caller && a.trusted);
      if (!trusted) refuse("A handle's secret is handed only to a trusted app's code, which runs a command with it.");
      where = caller;
    } else {
      const device = (await env.DEVICES.list()).find((d) => d.id === args.to.device);
      if (ctx.caller.kind !== "person" || ctx.caller.device !== args.to.device || !device || device.os === "web")
        refuse("A handle is used on a device of yours (`one vault run`), or by Remote Shell or Containers: never over the web.");
      where = args.by ?? device.name ?? "a device";
    }
    const t = now();
    // Spent in one turn: found, and marked used with its value let go, before anything waits.
    const made = env.DB.sql
      .exec<{ item: string | null; field: string | null; value: string | null }>("select item, field, value from handles where id = ? and used is null and expires > ?", args.handle, t)
      .toArray()[0];
    if (made) env.DB.sql.exec("update handles set used = ?, used_by = ?, value = null where id = ?", t, where, args.handle);
    if (!made) refuse(`That handle was used already, or its ${LASTS / 60} minutes are over: make another.`);
    const to = { device: args.to.device, xWing: args.to.x_wing, handle: args.handle };
    if (made.item === null) return { sealed: await env.SECRETS.handOver({ value: made.value ?? "" }, to) };
    const there = may(found(env.DB, made.item), "commands");
    const kept = field(there, made.field ?? "");
    if (!kept?.sealed) refuse(`${there.name} has no field named ${made.field}.`);
    const secret = { item: artifact(ctx, there.id), field: kept.name, sealed: kept.sealed };
    return { sealed: await away(env, ctx, there, () => env.SECRETS.handOver(secret, to)) };
  },
});

export const request = mutation({
  description:
    "Asks the person for a key, token, password or sign-in, for an app or for you to use, instead of handling\nits value yourself. Answers with a link to give them: they pick one of their items or type a new one on\ntheir own device, and you never see it. Tell them; `list` says how it went once they say they've answered.\n",
  placement: "server",
  args: {
    type: "object",
    properties: {
      title: { type: "string", description: "The item's name, like GitHub token" },
      fields: {
        type: "object",
        description:
          'The fields it needs, by name: {"token": {"secret": true}}. A field that isn\'t secret may carry a `value` you know, shown filled in for the person to change: {"account": {"secret": false, "value": "ptcsigning"}}. A secret one never has a value',
        additionalProperties: { type: "object", properties: { secret: { type: "boolean" }, value: { type: "string" } } },
      },
      hosts,
      app: { type: "string", description: "The app that will use it. Left out, it's for you, with `fetch`" },
      why: { type: "string", description: "One line the person sees: what it's for, and where they find it" },
    },
    required: ["title", "fields"],
  },
  returns: {
    type: "object",
    properties: {
      id: { type: "string", description: "The request's id, which `list` gives its state by" },
      link: { type: ["string", "null"], description: "The link to give the person, where the network has an address" },
      message: { type: "string", description: "What to tell them" },
    },
    required: ["id", "link", "message"],
  },
  handler: async (args, env: Env<"DB" | "APPS" | "HOOKS" | "NETWORK">, ctx): Promise<{ id: string; link: string | null; message: string }> => {
    forPerson(ctx, "request");
    const subject = whose(ctx);
    const installed = args.app === undefined || args.app === "agents" ? null : ((await env.APPS.list()).find((a) => a.name === args.app) ?? refuse(`There's no app named ${args.app}.`));
    const type = installed ? typeOf(await types(env), installed.name, args.title) : undefined;
    // An item of a type its app registers is its person's own, in their Vault. Any other an app's is in the Vault of
    // whoever the app is deployed for, as it finds it: the network's, for one that serves everyone.
    if (installed && !type && installed.for !== subject) return env.APPS.call("vault", "request", args as JsonObject, { subject: installed.for });
    const fields = Object.entries(args.fields as Readonly<Record<string, { secret?: boolean; value?: string }>>).map(([name, about]) => {
      const secret = about.secret ?? true;
      if (about.value === undefined) return { name: fieldName(name), secret };
      if (secret) refuse(`${name} is a secret, so you can't give its value: an agent never handles one. Leave it out, and its person types it.`);
      return { name: fieldName(name), secret: false, value: String(about.value) };
    });
    if (fields.length === 0) refuse("A request names the fields it needs.");
    const from = await signIn.began(env, ctx);
    const agent = "agent" in from ? from.agent : null;
    const id = random(9);
    env.DB.sql.exec(
      "insert into requests (id, title, fields, hosts, app, type, by, why, state, at) values (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?)",
      id,
      args.title,
      JSON.stringify(fields),
      JSON.stringify(sitesOf(args.hosts ?? [])),
      installed?.name ?? args.app ?? null,
      type ? JSON.stringify({ app: type.app, name: type.name }) : null,
      agent,
      args.why ?? null,
      now(),
    );
    await arm(env.DB);
    ctx.changed();
    const who = await asker(env, installed?.name ?? null, agent);
    await notify(env, ctx, `${who} asks for ${args.title}`, args.why ?? "Open Vault to allow it or not.", `accounts#request=${id}&owner=${encodeURIComponent(subject)}`);
    // Whose Vault it waits in, so the link opens it there: the person's, a group's or the network's.
    const link = env.NETWORK.address ? `${env.NETWORK.address}/settings/vault/accounts?request=${id}&owner=${encodeURIComponent(subject)}` : null;
    const where = link ? `Give them this link: ${link}. It` : "Ask them to open Vault on a device of theirs: it";
    return { id, link, message: `${where} shows the request, to answer on their own device. You never see what they type.` };
  },
});

export const answer = mutation({
  description:
    "Answers a request, as its person does on their own device: with one of their items, with new values, or by\ndeclining. Allowing it switches the item on for whoever asked, and lets its secrets go to `hosts` too. Only\nits person answers, in the Vault on their device, never an agent.\n",
  args: {
    type: "object",
    properties: {
      id: { type: "string", description: "The request's id" },
      item: { type: "string", description: "One of their items to use for it" },
      values: { type: "object", additionalProperties: { type: "string" }, description: "New values of the fields that aren't secret, by field name" },
      // Each sealed to the network's edge on the device before it leaves, so the server passes on what it can't open.
      secrets: {
        type: "object",
        additionalProperties: { type: "string", format: "edge" },
        description: "New values of the secret fields, by field name. The device encrypts them",
      },
      decline: { type: "boolean", description: "True declines it" },
    },
    required: ["id"],
  },
  returns: {
    type: "object",
    properties: { state: { type: "string", enum: ["allowed", "declined"] }, item: { type: "string", description: "The item it was allowed with" } },
    required: ["state"],
  },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "BLOBS">, ctx) => {
    await person(env, ctx, "Answering a request");
    type Waiting = { title: string; fields: string; hosts: string; app: string | null; type: string | null };
    const waiting = () => env.DB.sql.exec<Waiting>("select title, fields, hosts, app, type from requests where id = ? and state = 'waiting'", args.id).toArray()[0];
    const asked = waiting() ?? refuse("That request isn't waiting any more.");
    const moved = (to: "allowed" | "declined", name: string | null) => {
      if (env.DB.sql.exec("update requests set state = ?, item = ? where id = ? and state = 'waiting' returning id", to, name, args.id).toArray().length === 0)
        refuse("That request isn't waiting any more.");
    };
    if (args.decline === true) {
      moved("declined", null);
      return { state: "declined" as const };
    }
    const hostsAsked = JSON.parse(asked.hosts) as string[];
    const who = asked.app ?? "agents";
    let id: string;
    let name: string;
    let fields: Item["fields"] = [];
    let made: Made | null = null;
    let more: readonly string[];
    let there: Item | null = null;
    if (args.item !== undefined) {
      there = found(env.DB, args.item);
      const resealedFor = await resealed(env, there, artifact(ctx, there.id), hostsAsked);
      ({ id, name } = there);
      fields = resealedFor.fields;
      more = resealedFor.hosts;
    } else if (args.values !== undefined || args.secrets !== undefined) {
      const values = (args.values ?? {}) as Record<string, string>;
      const secrets = (args.secrets ?? {}) as Record<string, string>;
      const wanted = JSON.parse(asked.fields) as { name: string; secret: boolean }[];
      // Only what was given by its name: a field called `constructor` isn't answered by every object's.
      const given = (w: { name: string; secret: boolean }) => (Object.hasOwn(w.secret ? secrets : values, w.name) ? (w.secret ? secrets : values)[w.name] : undefined);
      const missing = wanted.filter((w) => !given(w)).map((w) => w.name);
      if (missing.length > 0) refuse(`It needs ${missing.join(", ")} too.`);
      // New values make a new item, named as the request is, or beside one of that name: never into one that's there.
      name = asked.title;
      for (let n = 2; taken(env.DB, name); n++) name = `${asked.title} ${n}`;
      id = random(9);
      const type = asked.type === null ? null : (JSON.parse(asked.type) as { app: string; name: string });
      made = type ? { kind: "app_item" as const, type, app: type.app, hosts: hostsAsked, access: [type.app] } : password(hostsAsked);
      more = made.hosts;
      fields = await sealed(env, artifact(ctx, id), more, wanted.map((w) => [w.name, w.secret ? { typed: given(w)! } : given(w)!, w.secret] as const));
    } else return refuse("Answer with one of your items, with values, or by declining.");
    // Allowed with an item, in one turn: access for whichever app asked, or agents if none did, and its sites too.
    if (!waiting()) refuse("That request isn't waiting any more.");
    stillSealed(env.DB, there, null, fields);
    const access = byId(env.DB, id)?.access ?? made?.access ?? [];
    write(env.DB, id, name, made, { fields, hosts: more, set: { access: [...new Set([...access, who])] } });
    await madeArtifact(env, ctx, id);
    moved("allowed", name);
    return { state: "allowed" as const, item: name };
  },
});

export const fetch = mutation({
  description:
    "Makes a web request with an item's fields filled in, without seeing them: write {{<field>}} where a value\ngoes, in the url, a header or the body. Only to one of the item's sites, and only an item its person lets\nagents use, or, called by an app, one switched on for that app. Answers status, headers and body, with\nany secret the site echoed blotted out: body_base64 where it isn't text.\n",
  args: {
    type: "object",
    properties: {
      item,
      url: { type: "string", description: "The URL, with {{<field>}} where a value goes" },
      method: { type: "string", description: "GET if left out" },
      headers: { type: "object", additionalProperties: { type: "string" }, description: 'Like {"authorization": "Bearer {{token}}"}' },
      body: { type: "string", description: "The request's body, with {{<field>}} where a value goes" },
      body_base64: { type: "string", description: "Or a body that isn't text, in base64, as it's sent" },
      timeout: { type: "integer", minimum: 1, maximum: 120, description: "How many seconds it may take to answer, up to 120. 15 if left out" },
      account: { type: "string", description: "Called by an app, with `item` naming the app whose sign-ins it uses: which account, whole or by a part only it has. The first if left out" },
    },
    required: ["item", "url"],
  },
  returns: {
    type: "object",
    properties: {
      status: { type: "integer" },
      headers: { type: "object", additionalProperties: { type: "string" } },
      body: { type: "string", description: "The body, where it's text" },
      body_base64: { type: "string", description: "Or the body in base64, where it isn't" },
      cut: { type: ["string", "null"], description: "How much an agent's answer was cut short by, if it was" },
    },
    required: ["status", "headers", "cut"],
  },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "HOOKS">, ctx) => {
    const caller = appOf(ctx);
    const { item: named, account } = picked(env.DB, args.item, args.account, caller);
    // An app that plugs into the app whose sign-in it is (one of its hooks, as Gmail asks Google Account for its
    // scopes) uses it as that app would for it, as One Core's Google apps do through Google Account.
    const plugsIn = account !== null && caller !== null && (await env.APPS.list()).some((a) => a.name === caller && a.hooks.some((h) => h.startsWith(`${args.item}.`)));
    const there = plugsIn ? named : may(named, caller === null ? "agents" : { app: caller });
    if (!URL.canParse(args.url)) refuse("That isn't a web address.");
    // An item of a sign-in goes as its access token, where the request doesn't say how.
    const headers: Record<string, string> = { ...((args.headers ?? {}) as Record<string, string>) };
    if (there.oauth !== null && !Object.keys(headers).some((h) => h.toLowerCase() === "authorization")) headers.authorization = "Bearer {{access_token}}";
    const request = {
      url: args.url,
      method: args.method ?? "GET",
      headers,
      ...(args.body_base64 !== undefined ? { body_base64: args.body_base64 } : args.body !== undefined ? { body: args.body } : {}),
      timeout: args.timeout ?? 15,
    };
    const got = await away(env, ctx, there, () => signIn.used(env, ctx, there, request), (got) => got.unproven);
    const response = got.response;
    const bytes = new Uint8Array(await response.arrayBuffer());
    // What an agent reads is cut short, and what an app's code reads is whole.
    const shown = caller === null && bytes.length > MOST ? bytes.slice(0, MOST) : bytes;
    const cut = shown.length < bytes.length ? `${bytes.length - shown.length} more bytes were left out` : null;
    const said = { ...Object.fromEntries(response.headers), ...(account !== null ? { "one-vault-account": account } : {}) };
    try {
      return { status: response.status, headers: said, cut, body: new TextDecoder("utf-8", { fatal: true }).decode(shown) };
    } catch {
      return { status: response.status, headers: said, cut, body_base64: base64(shown) };
    }
  },
});

const contentsShape = {
  type: "object",
  description: "Each of its contents (`contents_keep`) by name: when it was kept (seconds since 1970) and its size in bytes",
  additionalProperties: { type: "object", properties: { at: { type: "integer" }, size: { type: "integer" } }, required: ["at", "size"] },
} as const;

export const items = query({
  description:
    'For an app\'s code: the items switched on for the app that calls this, each with the service whose\nsign-in made it, if one did, and the sites its secrets are sent to: [{"name": "Google a@example.com", "sign_in": "Google", "hosts": ["gmail.googleapis.com"]}].\n',
  noStore: true,
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            sign_in: { type: ["string", "null"], description: "The service whose sign-in made it, if one did" },
            hosts: { type: "array", items: { type: "string" }, description: "The sites its secrets are sent to" },
            artifact: { type: "string", description: "The artifact it is, as soft delete knows it" },
            state: { anyOf: [{ type: "object" }, { type: "null" }], description: "Null when it's ready, else what `state` last said of it: busy or needs_action" },
            contents: contentsShape,
          },
          required: ["name", "sign_in", "hosts", "artifact", "state", "contents"],
        },
      },
    },
    required: ["items"],
  },
  handler: (_args, env: Env<"DB">, ctx) => {
    const caller = forApp(ctx, "items");
    return {
      items: everything(env.DB)
        .filter((i) => i.access.includes(caller))
        .map((i) => ({
          name: i.name,
          sign_in: i.oauth?.name ?? null,
          hosts: i.hosts,
          artifact: artifact(ctx, i.id),
          state: i.status,
          contents: Object.fromEntries(Object.entries(i.contents).map(([n, c]) => [n, { at: c.at, size: c.size }])),
        })),
    };
  },
});

export const sign_in = mutation({
  description:
    "For an app's code: starts an OAuth sign-in to an outside service for the app that calls this, and\nanswers the link its person opens in their browser. The tokens become the item `item`, switched on for the\napp. `client` is the item holding the client_id the service gave, and its client_secret, which goes only\nto its sites, so the service's token address is one of them. `hosts` are the token address's site, names\nunder it, or the client's sites, and `item` a new one or one this sign-in made before.\n",
  placement: "server",
  args: {
    type: "object",
    properties: {
      service: {
        type: "object",
        properties: {
          name: { type: "string", description: "The service's name, like Google" },
          authorize: { type: "string", description: "Where it signs people in" },
          token: { type: "string", description: "Where it gives tokens" },
          scopes: { type: "array", items: { type: "string" } },
          hosts: { ...hosts, description: "The sites its tokens are sent to" },
          client: { type: "string", description: "The item holding the client_id it gave" },
          params: { type: "object", additionalProperties: { type: "string" }, description: "More to ask its sign-in page with" },
        },
        required: ["name", "authorize", "token", "scopes", "hosts", "client"],
      },
      item: {
        type: "string",
        description:
          "The item its tokens become, the service's name if left out. {{<claim>}} is filled in from who signed in, as its OpenID Connect ID token says: Google {{email}}",
      },
      apps: {
        type: "array",
        items: { type: "string" },
        description: "What it's for, as people know them, which the page they come back to names: Gmail, Google Calendar",
      },
    },
    required: ["service"],
  },
  returns: { type: "object", properties: { url: { type: "string", description: "The link its person opens in their browser" } }, required: ["url"] },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "NETWORK" | "HOOKS" | "BLOBS">, ctx) => {
    const caller = forApp(ctx, "sign_in");
    const s = signIn.service(args.service as JsonObject);
    const apps = args.apps ?? [(await env.APPS.list()).find((a) => a.name === caller)?.title ?? caller];
    return { url: await signIn.start(env, ctx, s, caller, args.item ?? s.name, await signIn.began(env, ctx), apps) };
  },
});

export const state = mutation({
  description:
    "For an app's code: says which of three states an item switched on for the app that calls this is in, for\nits person to see in the Vault: ready, which shows nothing; busy, with a `message` (Saving…); or\nneeds_action, with `message`, why, and `action`, the one thing that fixes it: a tool of the app's with its\ninputs, which opens its screen if it has one, else is called as its person.\n",
  args: {
    type: "object",
    properties: {
      item,
      state: { type: "string", enum: ["ready", "busy", "needs_action"] },
      message: { type: "string", description: "What's under way, or why its person has to act" },
      action: {
        type: "object",
        description: "For needs_action: {label, tool, inputs}",
        properties: {
          label: { type: "string", description: "The button's words, like Sign In" },
          tool: { type: "string", description: "A tool of the app's, like sign_in" },
          inputs: { type: "object" },
        },
        required: ["label", "tool"],
      },
    },
    required: ["item", "state"],
  },
  returns: { type: "object", properties: { item, state: { type: "string" } }, required: ["item", "state"] },
  handler: (args, env: Env<"DB">, ctx) => {
    status(env.DB, found(env.DB, args.item), forApp(ctx, "state"), args.state, args.message, args.action as JsonObject | undefined);
    return { item: args.item, state: args.state };
  },
});

export const names = query({
  description:
    "What items are called, by their artifacts, deleted ones too: an item's artifact is named by an id, as its name is encrypted. Recently Deleted asks it",
  noStore: true,
  placement: "server",
  args: {
    type: "object",
    properties: { artifacts: { type: "array", items: { type: "string" }, description: "Items' artifacts, as `list` gives them" } },
    required: ["artifacts"],
  },
  returns: {
    type: "object",
    properties: {
      names: {
        type: "array",
        description: "Each of them that's an item of this Vault",
        items: {
          type: "object",
          properties: {
            artifact: { type: "string" },
            name: { type: "string" },
            kind: { type: ["string", "null"], description: "What its app calls it, as a person reads it: Chrome profile" },
          },
          required: ["artifact", "name"],
        },
      },
    },
    required: ["names"],
  },
  handler: async (args, env: Env<"DB" | "APPS" | "HOOKS">, ctx) => {
    forPerson(ctx, "names");
    const kinds = await types(env);
    const wanted = new Set(args.artifacts);
    return {
      names: env.DB.sql
        .exec<{ id: string; name: string }>("select id, name from items")
        .toArray()
        .filter((r) => wanted.has(artifact(ctx, r.id)))
        .map((r) => {
          // As a person reads it: "Personal", not "Chrome profile: Personal", of the kind its app calls it.
          const type = kinds.find((t) => r.name.startsWith(t.prefix));
          return { artifact: artifact(ctx, r.id), name: type ? r.name.slice(type.prefix.length) : r.name, kind: type?.name ?? null };
        }),
    };
  },
});

export const access = mutation({
  description:
    "Gives an app or your agents access to an item, or with `on` false takes it away. An app with access uses the\nitem through the Vault's tools without seeing it, or, one with a service, is handed the secret itself, which\ntrusts its code with it. Giving access is its person's alone, in the Vault on their device: an agent asks with\n`request`, which they allow there, and is refused here. Taking it away is anyone's. Called by an app's code, it\ntakes the app's own access away, as signing out does, and only that.\n",
  args: {
    type: "object",
    properties: {
      item,
      who: { type: "string", description: "An app, by its name, like gmail; or agents" },
      on: { type: "boolean", description: "False takes it away" },
    },
    required: ["item", "who"],
  },
  returns: { type: "object", properties: { item, who: { type: "string" }, on: { type: "boolean" } }, required: ["item", "who", "on"] },
  handler: async (args, env: Env<"DB" | "APPS">, ctx) => {
    const caller = appOf(ctx);
    const on = args.on ?? true;
    // An app's own code may only take its own access away.
    if (caller !== null && on) refuse("An app is given access by its person, in the Vault, not by itself.");
    const who = caller ?? args.who;
    if (on) await person(env, ctx, `Letting ${who} use ${args.item}`);
    if (!["agents", "commands"].includes(who) && on && !(await env.APPS.list()).some((a) => a.name === who)) refuse(`There's no app named ${who}.`);
    const there = found(env.DB, args.item);
    const now = on ? [...new Set([...there.access, who])] : there.access.filter((a) => a !== who);
    write(env.DB, there.id, there.name, null, { set: { access: now } });
    return { item: args.item, who, on };
  },
});

export const remove_field = mutation({
  description:
    "Removes a field from an item, which its person is told. Deleting a whole item is soft delete's, as for anything an app made: `soft-delete_delete` with the item's artifact, as `list` gives it, so it can be restored for 30 days.",
  args: { type: "object", properties: { item, field: { type: "string", description: "The field to remove" } }, required: ["item", "field"] },
  returns: { type: "object", properties: { item, field: { type: "string" } }, required: ["item", "field"] },
  handler: async (args, env: Env<"DB" | "APPS">, ctx) => {
    forPerson(ctx, "remove_field");
    const there = found(env.DB, args.item);
    if (!field(there, args.field)) refuse(`${args.item} has no field named ${args.field}.`);
    env.DB.sql.exec("delete from fields where item = ? and name = ?", there.id, args.field);
    write(env.DB, there.id, there.name, null, {});
    await replaced(env, ctx, there, args.field, "removed");
    return { item: args.item, field: args.field };
  },
});

export const expired = mutation({
  name: "expire",
  description:
    "Marks requests that waited a week as expired, and lets go of those that ended a month ago, of what a browser sent for a handle once its time is over, and of handles a month old. The Vault's timer calls it when the next one does",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { expired: { type: "integer" } }, required: ["expired"] },
  handler: async (_args, env: Env<"DB" | "APPS">, ctx) => {
    forPerson(ctx, "expire");
    const gone = expire(env.DB);
    await arm(env.DB);
    if (gone.length > 0) ctx.changed();
    for (const r of gone) {
      const who = await asker(env, r.app, r.by);
      await notify(env, ctx, `${who}'s request for ${r.title} expired`, `Nobody answered it in a week. ${who} can ask again.`, "accounts");
    }
    return { expired: gone.length };
  },
});

export const sign_in_state = query({
  description:
    "How a sign-in `sign_in` started is going: the `state` of the link it gave (`/vault/start?state=`). `started`\nuntil its person has signed in at the service, then `ok` with the `account` that signed in, `cancelled` if they\nsaid no there, or `failed` with the `problem`. The page that shows a sign-in's link reads it.\n",
  args: { type: "object", properties: { state: { type: "string", description: "The link's state" } }, required: ["state"] },
  returns: {
    type: "object",
    properties: {
      service: { type: "string" },
      status: { type: "string", enum: signIn.STATES },
      account: { type: "string", description: "Who signed in, where the service says" },
      problem: { type: "string", description: "What went wrong, when it failed" },
    },
    required: ["service", "status"],
  },
  handler: (args, env: Env<"DB">) => signIn.state(env.DB, args.state),
});

export const security = query({
  description:
    "Says everything about the key that keeps your Vault, in one answer: how ready it is, the devices that hold\nthe key and those asking to, and which servers open the Vault and which may be chosen to. `readiness` is\nnot_set_up (there's no key yet), no_server (no server opens it, so it keeps nothing), device_lacks_key (it\nworks, but this device doesn't hold the key) or ready.\n",
  noStore: true,
  args: { type: "object", properties: { device: { type: "string", format: "device", description: "Your device fills this in" } } },
  returns: {
    type: "object",
    properties: {
      readiness: { type: "string", enum: READINESS },
      owner: { type: "string", description: "Whose Vault: a user, a group or the network" },
      holds: { type: "boolean", description: "Whether this device holds the key" },
      device: { type: ["string", "null"] },
      devices: { type: "array", items: namedDevice, description: "The devices that hold the key" },
      asking: { type: "array", items: namedDevice, description: "The devices asking to" },
      artifact: { type: "string" },
      epoch: { type: "integer" },
      servers: { type: "array", items: { type: "string" }, description: "The servers that open it" },
      signature: { type: "string", description: "Its owner's signature of which servers open it, by the key `signer`" },
      signer: { type: "string", description: "The public key its owner signs with, which their devices derive from their key" },
      may: {
        type: "array",
        description: "The servers that may be chosen to",
        items: { type: "object", properties: { key: { type: "string" }, name: { type: ["string", "null"] } }, required: ["key", "name"] },
      },
    },
    required: ["readiness", "owner", "holds", "device", "devices", "asking", "artifact", "epoch", "servers", "may"],
  },
  handler: async (args, env: Env<"APPS">, ctx) => {
    forPerson(ctx, "security");
    type Key = { owner: string; device: string | null; check: string | null; slot: string | null; devices: JsonObject[]; asking: JsonObject[] };
    type Opened = { artifact: string; epoch: number; servers: string[]; may: JsonObject[]; signature?: string; signer?: string };
    const [key, opened] = await Promise.all([
      env.APPS.call<Key>("encryption", "key", args.device === undefined ? {} : { device: args.device }),
      env.APPS.call<Opened>("encryption", "unlocked_on", { artifact: `${whose(ctx)}/made/vault/items` }),
    ]);
    // The first thing someone's Vault lacks, from their key and the servers that open it.
    const readiness = key.check === null ? "not_set_up" : opened.servers.length === 0 ? "no_server" : key.device !== null && key.slot === null ? "device_lacks_key" : "ready";
    return { ...opened, readiness, owner: key.owner, holds: key.slot !== null, device: key.device, devices: key.devices, asking: key.asking };
  },
});

export const oauth_callback = mutation({
  description:
    "Finishes a sign-in to an outside service, or with `again`, starts it again. The network's edge calls this when the service sends its person back, and their page answers how it ended, and where it began.",
  byLink: true,
  placement: "server",
  args: {
    type: "object",
    properties: {
      state: { type: "string" },
      code: { type: "string" },
      error: { type: "string" },
      again: { type: "boolean", description: "Starts it again, once it ended without signing in, waited too long or was opened in another browser" },
      open: { type: "string", description: "Its link opened, in the browser this random value is kept in" },
      browser: { type: "string", description: "The random value the browser it was opened in keeps" },
    },
    required: ["state"],
  },
  returns: {
    type: "object",
    properties: {
      service: { type: "string" },
      status: { type: "string", enum: signIn.STATES },
      began: {
        type: "object",
        description: "Where: `{screen: <app>}`, `{agent: <its name>}` or `{cli: true}`",
        properties: { screen: { type: "string" }, agent: { type: "string" }, cli: { type: "boolean" } },
      },
      apps: { type: "array", items: { type: "string" }, description: "What it's for" },
      item: { type: "string", description: "What it's kept as in the Vault, once it's ok" },
      account: { type: "string", description: "Who signed in, where the service says their email" },
      problem: { type: "string", description: "Why it failed" },
      url: { type: "string", description: "Where it's started again, with `again`, or where its link goes, with `open`" },
    },
    required: ["service", "status", "began", "apps"],
  },
  handler: (args, env: Env<"DB" | "SECRETS" | "APPS" | "NETWORK" | "HOOKS" | "BLOBS">, ctx) => signIn.callback(env, ctx, args),
});

// What an app's own code calls, which acts for it alone: the module functions of the Elixir Vault.

const kept = (env: Env<"DB">, ctx: CallContext, tool: string, name: string, f: string) => {
  const there = may(found(env.DB, name), { app: forApp(ctx, tool) });
  const k = field(there, f) ?? refuse(`${there.name} has no field named ${f}.`);
  return { there, k };
};

export const value = query({
  internal: true,
  description: "For an app's code: a field that isn't secret (an AI provider's `url`) of an item switched on for it. A secret one is used where it goes.",
  args: { type: "object", properties: { item, field: { type: "string" } }, required: ["item", "field"] },
  handler: (args, env: Env<"DB">, ctx) => {
    const { there, k } = kept(env, ctx, "value", args.item, args.field);
    if (k.secret) refuse(`${args.field} of ${there.name} is secret, so no app's code reads it: the edge uses it where it goes.`);
    return { value: k.value };
  },
});

export const jwt = mutation({
  internal: true,
  description: "For an app's code: a JSON Web Token with `claims`, signed with RS256 by the private key `field` of an item switched on for it, as a GitHub App's are. The key goes nowhere.",
  args: { type: "object", properties: { item, field: { type: "string" }, claims: { type: "object" } }, required: ["item", "field", "claims"] },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS">, ctx) => {
    const { there, k } = kept(env, ctx, "jwt", args.item, args.field);
    if (!k.sealed) refuse(`${args.field} of ${there.name} isn't a secret key.`);
    const key = { item: artifact(ctx, there.id), field: k.name, sealed: k.sealed };
    return { jwt: await away(env, ctx, there, () => env.SECRETS.jwt(key, args.claims as JsonObject)) };
  },
});

const crypted = (what: "encrypt" | "decrypt") =>
  mutation({
    internal: true,
    description:
      what === "encrypt"
        ? "For an app's code: `data` (base64) encrypted with AES-256-GCM, bound to `aad`, by the key `field` of an item switched on for it, made by `keep` with `random`: its 12-byte IV, its 16-byte tag, then it."
        : "For an app's code: what `encrypt` gave, opened by the item's key `field` where it's bound to `aad`.",
    args: { type: "object", properties: { item, field: { type: "string" }, data: { type: "string", contentEncoding: "base64" }, aad: { type: "string" } }, required: ["item", "field", "data", "aad"] },
    handler: async (args, env: Env<"DB" | "SECRETS" | "APPS">, ctx) => {
      const { there, k } = kept(env, ctx, what, args.item, args.field);
      if (!k.sealed) refuse(`${args.field} of ${there.name} isn't a secret key.`);
      const key = { item: artifact(ctx, there.id), field: k.name, sealed: k.sealed };
      const data = Uint8Array.from(atob(args.data), (c) => c.charCodeAt(0)).buffer;
      const out = new Uint8Array(await away(env, ctx, there, () => env.SECRETS.crypt(what, key, data, args.aad)));
      return { data: base64(out) };
    },
  });
export const encrypt = crypted("encrypt");
export const decrypt = crypted("decrypt");

export const keep = mutation({
  internal: true,
  description:
    "For an app's code: keeps `fields` (secrets it made itself or an outside service handed it) in the item `item`, each secret, and `random`, names of AES-256 keys made where they're sealed (`encrypt`, `decrypt`). An item there's none of is made, of the app's type where its name is of one, else an account of the app's, with access for it and `hosts` its sites; one that's there is changed only if the app has access to it.",
  args: {
    type: "object",
    properties: { item, fields: { type: "object", additionalProperties: { type: "string" } }, random: { type: "array", items: { type: "string" } }, hosts },
    required: ["item"],
  },
  handler: async (args, env: Env<"DB" | "SECRETS" | "APPS" | "HOOKS" | "BLOBS">, ctx) => {
    const caller = forApp(ctx, "keep");
    const there = find(env.DB, args.item);
    if (there) may(there, { app: caller });
    const id = there?.id ?? random(9);
    const made = keptBy(await types(env), caller, args.item, args.hosts ?? []);
    const values: Record<string, string | { random: 32 }> = { ...((args.fields ?? {}) as Record<string, string>) };
    for (const name of args.random ?? []) values[name] = { random: 32 };
    for (const name of Object.keys(values)) fieldName(name);
    const all = there ? [...new Set([...there.hosts, ...made.hosts])] : made.hosts;
    const k = Object.keys(values).length === 0 ? {} : await env.SECRETS.seal(artifact(ctx, id), values, all);
    const fields = Object.entries(k).map(([name, s]) => ({ name, secret: true, value: null, sealed: s.sealed, length: s.length, sha256: s.sha256 }));
    stillSealed(env.DB, there, all);
    write(env.DB, id, args.item, made, { fields, ...(made.hosts.length > 0 ? { hosts: made.hosts } : {}) });
    await madeArtifact(env, ctx, id);
    return {};
  },
});

export const remove = mutation({
  internal: true,
  description: "For an app's code: deletes the item `item`, switched on for it, by soft delete, which keeps it, contents and all, for 30 days. One that isn't there is nothing to delete.",
  args: { type: "object", properties: { item }, required: ["item"] },
  handler: async (args, env: Env<"DB" | "APPS">, ctx) => {
    const there = find(env.DB, args.item);
    if (there) await env.APPS.call("soft-delete", "delete", { artifact: artifact(ctx, may(there, { app: forApp(ctx, "remove") }).id) });
    return {};
  },
});

export const rename = mutation({
  internal: true,
  description: "For an app's code: renames the item `item`, switched on for it, to `to`. Its fields, its contents and its access go with it.",
  args: { type: "object", properties: { item, to: { type: "string" } }, required: ["item", "to"] },
  handler: (args, env: Env<"DB">, ctx) => {
    const there = may(found(env.DB, args.item), { app: forApp(ctx, "rename") });
    if (args.to.trim() === "") refuse("An item has a name.");
    if (taken(env.DB, args.to, there.id)) refuse(`There's an item named ${args.to} already.`);
    write(env.DB, there.id, there.name, null, { set: { name: args.to } });
    return {};
  },
});

// An item's contents are what's too large for a field, like a Chrome profile's hundreds of MB, kept as 1Password keeps
// a file: a blob in the item's own artifact, so soft delete deletes and restores them with it. The app that writes
// them, and those it names (`with`), may write and read that artifact; the bytes never pass through a tool's result.

const withApps = { type: "array", items: { type: "string" }, description: "Other apps that move the bytes, as Chrome does for Chrome Profiles" } as const;

async function contentsArtifact(env: Env<"BLOBS" | "APPS">, ctx: CallContext, there: Item, apps: readonly string[]) {
  const name = artifact(ctx, there.id);
  await env.BLOBS.open(name, "owner").catch(() => env.BLOBS.create(there.id));
  for (const who of apps) await env.APPS.call("permissions", "share", { artifact: name, relation: "editor", who });
  return name;
}

export const contents_write = mutation({
  internal: true,
  description: "For an app's code: where the contents `name` of the item `item` go, `{artifact, key}`, to write one blob there; `contents_keep` keeps them once it's whole.",
  args: { type: "object", properties: { item, name: { type: "string" }, with: withApps }, required: ["item", "name"] },
  handler: async (args, env: Env<"DB" | "BLOBS" | "APPS">, ctx) => {
    const caller = forApp(ctx, "contents_write");
    const there = may(found(env.DB, args.item), { app: caller });
    return { artifact: await contentsArtifact(env, ctx, there, [caller, ...(args.with ?? [])]), key: `contents/${random(16)}` };
  },
});

export const contents_keep = mutation({
  internal: true,
  description: "For an app's code: the item `item` holds the blob `key` as its contents `name`, of `size` bytes, once it's whole; only then do the contents it replaces go.",
  args: {
    type: "object",
    properties: { item, name: { type: "string" }, artifact: { type: "string" }, key: { type: "string" }, size: { type: "integer" } },
    required: ["item", "name", "artifact", "key", "size"],
  },
  handler: async (args, env: Env<"DB" | "BLOBS">, ctx) => {
    const there = may(found(env.DB, args.item), { app: forApp(ctx, "contents_keep") });
    if (args.artifact !== artifact(ctx, there.id) || !/^contents\/[A-Za-z0-9_-]+$/.test(args.key)) refuse("Those aren't contents of this item.");
    const was = there.contents[args.name];
    env.DB.sql.exec(
      "insert into contents (item, name, key, size, at) values (?, ?, ?, ?, ?) on conflict (item, name) do update set key = excluded.key, size = excluded.size, at = excluded.at",
      there.id,
      args.name,
      args.key,
      args.size,
      now(),
    );
    write(env.DB, there.id, there.name, null, {});
    if (was && was.key !== args.key) await (await env.BLOBS.open(args.artifact, "owner")).delete(was.key);
    return { size: args.size };
  },
});

export const contents_read = mutation({
  internal: true,
  description: "For an app's code: where the contents `name` of the item `item` are, `{artifact, key}`, or null where there are none yet.",
  args: { type: "object", properties: { item, name: { type: "string" }, with: withApps }, required: ["item", "name"] },
  handler: async (args, env: Env<"DB" | "BLOBS" | "APPS">, ctx) => {
    const caller = forApp(ctx, "contents_read");
    const there = may(found(env.DB, args.item), { app: caller });
    const c = there.contents[args.name];
    if (!c) return null;
    return { artifact: await contentsArtifact(env, ctx, there, [caller, ...(args.with ?? [])]), key: c.key };
  },
});

// Soft delete keeps the list of items true: one deleted is aside, restored is back (beside one that took its name,
// with a number after it), purged is gone with its contents. One an agent deleted, its person is told of.
export const moved = onHook<{ artifact: string; to: "deleted" | "active" | "purged"; item?: string; agent?: boolean }, null, "DB" | "APPS">({
  hook: "soft-delete.moved",
  handler: async (about, env: Env<"DB" | "APPS">, ctx) => {
    const prefix = `${whose(ctx)}/made/vault/`;
    if (!about.artifact.startsWith(prefix)) return null;
    const id = about.artifact.slice(prefix.length);
    const row = env.DB.sql.exec<{ name: string }>("select name from items where id = ?", id).toArray()[0];
    if (!row) return null;
    if (about.to === "deleted") {
      env.DB.sql.exec("update items set deleted = ? where id = ?", now(), id);
      if (about.agent) {
        const section = about.item ? `deleted#item=${encodeURIComponent(about.item)}` : "deleted";
        await notify(env, ctx, `An agent deleted ${row.name}`, "It's in Recently Deleted for 30 days. Restore it there if you want it back.", section, "soft-delete");
      }
    } else if (about.to === "active") {
      let name = row.name;
      for (let n = 2; taken(env.DB, name, id); n++) name = `${row.name} ${n}`;
      env.DB.sql.exec("update items set deleted = null, name = ? where id = ?", name, id);
    } else {
      for (const table of ["fields", "contents"]) env.DB.sql.exec(`delete from ${table} where item = ?`, id);
      env.DB.sql.exec("delete from items where id = ?", id);
    }
    ctx.changed();
    return null;
  },
});

export const encryptedArtifacts = onHook({
  hook: "encryption.artifacts",
  handler: (_about, _env, ctx) => [`${whose(ctx)}/made/vault/items`],
});

export const privacy = onHook({
  hook: "privacy.sections",
  handler: () => [{ heading: "What's kept, and where", order: 3, text: "Accounts and passwords someone adds are kept in their Vault." }],
});

