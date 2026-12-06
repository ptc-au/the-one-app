// Sign-In: whose each device is. People sign in at the network's address, where this app's edge function (`edge/`)
// keeps their passkeys, devices, assistants, invitations and grants, and whose each device is. This server side asks
// it (`env.EDGE`) for what a person does with them, and keeps nothing in a database of its own: what each person goes
// by is in this app's artifact, `people/<name>`, and the picture each is shown by in `pictures/<name>/own` (the one
// they set) and `pictures/<name>/google`, as the network's is `pictures/network`, all of which the edge writes.
//
// A network with an address is joined by invitation, its first owner's included: until they've joined, the server's
// log says where, each time it's told who they are (`owner`). A new link ends the one before.
import {
  defineApp,
  mutation,
  onHook,
  query,
  RefusedError,
  schedule,
  type CallContext,
  type Env,
  type JsonObject,
  type JsonValue,
} from "one";

type User = `users/${string}`;

const USER = "^users/[a-z0-9][a-z0-9.-]*$";
const USERNAME = /^[a-z0-9](?:[a-z0-9.-]{0,37}[a-z0-9])?$/;
const none = { type: "object", properties: {} } as const;
const pictureSource = {
  anyOf: [{ type: "string", enum: ["own", "google"] }, { type: "null" }],
  description: "Whose picture they're shown by: the one they set, Google's, or none (initials)",
} as const;
const domainsSchema = { type: "object", properties: { domains: { type: "array", items: { type: "string" } } }, required: ["domains"] } as const;
const codeArgs = {
  type: "object",
  properties: { code: { type: "string", description: "The code the device shows, as WDJB-MJHT" } },
  required: ["code"],
} as const;

const networkSchema = {
  type: "object",
  properties: {
    name: { type: ["string", "null"] },
    icon: { type: ["string", "null"], description: "Where its icon is, if it has one of its own" },
    logo: {
      type: ["object", "null"],
      description: "Where its logo is, for a light page and a dark, if it has one of its own",
      properties: { light: { type: "string" }, dark: { type: "string" } },
    },
    mark: {
      type: ["object", "null"],
      description: "Its logo as a page draws it where only an app's own files load, as `data:` addresses",
      properties: { light: { type: "string" }, dark: { type: "string" } },
    },
    android_package: { type: ["string", "null"] },
    apple_app: { type: ["string", "null"] },
    sleep_after: { type: ["integer", "null"], description: "How many minutes its Cloudflare server stays on once nobody uses it, if its owner chose" },
  },
  required: ["name", "icon"],
} as const;

export const app = defineApp({
  name: "sign-in",
  title: "Sign-In",
  subtitle: "People, devices and passkeys",
  about: "Invite people to your network, who sign in with a passkey and no password. See and remove your devices and the AI assistants you let in.",
  category: "Privacy & Security",
  icon: "client/security.svg",
  // Its data is the network's people and devices, which its edge function keeps for everyone.
  own: "network",
  // Nothing looks into it as it runs (`server-debug`): what it's given and keeps are what people sign in with.
  sensitive: true,
  requires: { permissions: "to say who owns the network and who's in it", notifications: "to tell the network's owners" },
  events: [
    {
      name: "device_removed",
      description:
        "One of a person's devices, assistants or browsers was removed with `remove_device`: its `device` key, as the edge knows it, and `who` it was, users/<name>. An app that keeps anything for the device, as where its push service reaches it, forgets it: it's nobody's from then on.",
      filter: { type: "object", properties: { who: { type: "string" } } },
      payload: { type: "object", properties: { device: { type: "string" }, who: { type: "string" } }, required: ["device", "who"] },
    },
  ],
  // Its sections of Settings: whoever's looking (Sign In & Security under their name), Devices, AI, and People &
  // Groups, an admin thing, for the network's owners alone.
  settings: [
    { in: "settings", name: "Sign In & Security", component: "passkeys", icon: "client/security.svg", group: "you", order: 0 },
    { in: "settings", name: "Devices", component: "devices", icon: "client/icon.svg", group: "network", order: 1 },
    { in: "settings", name: "AI", component: "ai", icon: "client/connect.svg", group: "general", order: 3 },
    { in: "settings", name: "People & Groups", component: "people", icon: "client/users.svg", group: "network", order: 2, owner: true },
  ],
});

// ---- Asking the edge ----

/**
 * Asks this app's edge function, as this server: it answers only the network's own. What changes something once isn't
 * sent again if its connection closes partway (`env.EDGE` never retries): a code approved twice is refused the second
 * time, a device or passkey removed twice isn't there to remove, and a link asked for twice is made twice.
 */
