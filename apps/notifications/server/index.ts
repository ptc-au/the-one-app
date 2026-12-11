// Notifications: what an app or an agent tells a person, kept in their inbox and shown on their devices. It runs for
// the network, so one database keeps everyone's, a row for each person a notification went to.
import {
  defineApp,
  mutation,
  onHook,
  query,
  RefusedError,
  type CallContext,
  type Env,
} from "one";

/** The most of a person's notifications an inbox shows, newest first. */
const SHOWN = 100;

export const app = defineApp({
  name: "notifications",
  title: "Notifications",
  subtitle: "What apps tell you",
  about:
    "Keeps what an app or an agent tells you in an inbox, and shows it on your phones and browsers, encrypted to each so no push service reads it.",
  category: "Utilities",
  icon: "client/icon.svg",
  own: "network",
  migrations: [
    `create table notifications (
       id integer primary key, user text not null, app text, page text, section text, title text not null, text text,
       at text not null, read integer not null default 0, critical integer not null default 0
     )`,
    "create index notifications_by_user on notifications (user, id)",
    "create table quiet (user text not null, app text not null, primary key (user, app)) without rowid",
    // A device registers its notification key with its token, which what it's sent is encrypted to, and its own key too,
    // which is what Sign-In says when it removes the device, so that what reaches it is forgotten with it.
    `create table devices (
       token text primary key, user text not null, via text not null, name text not null, at text not null,
       key text not null, device text not null, x_wing text
     )`,
    "create index devices_by_user on devices (user)",
    "create index devices_by_device on devices (device)",
    "alter table notifications add column link text",
  ],
  settings: [{ in: "settings", name: "Notifications", component: "settings", icon: "client/icon.svg", group: "general", order: 1 }],
});

type Via = "apns" | "fcm" | "webpush";
type User = `users/${string}`;

const VIA = ["apns", "fcm", "webpush"] as const;

type DeviceRow = {
  readonly token: string;
  readonly via: Via;
  readonly name: string;
  readonly key: string;
  readonly x_wing: string | null;
};

/** A person's inbox is theirs whoever the call runs for: a group or the network they asked for. */
function person(ctx: CallContext): User {
  if (ctx.caller.kind !== "person") throw new RefusedError("An inbox is a person's, and nobody is asking.");
  return ctx.caller.user;
}

/**
 * What a tap opens, as the UI library's `open` takes it: the `link` a sender gave, the app's section in Settings, its
 * page, or its first; and where it gave none, the notification itself, in Notifications, so a tap always lands somewhere.
 */
function opens(id: number, app: string | null, page: string | null, section: string | null, link: string | null): string {
  if (link !== null) return link;
  if (app !== null && section !== null) {
    const [component, ...rest] = section.split("#");
    return `settings/client/index.html#/${app}/${component}${rest.length ? "?" + rest.join("&") : ""}`;
  }
  if (app !== null) return page !== null ? `${app}/${page}` : app;
  return `notifications/client/index.html#/?id=${id}`;
}

/** What a person calls each app deployed for them, its title, by its name. */
async function names(env: Env<"APPS">, user: User): Promise<Map<string, string>> {
  return new Map((await env.APPS.list({ subject: user })).map((a) => [a.name, a.title]));
}

async function trustedNetworkCaller(env: Env<"APPS">, ctx: CallContext): Promise<boolean> {
  if (ctx.caller.kind !== "person" || !ctx.caller.app) return false;
  const named = ctx.caller.app;
  return (await env.APPS.list({ subject: "network" })).some((a) => a.name === named && a.trusted);
}

/** The app that called, or where a trusted network app notifies about another app's thing, the app it names. */
async function senderApp(env: Env<"APPS">, ctx: CallContext, named: string | undefined): Promise<string | null> {
  const caller = ctx.caller.kind === "link" ? null : (ctx.caller.app ?? null);
  if (named === undefined || named === caller) return caller;
  if (await trustedNetworkCaller(env, ctx)) return named;
  throw new RefusedError("Only a trusted network app can notify on behalf of another app.");
}

async function members(env: Env<"APPS">, of: string): Promise<User[]> {
  return (await env.APPS.call<{ members: User[] }>("permissions", "members", { of })).members;
}

/** Who a notification goes to: a user, or the users in a group or the network, whom permissions says. */
async function users(env: Env<"APPS">, to: string): Promise<User[]> {
  if (to.startsWith("users/")) return [to as User];
  if (to.startsWith("groups/") || to === "network") return members(env, to);
  throw new RefusedError(`${to} isn't a user, a group or the network.`);
}

/**
 * Whoever a call may notify is the user asking, whoever it runs for, the users in a group with the user it runs for or
 * in the group it runs for, and everyone for the network's owner and for an app deployed for the network, which no
 * one is asking. Anyone else isn't theirs to tell.
 */
async function told(env: Env<"APPS">, ctx: CallContext, notified: User[]) {
  if (ctx.caller.kind !== "person" && ctx.subject === "network") return;
  const own = [ctx.caller.kind === "person" ? ctx.caller.user : null, ctx.subject].filter(
    (s): s is User => typeof s === "string" && s.startsWith("users/"),
  );
  let known: User[];
  const together = (members: readonly string[]) => members.filter((u): u is User => u.startsWith("users/"));
  if (ctx.subject?.startsWith("groups/")) known = [...own, ...together(await members(env, ctx.subject))];
  else if (own.length === 0) known = [];
  else if (await ctx.owns("network")) return;
  else {
    known = [...own];
    const { groups } = await env.APPS.call<{ groups: { members: User[] }[] }>("permissions", "groups", {});
    for (const group of groups) known.push(...together(group.members));
  }
  const others = notified.filter((u) => !known.includes(u));
  if (others.length) {
    throw new RefusedError(`You can notify only yourself and people you share a group with, not ${others.join(", ")}.`);
  }
}

/** Now in ISO 8601, to the second, as Elixir's `DateTime.utc_now(:second)` says it. */
const now = () => new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace(".000", "");

function forget(env: Env<"DB">, tokens: readonly string[]) {
  for (const token of tokens) env.DB.sql.exec("delete from devices where token = ?", token);
}

const id = { type: "integer", description: "The notification's id, as `inbox` lists it. All of them, if left out" } as const;
const appName = { type: "string", description: "The app whose app it is, by the name it's added as" } as const;

export const send = mutation({
  description: "Notifies a person, everyone in a group or everyone in the network, on their devices and in their inbox",
  changes: ["inbox", "apps"],
  args: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: 120, description: "One short line" },
      text: { type: "string", maxLength: 1000, description: "A sentence or two under it" },
      to: {
        type: "string",
        description:
          "users/<name>, groups/<name> or network: you, or someone you share a group with. Whoever you're asking for, if left out",
      },
      page: {
        type: "string",
        description:
          "Where an app notifies, one of its own pages a tap opens instead of its first, and what follows # there, the screen it opens to: client/index.html#week&start=2026-11-23",
      },
      section: {
        type: "string",
        description:
          "Where an app notifies, or one of its own sections in Settings a tap opens, by its component (settings/0), and what follows # there, the section's own arguments: accounts#request=4",
      },
      link: {
        type: "string",
        description:
          "Where a tap opens, as `open` takes it: <app>/<page>#…, e.g. settings/client/index.html#/sign-in/devices. If left out, a tap opens the notification itself in Notifications, with its full text",
      },
      app: { type: "string", description: "Where a trusted network app notifies about another app's thing, the app a tap opens" },
      devices: {
        type: "array",
        items: { type: "string", format: "device" },
        description: "Only these devices of the person are woken, by their keys; every one of theirs, if left out. The inbox has it either way",
      },
      critical: { type: "boolean", description: "A security notice that can't be muted; only a trusted network app may send one" },
    },
    required: ["title"],
  },
  returns: {
    type: "object",
    properties: {
      sent: { type: "array", items: { type: "string" }, description: "The users notified" },
      muted: { type: "array", items: { type: "string" }, description: "The users who muted its app, and weren't" },
      unwoken: {
        type: "array",
        description: "The phones and browsers that weren't woken, and why",
        items: { type: "object", properties: { device: { type: "string" }, why: { type: "string" } }, required: ["device", "why"] },
      },
    },
    required: ["sent", "muted", "unwoken"],
  },
  async handler(args, env: Env<"DB" | "APPS" | "PUSH">, ctx) {
    const to = args.to ?? ctx.subject ?? "";
    const app = await senderApp(env, ctx, args.app);
    const critical = args.critical === true;
    if (critical && !(await trustedNetworkCaller(env, ctx))) {
      throw new RefusedError("Only a trusted network app can send a notice that can't be muted.");
    }
    const recipients = await users(env, to);
    await told(env, ctx, recipients);

    const at = now();
    const quiet = new Set(
      app && !critical
        ? env.DB.sql.exec<{ user: string }>("select user from quiet where app = ?", app).toArray().map((r) => r.user)
        : [],
    );
    const sent = recipients.filter((u) => !quiet.has(u));
    // Each person's notification has an id of its own, which a tap that has no other target opens.
    const rows = sent.map((user) => {
      const { id } = env.DB.sql
        .exec<{ id: number }>(
          "insert into notifications (user, app, page, section, link, title, text, at, critical) values (?, ?, ?, ?, ?, ?, ?, ?, ?) returning id",
          user, app, app && (args.page ?? null), app && (args.section ?? null), args.link ?? null, args.title, args.text ?? null, at, critical ? 1 : 0,
        )
        .one();
      return { user, id };
    });
    const wake = args.devices === undefined ? null : new Set(args.devices);
    const woken = (d: DeviceRow & { device: string }) => wake === null || wake.has(d.device);
    // Said as Notifications' change: one sent from a job or another app's call is otherwise told as nobody's, and a
    // device asks its inbox again only for Notifications'.
    if (sent.length) ctx.changed();

    const unwoken: { device: string; why: string }[] = [];
    for (const { user, id } of rows) {
      const devices = env.DB.sql
        .exec<DeviceRow & { device: string }>("select token, via, name, key, x_wing, device from devices where user = ?", user)
        .toArray()
        .filter(woken);
      // A phone opens what it's told to as a link to an app's page (`open` in the UI library), its page too.
      const shown = { title: args.title, text: args.text ?? null, app: opens(id, app, app && (args.page ?? null), app && (args.section ?? null), args.link ?? null) };
      unwoken.push(...(await push(env, devices, shown)));
    }
    return { sent, muted: [...quiet], unwoken };
  },
});