async function ask<T = Record<string, JsonValue>>(env: Env<"EDGE">, what: JsonObject): Promise<T> {
  const response = await env.EDGE.fetch("/sign-in/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(what) });
  if (response.status !== 200) throw new Error(`The network's edge answered ${response.status}`);
  const answer = (await response.json()) as { error?: string };
  if (typeof answer.error === "string") throw new RefusedError(answer.error);
  return answer as T;
}

/**
 * `what`, with what its person's device signed for the call and who that person is: what lets someone act as a person
 * is done at the edge only for what one of their devices signed (`edge/signed.ts`), so this server alone can't ask it.
 */
function proven(what: JsonObject, ctx: CallContext): JsonObject {
  const signed = ctx.caller.kind === "person" ? ctx.caller.client?.signed : undefined;
  return signed && ctx.caller.kind === "person" ? { ...what, signed, asker: ctx.caller.user } : what;
}

function person(ctx: CallContext): User {
  if (ctx.caller.kind !== "person") throw new RefusedError("This is a person's to ask, and nobody is asking.");
  return ctx.caller.user;
}

function address(env: Env<"NETWORK">): string {
  if (!env.NETWORK.address) throw new Error("People sign in at a network's address, and this network has none.");
  return env.NETWORK.address;
}

// ---- Who may ----

/** Who invites is whoever may change what this app keeps for the network: its owners, and whoever they made an editor of it. */
async function invites(env: Env<"BLOBS">) {
  await env.BLOBS.open(env.BLOBS.name, "editor");
}

/** Whoever asked, or whoever the call runs for with nobody asking. */
function asking(ctx: CallContext): string | null {
  if (ctx.caller.kind === "person") return ctx.caller.user;
  if (ctx.caller.kind === "link") return ctx.caller.link;
  return ctx.subject;
}

/** Whether whoever asked is in the network: every user is, as Permissions says (`member`), and the network itself. */
function member(ctx: CallContext): boolean {
  const who = asking(ctx);
  return who === "network" || (who?.startsWith("users/") ?? false);
}

function refuseOutsiders(ctx: CallContext, why: string) {
  if (!member(ctx)) throw new RefusedError(why);
}

/** The network's owners, as Permissions has them. */
async function owners(env: Env<"APPS">): Promise<User[]> {
  const { users } = await env.APPS.call<{ users: string[] }>("permissions", "users", { artifact: "network", relation: "owner" });
  return users.filter((who): who is User => who.startsWith("users/"));
}

// ---- What the network keeps of people ----

interface Stored {
  called: string | null;
  email: string | null;
}

async function stored(env: Env<"BLOBS">, who: User): Promise<Stored> {
  const blob = await env.BLOBS.get(`people/${who.slice("users/".length)}`);
  return { called: null, email: null, ...(blob ? await blob.json<Partial<Stored>>() : {}) };
}

/** A name that's a user's, as a username is (`users/<name>`): only they have pictures. */
const isPerson = (subject: string): subject is User => subject.startsWith("users/") && USERNAME.test(subject.slice("users/".length));

/** Where a subject's pictures are kept, a person's own before Google's: a group has none. */
function pictureBlobs(subject: string): [source: "own" | "google" | "network", blob: string][] {
  if (subject === "network") return [["network", "pictures/network"]];
  if (!isPerson(subject)) return [];
  const name = subject.slice("users/".length);
  return [["own", `pictures/${name}/own`], ["google", `pictures/${name}/google`]];
}

/**
 * The picture each subject is shown by, as its source and its `data:` address, or none: their own before Google's,
 * which is read only for whoever has no picture of their own.
 */
async function kept(env: Env<"BLOBS">, subjects: readonly string[]) {
  const found = new Map<string, { source: string; data: string }>();
  const read = async (wanted: [string, string, string][]) =>
    Promise.all(
      wanted.map(async ([subject, source, key]) => {
        const blob = await env.BLOBS.get(key);
        if (blob && !found.has(subject)) {
          const { type, data } = await blob.json<{ type: string; data: string }>();
          found.set(subject, { source, data: `data:${type};base64,${data}` });
        }
      }),
    );
  const wanted = subjects.flatMap((subject) => pictureBlobs(subject).map(([source, key]): [string, string, string] => [subject, source, key]));
  await read(wanted.filter(([, source]) => source !== "google"));
  await read(wanted.filter(([subject, source]) => source === "google" && !found.has(subject)));
  return found;
}

const source = (picture: { source: string } | undefined) => (picture && (picture.source === "own" || picture.source === "google") ? picture.source : null);

// ---- Devices ----

/** A device, assistant or browser of a person's, as the edge keeps it and `devices` lists it. */
interface Device {
  id: string;
  kind: "app" | "assistant" | "browser";
  name: string;
  command?: string | null;
  target?: string;
  added: string;
  from?: string | null;
  connected?: boolean;
  last_seen?: string;
}

interface Passkey {
  id: string;
  name: string;
  added: string;
  credential: string;
  prf_key: string | null;
  unlocks: boolean;
  from: string | null;
}

interface Grant {
  id: string;
  device: string;
  tool: string;
  arguments: JsonObject;
  name: string;
  added: string;
}

/**
 * What the edge says a person's devices are, each app under the name it says it has now, the command that ran it and
 * what it runs on, as it said each time it connected; and their passkeys, each with its key's code.
 */
async function listDevices(env: Env<"EDGE" | "DEVICES">, who: User) {
  const [list, said] = await Promise.all([ask<{ devices: Device[]; passkeys: Passkey[]; grants?: Grant[] }>(env, { ask: "devices", who }), env.DEVICES.list({ user: who })]);
  const now = new Map(said.map(({ id, name, command, target }) => [id, { ...(name != null && { name }), ...(command != null && { command }), ...(target != null && { target }) }]));
  const passkeys = await Promise.all(list.passkeys.map(async (passkey) => ({ ...passkey, code: await code(passkey.prf_key) })));
  return { ...list, devices: list.devices.map((device) => ({ ...device, ...now.get(device.id) })), passkeys };
}

/**
 * A passkey's key, as its person checks it's the one they used, as Signal's safety numbers are: 20 digits in fours of
 * five from its SHA-256, the same the sign-in page shows (`client/passkey.ts`) and a device holds an Allow to.
 */
async function code(key: JsonValue | undefined): Promise<string | null> {
  if (typeof key !== "string" || key === "") return null;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`one/passkey/1/code\n${key}`)));
  const number = hash.slice(0, 9).reduce((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
  return (number % 10n ** 20n).toString().padStart(20, "0").match(/.{5}/g)!.join(" ");
}

async function sha256Hex(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The device a call came from, as `devices` lists its person's (`kind` app, assistant or browser), or null for one
 * that's none of theirs, as a sharing link's holder or a scheduled job. A browser is named by a hash of its session,
 * as the edge names it (`browserDevice`, `edge/auth.ts`).
 */
async function callingDevice(env: Env<"EDGE" | "DEVICES">, ctx: CallContext): Promise<Device | null> {
  if (ctx.caller.kind !== "person" || !ctx.caller.device) return null;
  const from = ctx.caller.device;
  const { devices: mine } = await listDevices(env, ctx.caller.user);
  for (const device of mine) if (device.id === from || (device.kind === "browser" && (await sha256Hex(`browser\n${device.id}`)) === from)) return device;
  return null;
}

/**
 * Whether a call comes from its person's own screen: the One App (`one-app`) on a device of theirs, or the web client
 * (`one-web`) in a browser they signed in. A client's name is only what it says, so it counts only on the kind of
 * device it names, as that's proved. An assistant or a sharing link's holder is neither, whatever it says.
 */
async function onScreen(env: Env<"EDGE" | "DEVICES">, ctx: CallContext, device?: Device | null): Promise<boolean> {
  const client = ctx.caller.kind === "person" ? ctx.caller.client : undefined;
  if (!client) return false;
  if (!client.web) return client.name === "one-app";
  if (client.name !== "one-app" && client.name !== "one-web") return false;
  const kind = (device === undefined ? await callingDevice(env, ctx) : device)?.kind;
  return (kind === "app" && client.name === "one-app") || (kind === "browser" && client.name === "one-web");
}

/** Whether a call comes from the `one` command on a device of its person's, rather than an assistant or an MCP client. */
async function fromCli(env: Env<"EDGE" | "DEVICES">, ctx: CallContext, device?: Device | null): Promise<boolean> {
  const client = ctx.caller.kind === "person" ? ctx.caller.client : undefined;
  if (client?.name !== "one-cli") return false;
  return !client.web || (device === undefined ? await callingDevice(env, ctx) : device)?.kind === "app";
}

// ---- People ----

export const invite = mutation({
  description:
    "Makes a link someone new joins the network by, which you send them however you like: nothing is sent for you. Their username comes from how they sign in, so you name none. With `email` only the Google account with that email joins by it. With `who`, a link for someone who has joined, as a way back when they've lost every passkey: it ends the one made for them before, only the network's owner makes it, and never for an owner",
  args: {
    type: "object",
    properties: {
      email: { type: "string", description: "The email of the only Google account that may join by the link" },
      who: { type: "string", description: "Someone who has joined, to get back in: users/<name>" },
    },
  },
  returns: {
    type: "object",
    properties: { link: { type: "string", description: "Where they join, within a week. It's shown once, so pass it on now" } },
    required: ["link"],
  },
  // Someone new gets a link nobody names them in. Whoever joins by a link for a user is that user, so someone who has
  // joined is invited again only by the network's owner, and an owner never: the edge knows who has joined, and is
  // told whether this may be that (`again`).
  handler: async (args, env: Env<"EDGE" | "BLOBS" | "APPS">, ctx) => {
    await invites(env);
    if (args.who === undefined) return { link: (await ask<{ link: string }>(env, { ask: "invite", email: args.email ?? null })).link };
    if (!new RegExp(USER).test(args.who)) throw new RefusedError("Someone who has joined is users/<name>.");
    const owning = await owners(env);
    const again = (await ctx.owns("network")) && !owning.includes(args.who as User);
    return { link: (await ask<{ link: string }>(env, proven({ ask: "invite", who: args.who.slice("users/".length), again }, ctx))).link };
  },
});

export const cancel_invite = mutation({
  description: "Ends a link made for someone new, which nobody has joined by yet",
  args: { type: "object", properties: { id: { type: "string", description: "The invitation, as `everyone` says" } }, required: ["id"] },
  returns: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  handler: async (args, env: Env<"EDGE" | "BLOBS">) => {
    await invites(env);
    await ask(env, { ask: "cancel_invite", id: args.id });
    return { id: args.id };
  },
});

export const everyone = query({
  description:
    "Lists everyone in the network and everyone invited to it: the name each goes by, and whether they've joined, and the links made for someone new that nobody has joined by yet",
  args: none,
  returns: {
    type: "object",
    properties: {
      people: {
        type: "array",
        items: {
          type: "object",
          properties: {
            who: { type: "string", description: "users/<name>" },
            called: { type: ["string", "null"], description: "The name they go by" },
            email: { type: ["string", "null"] },
            joined: { type: "boolean", description: "Whether they've joined, or are only invited" },
            first_owner: { type: "boolean", description: "Whether they're the network's first owner, who stays an owner" },
            picture: pictureSource,
          },
          required: ["who", "called", "email", "joined", "first_owner", "picture"],
        },
      },
      invitations: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            email: { type: ["string", "null"], description: "The Google account it's only for" },
            expires: { type: "string", description: "When it ends, as ISO 8601" },
          },
          required: ["id", "email", "expires"],
        },
      },
    },
    required: ["people", "invitations"],
  },
  handler: async (_args, env: Env<"EDGE" | "BLOBS" | "USERS">, ctx) => {
    refuseOutsiders(ctx, "Only a member of the network sees who's in it.");
    const [first, { people, invitations }] = await Promise.all([
      env.USERS.firstOwner(),
      ask<{ people: { who: string; called: string | null; email: string | null; joined: boolean }[]; invitations: { id: string; email: string | null; expires: string }[] }>(env, { ask: "everyone" }),
    ]);
    const pictures = await kept(env, people.map(({ who }) => who));
    return { people: people.map((one) => ({ ...one, first_owner: one.who === first, picture: source(pictures.get(one.who)) })), invitations };
  },
});

// Whoever invites says who joins with no invitation, and any member sees it.
export const domains = query({
  description:
    "Says which Google Workspace domains' people join the network by signing in with Google, with no invitation (`set_domains`). Everyone else joins by an invitation",
  args: none,
  returns: domainsSchema,
  handler: async (_args, env: Env<"EDGE">, ctx) => {
    refuseOutsiders(ctx, "Only a member of the network sees who joins it.");
    return { domains: (await ask<{ domains: string[] }>(env, { ask: "domains" })).domains };
  },
});

export const set_domains = mutation({
  description:
    "Makes these the Google Workspace domains whose people join the network by signing in with Google, with no invitation. Google signs people in only where the network's edge has a Google client",
  args: {
    type: "object",
    properties: { domains: { type: "array", items: { type: "string" }, description: "Its domains, like example.org: none lets nobody in this way" } },
    required: ["domains"],
  },
  returns: domainsSchema,
  changes: ["domains"],
  handler: async (args, env: Env<"EDGE" | "BLOBS">) => {
    await invites(env);
    return { domains: (await ask<{ domains: string[] }>(env, { ask: "domains", domains: args.domains })).domains };
  },
});

/** The network's name, icon and logo, and its own apps, as the edge keeps them, with `given` set first. */
async function networkSays(env: Env<"EDGE">, given: JsonObject) {
  const { name, icon, logo, mark, android_package, apple_app, sleep_after } = await ask<Record<string, JsonValue>>(env, { ...given, ask: "network" });
  return { name: name ?? null, icon: icon ?? null, logo, mark, android_package, apple_app, sleep_after: sleep_after ?? null };
}

// Whoever invites names the network, and any member sees what it's called.
export const network = query({
  description:
    "Says the network's name, icon and logo, as its sign-in page and its web app show them and as its own apps are finished with, its own iPhone app's ID and Android app's package name, which its passkeys and links are trusted to, and how long its Cloudflare server stays on once nobody uses it (`set_network`). Without them, it's the One App's",
  args: none,
  returns: networkSchema,
  handler: async (_args, env: Env<"EDGE">, ctx) => {
    refuseOutsiders(ctx, "Only a member of the network sees what it's called.");
    return networkSays(env, {});
  },
});

export const set_network = mutation({
  description:
    "Sets the network's name, icon and logo, its own iPhone app's ID or its Android app's package name, or how long its Cloudflare server stays on once nobody uses it, each that's given, as `network` says them. Its icon is on a tile of its own, as a Home Screen, a tab and its apps show it; its logo is its mark alone, as its sign-in page draws it, one for a light page and one for a dark (either alone shows on both)",
  args: {
    type: "object",
    properties: {
      name: { type: ["string", "null"], description: "Its name, like the PTC App: null for the One App's" },
      icon: { type: ["string", "null"], description: "Its icon, a square PNG up to 1 MB, as base64: null for the One App's" },
      logo: {
        type: ["object", "null"],
        description: "Its logo, each a square PNG up to 1 MB, as base64: null for the One App's",
        properties: {
          light: { type: "string", description: "Its mark as a light page shows it" },
          dark: { type: "string", description: "Its mark as a dark page shows it" },
        },
      },
      android_package: { type: ["string", "null"], description: "Its own Android app's package name, like app.ptc.android (`tooling/android-apk`): null for none" },
      apple_app: {
        type: ["string", "null"],
        description: "Its own iPhone app's ID, its team and bundle identifier, like X96JC3HCV7.au.org.powertochange.ptc.pilot (`tooling/testflight`): null for none",
      },
      sleep_after: {
        type: ["integer", "null"],
        minimum: 1,
        description: "How many minutes its Cloudflare server, which runs while none of its other servers is on, stays on once nobody uses it: longer and a person coming back finds it on, shorter and it costs less. Null for 5",
      },
    },
  },
  returns: networkSchema,
  changes: ["network", "pictures"],
  handler: async (args, env: Env<"EDGE" | "BLOBS">) => {
    await invites(env);
    return networkSays(env, args as JsonObject);
  },
});