/** Has the network's edge wake the phones and browsers it went to, each sent the notification encrypted to it. */
async function push(env: Env<"DB" | "PUSH">, devices: DeviceRow[], notification: { title: string; text: string | null; app: string }) {
  if (devices.length === 0) return [];
  try {
    const { gone, failed } = await env.PUSH.send(
      devices.map((d) => ({ via: d.via, token: d.token, key: d.key, xWing: d.x_wing })),
      notification,
    );
    forget(env, gone);
    const named = new Map(devices.map((d) => [d.token, d.name]));
    return failed.map((f) => ({ device: named.get(f.token) ?? f.token, why: f.why }));
  } catch (error) {
    return devices.map((d) => ({ device: d.name, why: (error as Error).message }));
  }
}

export const inbox = query({
  description: "Lists your notifications, newest first, with how many are unread: the Notifications app's only screen",
  args: {
    type: "object",
    properties: {
      after: { type: "integer", description: "Only those after this id, to hear what's new" },
      before: { type: "integer", description: "Only those before this id, to read older ones" },
    },
  },
  returns: {
    type: "object",
    properties: {
      unread: { type: "integer" },
      more: { type: "boolean", description: "Whether there are older notifications before these" },
      notifications: {
        type: "array",
        description: "Newest first",
        items: {
          type: "object",
          properties: {
            id: { type: "integer" },
            app: { type: ["string", "null"], description: "The app whose app a tap opens" },
            page: { type: ["string", "null"], description: "Its page a tap opens, where it isn't its first" },
            opens: { type: "string", description: "What a tap opens, as the UI library's `open` takes it: <app>/<page>#…. Where the sender gave none, the notification itself" },
            from: { type: ["string", "null"], description: "What its app is called" },
            title: { type: "string" },
            text: { type: ["string", "null"] },
            at: { type: "string", description: "When, ISO 8601" },
            read: { type: "boolean" },
          },
          required: ["id", "app", "page", "opens", "from", "title", "text", "at", "read"],
        },
      },
    },
    required: ["unread", "notifications"],
  },
  async handler(args, env: Env<"DB" | "APPS">, ctx) {
    const user = person(ctx);
    const unread = env.DB.sql
      .exec<{ unread: number }>("select count(*) as unread from notifications where user = ? and read = 0", user)
      .one().unread;
    const fetched = env.DB.sql
      .exec<{ id: number; app: string | null; page: string | null; section: string | null; link: string | null; title: string; text: string | null; at: string; read: number }>(
        `select id, app, page, section, link, title, text, at, read from notifications
         where user = ? and id > ? and id < ? order by id desc limit ?`,
        user, args.after ?? 0, args.before ?? Number.MAX_SAFE_INTEGER, SHOWN + 1,
      )
      .toArray();
    const titles = await names(env, user);
    const notifications = fetched.slice(0, SHOWN).map(({ section, link, read, ...n }) => ({
      ...n,
      read: read === 1,
      from: n.app === null ? null : (titles.get(n.app) ?? null),
      opens: opens(n.id, n.app, n.page, section, link),
    }));
    return { unread, notifications, more: fetched.length > SHOWN };
  },
});