// Whoever invites takes out, and nobody takes themselves out. Only an owner takes out an owner, as only a super admin
// removes another in Google Workspace.
export const remove_person = mutation({
  description: "Takes someone out of the network: their devices, assistants and passkeys stop working, and what they made stays",
  args: {
    type: "object",
    properties: { who: { type: "string", description: "Who: users/<name>" } },
    required: ["who"],
  },
  returns: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
  handler: async (args, env: Env<"EDGE" | "BLOBS" | "APPS">, ctx) => {
    await invites(env);
    if (!new RegExp(USER).test(args.who)) throw new RefusedError("Who is users/<name>.");
    if (args.who === asking(ctx)) throw new RefusedError("You can't take yourself out of the network.");
    if ((await owners(env)).includes(args.who as User) && !(await ctx.owns("network"))) throw new RefusedError("Only the network's owners take out one of its owners.");
    await ask(env, proven({ ask: "remove_person", who: args.who }, ctx));
    await env.APPS.call("permissions", "forget", { who: args.who });
    return { who: args.who };
  },
});

// Leaving still takes someone out: Google, which proved they were the organisation's as they joined, is asked every
// day whether that still stands (the edge's `google_check`), and the network's owners are told of whoever it refuses.
async function checkGoogle(env: Env<"EDGE" | "APPS">) {
  type Named = { who: User; called: string };
  const { checked, removed, kept: refused, unknown } = await ask<{ checked: number; removed: Named[]; kept: Named[]; unknown: number }>(env, { ask: "google_check" });
  for (const { who } of removed) await env.APPS.call("permissions", "forget", { who });
  const to = await owners(env);
  const tell = (title: string, text: string, owner: User) => env.APPS.call("notifications", "send", { title, text, to: owner, section: "people" });
  for (const { called } of removed)
    for (const owner of to) await tell(`${called} was taken out of the network`, "Google says their account was suspended or deleted, or left your organisation.", owner);
  for (const { called, who } of refused)
    for (const owner of to)
      if (owner !== who) await tell(`Google refused ${called}'s account`, "They're an owner, so they're still in. Take them out in People & Groups if they've left.", owner);
  return { checked, removed: removed.map(({ who }) => who), kept: refused.map(({ who }) => who), unknown };
}

export const check_google = mutation({
  description:
    "Asks Google, as it does every day, about each person who joined with their Google account, by the refresh token they gave then: one whose account Google refuses (suspended, deleted, or out of the Workspace domain they joined by) is taken out of the network, as `remove_person` does, and its owners are told. Google not answering is never taken as a refusal. An owner is never taken out this way: the other owners are told instead",
  args: none,
  returns: {
    type: "object",
    properties: {
      checked: { type: "integer", description: "How many people Google was asked about" },
      removed: { type: "array", items: { type: "string" }, description: "Who was taken out, users/<name>" },
      kept: { type: "array", items: { type: "string" }, description: "Owners Google refused, who weren't taken out" },
      unknown: { type: "integer", description: "How many Google didn't answer for, asked again tomorrow" },
    },
    required: ["checked", "removed", "kept", "unknown"],
  },
  handler: async (_args, env: Env<"EDGE" | "APPS">, ctx) => {
    if (!(await ctx.owns("network"))) throw new RefusedError("Only the network's owners ask Google about who's in it.");
    return checkGoogle(env);
  },
});

export const daily_google_check = schedule({
  cron: "17 3 * * *",
  description: "Asks Google about each person who joined with their Google account, as `check_google` does.",
  handler: async (env: Env<"EDGE" | "APPS">) => {
    await checkGoogle(env);
  },
});

export const people = query({
  description: "Says who people in the network are: the name each goes by, and their email where signing in has one",
  args: {
    type: "object",
    properties: {
      users: {
        type: "array",
        items: { type: "string", pattern: USER },
        description: "Who: users/<name>. You, if left out",
      },
    },
  },
  returns: {
    type: "object",
    properties: {
      people: {
        type: "array",
        items: {
          type: "object",
          properties: {
            who: { type: "string", description: "users/<name>" },
            called: { type: ["string", "null"], description: "The name they go by" },
            email: { type: ["string", "null"], description: "Their email, where signing in has one" },
            picture: pictureSource,
          },
          required: ["who", "called", "email", "picture"],
        },
      },
    },
    required: ["people"],
  },
  // Whoever may see who's in the network sees who each of them is. Everyone sees who they are themselves, and a
  // scheduled job, which nobody asks, sees who it runs for. A call that runs for the network or a group, with nobody
  // asking, has no one of its own: it names whom it wants.
  handler: async (args, env: Env<"BLOBS">, ctx) => {
    const who = asking(ctx);
    const users = args.users ?? (who?.startsWith("users/") ? [who] : null);
    if (!users) throw new RefusedError("This is a person's to ask: name the `users` you want, as no person is asking.");
    if (users.some((user) => user !== who)) refuseOutsiders(ctx, "Only a member of the network sees who's in it.");
    const pictures = await kept(env, users);
    return {
      people: await Promise.all(users.map(async (user) => ({ who: user, ...(await stored(env, user as User)), picture: source(pictures.get(user)) }))),
    };
  },
});

export const pictures = query({
  description:
    "Gives the pictures people and the network are shown by, each a small square JPEG as a `data:` address, or null where there is none: a person's own, or the one Google has for them. A group has none: it's drawn with its members' faces, up to four people in it, those with a picture first, whose pictures come too. An app draws them with the UI library's `Avatar`",
  args: {
    type: "object",
    properties: { subjects: { type: "array", items: { type: "string" }, maxItems: 100, description: "Whose: users/<name>, network or groups/<name>" } },
    required: ["subjects"],
  },
  returns: {
    type: "object",
    properties: {
      pictures: { type: "object", additionalProperties: { type: ["string", "null"] }, description: "Each subject's picture, by the subject, and each member's in `members`" },
      members: {
        type: "object",
        additionalProperties: { type: "array", items: { type: "string" }, maxItems: 4 },
        description: "Each group's members it's drawn with, users/<name>, by the group: none for a group you aren't in, as you don't see who is",
      },
    },
    required: ["pictures", "members"],
  },
  handler: async (args, env: Env<"APPS" | "BLOBS">, ctx) => {
    const me = ctx.caller.kind === "person" ? ctx.caller.user : null;
    if (args.subjects.some((subject) => subject !== me)) refuseOutsiders(ctx, "Only a member of the network sees who's in it.");
    // The people in each group asked about that you're in too, as Permissions has them.
    const groups = args.subjects.filter((subject) => subject.startsWith("groups/"));
    const inGroups = new Map<string, string[]>();
    if (groups.length) {
      const { groups: mine } = await env.APPS.call<{ groups: { group: string; members: string[] }[] }>("permissions", "groups", {});
      for (const { group, members } of mine) if (groups.includes(group)) inGroups.set(group, members.filter(isPerson).sort());
    }
    const found = await kept(env, [...new Set([...args.subjects, ...[...inGroups.values()].flat()])]);
    const members = Object.fromEntries([...inGroups].map(([group, people]) => [group, [...people].sort((a, b) => Number(!found.has(a)) - Number(!found.has(b))).slice(0, 4)]));
    const shown = [...new Set([...args.subjects, ...Object.values(members).flat()])];
    return { pictures: Object.fromEntries(shown.map((subject) => [subject, found.get(subject)?.data ?? null])), members };
  },
});

/** Bytes as base64, a chunk at a time, as a picture up to 10 MB is too big for one `String.fromCharCode`. */
function base64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

// Anyone sets their own. It was sent to the bucket by itself (an upload), and the edge makes it square and small.
export const picture = mutation({
  description:
    "Sets the picture you go by in the network, or without `upload` takes it away, which leaves your Google picture where signing in with Google gave one, and your initials where not. It's made square and small, from its middle",
  args: {
    type: "object",
    properties: {
      upload: {
        type: "string",
        format: "upload",
        description: "A picture of any size up to 10 MB: its name, as the upload tool answers once it's sent (the command's --upload-from does both)",
      },
    },
  },
  returns: {
    type: "object",
    properties: { picture: { ...pictureSource, description: "Whose picture you're shown by now" } },
    required: ["picture"],
  },
  changes: ["people", "everyone", "pictures"],
  handler: async (args, env: Env<"EDGE" | "BLOBS">, ctx) => {
    const who = person(ctx);
    let image: string | null = null;
    if (args.upload !== undefined) {
      const blob = await env.BLOBS.get(args.upload);
      if (!blob)
        throw new RefusedError(
          `Nothing was uploaded as ${args.upload}: send the picture to the link the upload tool gives (the command's --upload-from does it) and give the name it answers.`,
        );
      image = base64(new Uint8Array(await blob.arrayBuffer()));
    }
    await ask(env, { ask: "picture", who, image });
    if (args.upload !== undefined) await env.BLOBS.delete(args.upload);
    return { picture: source((await kept(env, [who])).get(who)) };
  },
});

export const name = mutation({
  description: "Changes the name you go by in the network",
  args: { type: "object", properties: { called: { type: "string", minLength: 1, description: "Your name, as people know you" } }, required: ["called"] },
  returns: { type: "object", properties: { called: { type: "string" } }, required: ["called"] },
  changes: ["people", "everyone"],
  handler: async (args, env: Env<"EDGE">, ctx) => ({ called: (await ask<{ called: string }>(env, { ask: "called", who: person(ctx), called: args.called })).called }),
});

// Anyone changes their own, and the network's owners anyone's. The edge says whether the name is free, as it keeps who
// had which; a group's or an app's name is taken too, as `alice/notes` names a repo of either. The edge is asked first,
// everything is moved (`env.USERS.rename`), and then the edge renames them, so they sign in as the name everything's
// under. Once it's moved they're renamed: an app that didn't hear of it is said, not thrown.
export const username = mutation({
  description:
    "Changes your username, which your addresses are under (`users/<username>`, `/git-repos/<username>/notes`), or with `who`, someone else's, which only the network's owners do. Everything of theirs moves with it, and their old addresses, sharing links, webhooks and git remotes lead to the new one, as GitHub's old usernames do: nobody else is given an old one. It takes as long as there is of theirs to move, saying each stage, and is done once they're renamed: an app that didn't hear of it is under `unheard`, which it then finds the new name for itself. People see each other by name and email, so change it only when asked",
  args: {
    type: "object",
    properties: {
      username: { type: "string", description: "Lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit, as jane.doe" },
      who: { type: "string", description: "Whose: users/<name>. You, if left out" },
    },
    required: ["username"],
  },
  returns: {
    type: "object",
    properties: {
      who: { type: "string", description: "Who they are now: users/<username>" },
      unheard: {
        type: "array",
        description: "The apps that didn't rename them in what they keep, and why: done, but with these still under the old name",
        items: { type: "object", properties: { app: { type: "string" }, why: { type: "string" } }, required: ["app", "why"] },
      },
    },
    required: ["who", "unheard"],
  },
  taskSupport: "optional",
  handler: async (args, env: Env<"EDGE" | "USERS">, ctx) => {
    const me = person(ctx);
    const old = (args.who ?? me) as User;
    const renamed = `users/${args.username}` as User;
    if (old !== me && !(await ctx.owns("network"))) throw new RefusedError("Only the network's owners change someone else's username.");
    if (!USERNAME.test(args.username))
      throw new RefusedError("A username is lowercase letters, digits, dots and hyphens, starting and ending with a letter or a digit");
    if (old === renamed) return { who: renamed, unheard: [] };
    ctx.progress(`Checking that ${args.username} is free`);
    await ask(env, { ask: "rename", who: old, to: args.username, check: true });
    const { unheard } = await env.USERS.rename(old, renamed);
    ctx.progress(`Signing ${renamed} in under the new name`);
    await ask(env, proven({ ask: "rename", who: old, to: args.username }, ctx));
    return { who: renamed, unheard };
  },
});

// ---- Devices ----

export const waiting = query({
  description: "Lists the devices this person scanned the code of and hasn't let in or turned away, each with the `link` that opens Let In",
  args: none,
  returns: {
    type: "object",
    properties: {
      waiting: {
        type: "array",
        items: {
          type: "object",
          properties: {
            device: { type: "string", description: "Its key" },
            name: { type: "string", description: "What it calls itself" },
            command: { type: ["string", "null"], description: "The command that ran it, if a terminal did" },
            link: { type: "string", description: "Where Let In opens" },
          },
          required: ["device", "name", "command", "link"],
        },
      },
    },
    required: ["waiting"],
  },
  handler: async (_args, env: Env<"EDGE" | "NETWORK">, ctx) => {
    const { mine } = await ask<{ mine: { device: string; name: string; command: string | null; code: string }[] }>(env, { ask: "waiting", who: person(ctx) });
    return { waiting: mine.map(({ code: shown, ...device }) => ({ ...device, link: `${address(env)}/settings/sign-in/devices?let_in=${shown}` })) };
  },
});

// The link makes a passkey of theirs for whoever opens it, so it's shown only on their own screen, which opens it.
// Anything else that asks, an assistant or `one`, has them notified, and Sign In & Security makes it there.
export const add_passkey = mutation({
  description:
    "Lets you make another passkey, in a browser, within a quarter of an hour. Whoever opens its link makes a passkey of yours, so the link goes only to your own screen: an assistant's call notifies you instead",
  args: none,
  returns: {
    type: "object",
    properties: {
      link: { type: "string", description: "Where to make it, given only to the app or web client on your own device" },
      message: { type: "string", description: "What to tell your person, when you were given no link" },
    },
  },
  handler: async (_args, env: Env<"EDGE" | "DEVICES" | "APPS">, ctx) => {
    const who = person(ctx);
    const device = await callingDevice(env, ctx);
    if (await onScreen(env, ctx, device))
      // The device that asks lets the passkey made by its link unlock the key itself, where it holds it (`from`).
      return { link: (await ask<{ link: string }>(env, proven({ ask: "passkey", who, device: device?.id ?? null }, ctx))).link };
    await env.APPS.call("notifications", "send", {
      title: "Add a passkey",
      text: "Open Sign In & Security and tap Add Passkey.",
      to: who,
      app: "sign-in",
      section: "passkeys",
    });
    return { message: "Your person was notified: Sign In & Security, on a device of theirs, makes it. The link is shown only there." };
  },
});