/** Marks one of a person's notifications, or all of them, with `sql`, which names the table and what it does. */
function changed(env: Env<"DB">, ctx: CallContext, args: { id?: number }, sql: string, none: string): number {
  const user = person(ctx);
  if (args.id !== undefined) {
    if (env.DB.sql.exec(sql + " where user = ? and id = ? returning id", user, args.id).toArray().length === 0) {
      throw new RefusedError(`${none}: you have none with id ${args.id}.\n\n\`inbox\` lists them.`);
    }
    return 1;
  }
  return env.DB.sql.exec(sql + " where user = ? returning id", user).toArray().length;
}

export const read = mutation({
  description: "Marks a notification read",
  changes: ["inbox"],
  args: { type: "object", properties: { id } },
  returns: { type: "object", properties: { read: { type: "integer", description: "How many were marked read" } }, required: ["read"] },
  handler: (args, env: Env<"DB">, ctx) => ({ read: changed(env, ctx, args, "update notifications set read = 1", "No notification is read") }),
});

export const clear = mutation({
  description: "Clears a notification from your inbox",
  changes: ["inbox"],
  args: { type: "object", properties: { id } },
  returns: { type: "object", properties: { cleared: { type: "integer", description: "How many were cleared" } }, required: ["cleared"] },
  handler: (args, env: Env<"DB">, ctx) => ({ cleared: changed(env, ctx, args, "delete from notifications", "No notification is cleared") }),
});

export const apps = query({
  description: "Lists the apps that have notified you, and whether each is allowed",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      apps: {
        type: "array",
        items: {
          type: "object",
          properties: { app: appName, name: { type: "string", description: "What its app is called" }, allowed: { type: "boolean" } },
          required: ["app", "name", "allowed"],
        },
      },
    },
    required: ["apps"],
  },
  async handler(_args, env: Env<"DB" | "APPS">, ctx) {
    const user = person(ctx);
    const titles = await names(env, user);
    const rows = env.DB.sql
      .exec<{ app: string; allowed: number }>(
        `select app, not exists (select 1 from quiet where quiet.user = ? and quiet.app = apps.app) as allowed from (
           select app from notifications where user = ? and app is not null and critical = 0 union select app from quiet where user = ?
         ) as apps order by app`,
        user, user, user,
      )
      .toArray();
    return { apps: rows.map((r) => ({ app: r.app, name: titles.get(r.app) ?? r.app, allowed: r.allowed === 1 })) };
  },
});

export const allow = mutation({
  description: "Allows or mutes an app's notifications. A muted app sends you nothing",
  changes: ["apps"],
  args: {
    type: "object",
    properties: { app: appName, allow: { type: "boolean", description: "true to allow it, false to mute it" } },
    required: ["app", "allow"],
  },
  returns: { type: "object", properties: { app: appName, allowed: { type: "boolean" } }, required: ["app", "allowed"] },
  handler(args, env: Env<"DB">, ctx) {
    const user = person(ctx);
    if (args.allow) env.DB.sql.exec("delete from quiet where user = ? and app = ?", user, args.app);
    else env.DB.sql.exec("insert or ignore into quiet (user, app) values (?, ?)", user, args.app);
    return { app: args.app, allowed: args.allow };
  },
});