export const encrypt_for_passkeys = mutation({
  description:
    "Lets a passkey unlock your key on a new device, once your person has said it may: from a device that holds the key, encrypts it to that passkey's key, which its PRF output derives and it says as it's used to sign in. Whoever uses the passkey has your key from then on, so ask them first, naming it and when it was added",
  args: {
    type: "object",
    properties: {
      passkey: { type: "string", description: "The passkey your person allowed, by its id as `devices` lists it" },
      code: { type: "string", description: "Its code as `devices` lists it, which your person checked is the one the sign-in page showed them" },
      keys: { type: "string", format: "passkey-keys", description: "Your key, encrypted to that passkey, which this device fills in" },
    },
    required: ["passkey"],
  },
  returns: {
    type: "object",
    properties: { passkeys: { type: "integer", description: "1 once it unlocks your key, 0 if it couldn't" } },
    required: ["passkeys"],
  },
  changes: ["devices"],
  handler: async (args, env: Env<"EDGE">, ctx) => {
    if (args.keys === undefined)
      throw new RefusedError("A device that holds your key encrypts it to a passkey your person allowed: in Sign In & Security there, or with `one` on it.");
    let keys: unknown;
    try {
      keys = JSON.parse(args.keys);
    } catch {
      keys = null;
    }
    if (typeof keys !== "object" || keys === null || Array.isArray(keys))
      throw new RefusedError("That isn't your key encrypted to your passkey. A device that holds it fills it in.");
    const asked = proven({ ask: "encrypt_for_passkeys", who: person(ctx), passkey: args.passkey, keys: keys as JsonObject }, ctx);
    return { passkeys: (await ask<{ passkeys: number }>(env, asked)).passkeys };
  },
});

export const passkey_request = mutation({
  description:
    "Makes one of the sign-in page's requests of a passkey, for this device's own passkey sheet, which a phone's app has where it has no browser: the WebAuthn options to use or make one with, what the sheet answered, and what the passkey then lets happen (`path`, under the network's `/sign-in/auth`). The app's own Unlock with Passkey and Add Passkey make them, with the cookies the last one gave back, as a browser would. They give it as `request`, which the device encrypts to the network's edge, and the edge answers encrypted with the key it gives, so the server that passes them on can't read or change them; as an app did before, as `path`, `body` and `cookie`",
  args: {
    type: "object",
    properties: {
      request: {
        type: "string",
        format: "edge",
        description:
          "`{path, body, cookie, reply}` as JSON, which the device encrypts to the network's edge: these three, and `reply`, the AES-256 key, in base64, the answer is encrypted with",
      },
      path: { type: "string", description: "The request's path under `/sign-in/auth`, as `/passkey/verify-authentication`" },
      body: { type: "object", description: "What it sends: a GET's query, or a POST's JSON" },
      cookie: { type: "string", description: "The cookies the last request gave back, as a `Cookie` header has them" },
    },
  },
  returns: {
    type: "object",
    properties: {
      sealed: { type: "string", description: "For `request`: `{status, body, cookie}` as JSON, encrypted with its `reply`: a 12-byte nonce, then AES-256-GCM's" },
      status: { type: "integer", description: "The HTTP status it answered" },
      body: { anyOf: [{ type: "object" }, { type: "null" }], description: "What it answered, as JSON" },
      cookie: { type: "string", description: "The cookies to send with the next one" },
    },
  },
  handler: async (args, env: Env<"EDGE" | "DEVICES">, ctx) => {
    if (!(await onScreen(env, ctx))) throw new RefusedError("A passkey is used on its person's own screen, by their app's passkey sheet.");
    const who = person(ctx);
    if (args.request !== undefined) return ask(env, { ask: "passkey_request", who, request: args.request });
    return ask(env, { ask: "passkey_request", who, path: args.path ?? null, body: args.body ?? {}, cookie: args.cookie ?? "" });
  },
});

export const unlock_with_passkey = query({
  description:
    "Makes a link where a passkey of yours that unlocks your key hands it on, in a browser: to a device of yours that's asking for it, and to the servers waiting for it, yours or those of a group or the network you own (`scope`), whose key yours opens. A passkey that hasn't said yet says the key it unlocks with there, which a device that holds yours encrypts it to once you allow it (`encrypt_for_passkeys`). Open it, don't pass it on.",
  args: {
    type: "object",
    properties: {
      device: { type: "string", description: "The device's key, as `encryption_key` lists it asking" },
      scope: { type: "string", description: "A group or the network you own" },
    },
  },
  returns: { type: "object", properties: { link: { type: "string" } }, required: ["link"] },
  handler: (args, env: Env<"NETWORK">) => {
    const device = args.device ?? "";
    if (!/^([0-9a-f]{64})?$/.test(device)) throw new RefusedError("A device is named by its key.");
    if (args.scope !== undefined && !/^(network|groups\/[a-z0-9-]+)$/.test(args.scope)) throw new RefusedError("A scope is a group or the network you own.");
    return { link: `${address(env)}/sign-in/#unlock=${device}${args.scope !== undefined ? `&scope=${args.scope}` : ""}` };
  },
});

export const devices = query({
  description: "Lists your devices, assistants and browsers, and your passkeys",
  args: none,
  returns: {
    type: "object",
    properties: {
      devices: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "What remove_device takes" },
            kind: { type: "string", description: "app, assistant or browser" },
            name: { type: "string" },
            command: {
              type: ["string", "null"],
              description: "The command a person types to run the program that was let in, if it's run from a terminal (`ptc`): a CLI, not the app",
            },
            target: {
              type: "string",
              description: "The kind of machine an app that has connected runs on, as `builds` names them (`macos-aarch64`, `windows-x86_64`, `ios-aarch64`)",
            },
            added: { type: "string", description: "When, ISO 8601" },
            from: {
              type: ["string", "null"],
              description:
                "For a browser a code signed in, the id of the device that let it in, an app's key or a browser's id, as listed here (`phone_code`, `scanned`)",
            },
            connected: { type: "boolean", description: "Whether an app is connected now" },
            last_seen: { type: "string", description: "When an app that isn't connected was last, or a browser was last used, ISO 8601" },
          },
          required: ["id", "kind", "name", "added"],
        },
      },
      passkeys: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "What remove_passkey takes" },
            name: { type: "string" },
            added: { type: "string", description: "When, ISO 8601" },
            credential: { type: "string", description: "Its WebAuthn credential ID" },
            prf_key: {
              type: ["string", "null"],
              description:
                "The key its PRF output derives, which your key is encrypted to so it unlocks it on a new device: empty if it has no PRF, null until it's next used",
            },
            unlocks: { type: "boolean", description: "Whether it unlocks your key on a new device" },
            from: {
              type: ["string", "null"],
              description: "The device whose Add Passkey made it: where that device holds your key, it lets it unlock with no code to check",
            },
            code: {
              type: ["string", "null"],
              description: "Its key's code, which the sign-in page showed as it was used: its person checks they're the same before it's allowed",
            },
          },
          required: ["id", "name", "added", "credential", "prf_key", "unlocks"],
        },
      },
    },
    required: ["devices", "passkeys"],
  },
  handler: (_args, env: Env<"EDGE" | "DEVICES">, ctx) => listDevices(env, person(ctx)),
});

export const approve = mutation({
  description: "Approves a device as yours by the code it shows, which your person passed on from it",
  args: codeArgs,
  returns: {
    type: "object",
    properties: { approved: { type: "string", description: "The device's name, which is yours now" } },
    required: ["approved"],
  },
  changes: ["devices", "waiting"],
  handler: async (args, env: Env<"EDGE" | "DEVICES">, ctx) => {
    const device = await callingDevice(env, ctx);
    const asked = proven({ ask: "approve", who: person(ctx), code: args.code, device: device?.id ?? null }, ctx);
    return { approved: (await ask<{ approved: string }>(env, asked)).approved };
  },
});

export const scanned = mutation({
  description:
    "Says what a new device is, by the code it shows, which a device of yours scanned (a link with `let_in`): what it calls itself, whether it's a browser or an app, roughly where it asked from and when, which your person checks before Let In (`approve`) or Not Me (`deny`). It's yours to answer from then on, and its screen says it was scanned. Not from a browser a code signed in, which lets nothing in",
  args: codeArgs,
  returns: {
    type: "object",
    properties: {
      code: { type: "string" },
      name: { type: "string", description: "What it calls itself: Chrome on Windows, Andre's iPhone" },
      kind: { type: "string", enum: ["browser", "app"], description: "A browser is signed in; an app is one of your devices, which can hold your key" },
      key: { type: ["string", "null"], description: "An app's key, as its code was asked for with it" },
      x_wing: { type: ["string", "null"], description: "The X-Wing key an app published with its code, signed by its key, which your key is encrypted to" },
      where: { type: ["string", "null"], description: "Roughly where it asked from: Brisbane, Queensland" },
      asked: { type: "string", description: "When it asked, as an ISO 8601 time" },
    },
    required: ["code", "name", "kind", "key", "x_wing", "where", "asked"],
  },
  changes: ["waiting"],
  handler: async (args, env: Env<"EDGE" | "DEVICES">, ctx) => {
    const device = await callingDevice(env, ctx);
    if (!device) throw new RefusedError("A code is scanned by a device of yours: an app, or a browser you signed in with a passkey or Google.");
    const { code: shown, name: called, kind, key, x_wing, where, asked } = await ask<Record<string, JsonValue>>(
      env,
      proven({ ask: "scanned", who: person(ctx), code: args.code, device: device.id }, ctx),
    );
    return { code: shown, name: called, kind, key, x_wing, where, asked };
  },
});

export const deny = mutation({
  description: "Not Me: says no to a new device whose code your person scanned and didn't ask for. Its screen says it wasn't let in",
  args: codeArgs,
  returns: { type: "object", properties: { denied: { type: "string", description: "The device's name" } }, required: ["denied"] },
  changes: ["waiting"],
  handler: async (args, env: Env<"EDGE">, ctx) => ({ denied: (await ask<{ denied: string }>(env, { ask: "deny", who: person(ctx), code: args.code })).denied }),
});

export const browser = mutation({
  description:
    "Signs a browser in as you with no passkey, on a network being built: a new session's cookies, as Playwright's storage state has them (`storageState`), which a test browser loads to open the network signed in",
  args: none,
  returns: {
    type: "object",
    properties: { cookies: { type: "array", items: { type: "object" } }, origins: { type: "array", items: { type: "object" } } },
    required: ["cookies", "origins"],
  },
  handler: (_args, env: Env<"EDGE">, ctx) => ask<{ cookies: JsonObject[]; origins: JsonValue[] }>(env, proven({ ask: "browser", who: person(ctx) }, ctx)),
});

export const phone_code = mutation({
  description:
    "Makes a link that signs another device's browser in as you with no passkey, as a QR code shows it (Add a Device): good once and for two minutes, and only from a device of yours, an app or a browser you signed in with a passkey or Google. That browser is then one of yours in `devices` (`from` says which device's code signed it in), signed out with `remove_device`. It reaches what you do, but lets no other device in, and holds no key, so the Vault stays locked on it",
  args: none,
  returns: {
    type: "object",
    properties: {
      link: { type: "string", description: "What the phone opens" },
      expires_in: { type: "integer", description: "How long the link lasts, in seconds" },
    },
    required: ["link", "expires_in"],
  },
  handler: async (_args, env: Env<"EDGE" | "DEVICES">, ctx) => {
    const device = await callingDevice(env, ctx);
    if (device?.kind !== "app" && device?.kind !== "browser")
      throw new RefusedError("A code that signs another device in is shown by a device of yours: an app, or a browser you're signed in on.");
    const { link, expires_in } = await ask<{ link: string; expires_in: number }>(env, proven({ ask: "phone_code", who: person(ctx), device: device.id }, ctx));
    return { link, expires_in };
  },
});

export const remove_device = mutation({
  description: "Removes one of your devices, assistants or browsers. It's signed out from then on",
  args: { type: "object", properties: { device: { type: "string", description: "The device's id, as `devices` lists it" } }, required: ["device"] },
  returns: { type: "object", properties: { removed: { type: "string", description: "Its name" } }, required: ["removed"] },
  changes: ["devices"],
  handler: async (args, env: Env<"EDGE" | "EVENTS">, ctx) => {
    const who = person(ctx);
    const { removed, device } = await ask<{ removed: string; device: string }>(env, { ask: "remove_device", who, device: args.device });
    await env.EVENTS.emit("device_removed", { device, who });
    return { removed };
  },
});

export const grant = mutation({
  description:
    'Lets the network\'s servers ask one of your devices for one of its own tools while nobody asks, as a scheduled job does: `tool` as the network names it (load_now), with each of `arguments` as it says, whatever else it\'s asked with; or, with vault_use and {"item": <its artifact>}, use a Vault item\'s secrets (the Vault asks for it on the item). Anything else they ask a device for is done only for what you asked from a device of yours, which it checks. Only from a device of yours, never for an assistant or a server; `devices` lists them under `grants`, and `revoke_grant` ends one',
  args: {
    type: "object",
    properties: {
      device: { type: "string", description: "The device's id, as `devices` lists it. The one asking if left out" },
      tool: { type: "string", description: "The device's tool, as the network names it, like load_now, or vault_use for a Vault item" },
      arguments: { type: "object", description: 'What it\'s asked with that the grant holds it to, like {"command": "pmset -g"}, or {} for nothing' },
      name: { type: "string", description: 'What it\'s called where you see it, like "Server Load reads my Mac"' },
    },
    required: ["tool", "arguments"],
  },
  returns: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id", "name"] },
  changes: ["devices"],
  handler: async (args, env: Env<"EDGE">, ctx) => {
    const asked = { ask: "grant", who: person(ctx), tool: args.tool, arguments: args.arguments, ...(args.device !== undefined && { device: args.device }), ...(args.name !== undefined && { name: args.name }) };
    const { id, name: called } = await ask<{ id: string; name: string }>(env, proven(asked, ctx));
    return { id, name: called };
  },
});