export const register = mutation({
  description: "Has a phone or a browser of yours woken by its push service when you're notified",
  changes: [],
  args: {
    type: "object",
    properties: {
      via: { type: "string", enum: VIA, description: "Its push service" },
      token: {
        type: "string",
        minLength: 1,
        maxLength: 2000,
        description: "Where it reaches the device: an APNs or FCM token, or a browser's subscription as JSON",
      },
      name: { type: "string", maxLength: 80, format: "device-name", description: "What the device is called. This device's, if left out" },
      device: { type: "string", format: "device", description: "The device's key. This device's, if left out" },
      key: {
        type: "string",
        pattern: "^[0-9a-f]{64}$",
        description: "The device's notification key, which what it's sent is encrypted to, so nothing on the way reads it",
      },
      x_wing: {
        type: "string",
        description:
          "The X-Wing key of its notification key, signed by it, in base64, as a machine publishes one, where the device opens what's encrypted with X-Wing",
      },
    },
    required: ["via", "token", "name", "key", "device"],
  },
  returns: { type: "object", properties: { device: { type: "string", description: "What it's called" } }, required: ["device"] },
  async handler(args, env: Env<"DB" | "PUSH">, ctx) {
    const user = person(ctx);
    const xWing = args.x_wing === undefined ? null : await env.PUSH.xWing(args.key, args.x_wing);
    if (args.x_wing !== undefined && xWing === null) throw new RefusedError("That X-Wing key isn't one its notification key signed.");
    env.DB.sql.exec(
      "insert or replace into devices (token, user, via, name, at, key, device, x_wing) values (?, ?, ?, ?, ?, ?, ?, ?)",
      args.token, user, args.via, args.name, now(), args.key, args.device, xWing,
    );
    return { device: args.name };
  },
});

export const unregister = mutation({
  description: "Stops waking a device of yours",
  changes: ["devices"],
  args: {
    type: "object",
    properties: { token: { type: "string", description: "Its token, as `register` was given it" } },
    required: ["token"],
  },
  returns: { type: "object", properties: { device: { type: "string", description: "What it's called" } }, required: ["device"] },
  handler(args, env: Env<"DB">, ctx) {
    const user = person(ctx);
    const [removed] = env.DB.sql
      .exec<{ name: string }>("delete from devices where token = ? and user = ? returning name", args.token, user)
      .toArray();
    if (!removed) throw new RefusedError("No device of yours has that token.\n\n`devices` lists them.");
    return { device: removed.name };
  },
});

export const devices = query({
  description: "Lists your devices that are woken",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      devices: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            via: { type: "string", enum: VIA },
            at: { type: "string", description: "When it was registered, ISO 8601" },
          },
          required: ["name", "via", "at"],
        },
      },
    },
    required: ["devices"],
  },
  handler: (_args, env: Env<"DB">, ctx) => ({
    devices: env.DB.sql
      .exec<{ name: string; via: Via; at: string }>("select name, via, at from devices where user = ? order by at", person(ctx))
      .toArray(),
  }),
});

// Someone renamed has their inbox, their devices and what they muted by their new name.
export const renamed = onHook<{ who: string; to: string }, null, "DB">({
  hook: "renamed",
  handler(about, env) {
    for (const table of ["notifications", "quiet", "devices"]) {
      env.DB.sql.exec(`update or replace ${table} set user = ? where user = ?`, about.to, about.who);
    }
    return null;
  },
});

// A removed device is nobody's, so nothing is sent where its push service reaches it.
export const deviceRemoved = onHook<{ device: string; who: string }, { ok: true }, "DB">({
  hook: "sign-in.device_removed",
  handler(about, env) {
    env.DB.sql.exec("delete from devices where device = ? and user = ?", about.device, about.who);
    return { ok: true };
  },
});

// Wakes a device whose app a server is about to ask something, through each push token it registered as its person's:
// one registered under its key by anyone else is never woken.
export const wake = onHook<{ device: string }, { woken: boolean } | null, "DB" | "DEVICES" | "PUSH">({
  hook: "wake",
  async handler(about, env) {
    const user = await env.DEVICES.owner(about.device);
    if (user === null) return null;
    const registered = env.DB.sql
      .exec<{ token: string; via: Via }>("select token, via from devices where device = ? and user = ?", about.device, user)
      .toArray();
    if (registered.length === 0) return null;
    try {
      const { gone, failed } = await env.PUSH.send(registered.map((d) => ({ via: d.via, token: d.token })));
      forget(env, gone);
      return { woken: failed.length + gone.length < registered.length };
    } catch {
      return null;
    }
  },
});