export const revoke_grant = mutation({
  description: "Ends one of your grants: the network's servers no longer ask your device for it while nobody asks",
  args: { type: "object", properties: { id: { type: "string", description: "The grant's id, as `devices` lists it under `grants`" } }, required: ["id"] },
  returns: { type: "object", properties: { revoked: { type: "boolean" } }, required: ["revoked"] },
  changes: ["devices"],
  handler: async (args, env: Env<"EDGE">, ctx) => ({ revoked: (await ask<{ revoked: boolean }>(env, { ask: "revoke_grant", who: person(ctx), id: args.id })).revoked }),
});

export const remove_passkey = mutation({
  description: "Removes one of your passkeys",
  args: { type: "object", properties: { passkey: { type: "string", description: "The passkey's id, as `devices` lists it" } }, required: ["passkey"] },
  returns: { type: "object", properties: { removed: { type: "string", description: "Its name" } }, required: ["removed"] },
  changes: ["devices"],
  handler: async (args, env: Env<"EDGE">, ctx) => ({ removed: (await ask<{ removed: string }>(env, { ask: "remove_passkey", who: person(ctx), passkey: args.passkey })).removed }),
});

// ---- For other apps ----

export const calling_device = query({
  internal: true,
  description:
    "The device this call came from, as `devices` lists its person's (`kind` app, assistant or browser), or null for one that's none of theirs; whether it's their own screen (the One App on a device of theirs, or the web client in a browser they signed in), and whether it's the `one` command on a device of theirs. What the Vault and Encryption ask before they show or hand on what's only a person's",
  args: none,
  returns: {
    type: "object",
    properties: {
      device: { anyOf: [{ type: "object" }, { type: "null" }], description: "As `devices` lists it" },
      screen: { type: "boolean" },
      cli: { type: "boolean" },
    },
    required: ["device", "screen", "cli"],
  },
  handler: async (_args, env: Env<"EDGE" | "DEVICES">, ctx) => {
    const device = await callingDevice(env, ctx);
    return { device, screen: await onScreen(env, ctx, device), cli: await fromCli(env, ctx, device) };
  },
});

export const device_name = query({
  internal: true,
  description:
    "What the device whose key is `device` is called where its person let it in, as `devices` lists it for them, or null for one that's nobody's: for an app that shows a person's device to whoever else may use it, by the name its person knows it by",
  args: { type: "object", properties: { device: { type: "string", description: "The device's key" } }, required: ["device"] },
  returns: { type: "object", properties: { name: { type: ["string", "null"] } }, required: ["name"] },
  handler: async (args, env: Env<"EDGE" | "DEVICES">) => {
    const who = await env.DEVICES.owner(args.device);
    if (!who) return { name: null };
    return { name: (await listDevices(env, who)).devices.find(({ id }) => id === args.device)?.name ?? null };
  },
});

// ---- Hooks ----

// Someone renamed: the name they go by and their pictures are theirs by their new name.
export const renamed = onHook({
  hook: "renamed",
  handler: async (about: { who: string; to: string }, env: Env<"BLOBS">) => {
    if (!isPerson(about.who) || !isPerson(about.to)) return null;
    const [old, now] = [about.who.slice("users/".length), about.to.slice("users/".length)];
    const { objects } = await env.BLOBS.list({ prefix: `pictures/${old}/` });
    for (const key of [`people/${old}`, ...objects.map(({ key }) => key)]) {
      const blob = await env.BLOBS.get(key);
      if (!blob) continue;
      const next = key === `people/${old}` ? `people/${now}` : `pictures/${now}/${key.slice(`pictures/${old}/`.length)}`;
      await env.BLOBS.put(next, blob.body, { httpMetadata: blob.httpMetadata ?? {} });
      await env.BLOBS.delete(key);
    }
    return null;
  },
});

// A server that put itself on the network's list, as one given the network's keys does as it first starts, is told to
// the network's owners, who take it off in Devices where it isn't theirs.
export const joined = onHook({
  hook: "joined",
  handler: async (about: { server?: string; for?: string; by?: string }, env: Env<"APPS" | "NETWORK">) => {
    if (about.for !== "network" || !about.server || about.server !== about.by) return null;
    const server = (await env.NETWORK.servers()).find(({ key }) => key === about.server);
    const called = server?.name ?? "A new server";
    for (const to of await owners(env))
      await env.APPS.call("notifications", "send", {
        title: `${called} joined`,
        text: "It runs the network's apps now. Open Devices to remove it, if it isn't yours.",
        to,
        section: "devices",
        critical: true,
      });
    return null;
  },
});

/**
 * How the network's first owner is named where it says who runs it: the name they go by, or the one they're
 * `users/<name>` by, markdown's special characters escaped, since it's written into words that are.
 */
async function ownerName(env: Env<"BLOBS" | "USERS">): Promise<string> {
  const owner = await env.USERS.firstOwner();
  if (!owner) return "the network's owner";
  return ((await stored(env, owner)).called ?? owner.slice("users/".length)).replace(/[\\`*_{}[\]()#+\-.!<>|~&]/g, "\\$&");
}

// What the network's privacy page says of who runs it, and how to ask them.
export const privacy = onHook({
  hook: "privacy.sections",
  handler: async (_about: JsonObject, env: Env<"BLOBS" | "USERS" | "NETWORK">) => {
    const owner = await ownerName(env);
    const host = new URL(address(env)).hostname;
    return [
      { order: 0, text: `${host} is a private network that belongs to ${owner}. Only they and the people they invite use it. It isn't a public service.` },
      { heading: "Who's responsible", order: 1, text: `This network is run by ${owner}, who is responsible for the data kept in it.` },
      {
        heading: "What's kept, and where",
        order: 2,
        text: "What people keep here, and what the network's apps keep for them, is stored in the network's own storage bucket and on its servers, which its owner and its people run.",
      },
      { heading: "Removing access and data", order: 8, text: `- To have anything else deleted, ask ${owner}.` },
      { heading: "Questions", order: 9, text: `Contact ${owner}.` },
    ];
  },
});

// The edge keeps the network's first owner as its owner from then on, as it's asked for their link. Only a network
// with an address has people sign in. One who has joined is given no link to join by again.
export const owner = onHook({
  hook: "owner",
  handler: async (about: { who: string }, env: Env<"EDGE" | "USERS" | "NETWORK">) => {
    if (!env.NETWORK.address || !isPerson(about.who) || (await env.USERS.firstOwner()) !== about.who) return null;
    const name = about.who.slice("users/".length);
    const { link } = await ask<{ link?: string }>(env, { ask: "owner", who: name });
    if (link) console.info(`users/${name} joins at ${link} within a week. It's shown once, so pass it on now.`);
    return null;
  },
});
