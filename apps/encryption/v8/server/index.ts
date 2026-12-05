// Encryption: a kind of artifact whose blobs are encrypted before they're stored, so that whoever runs the bucket can't
// read them, and nor can a server its owner didn't choose.
//
// An encrypted artifact's key is its owner's to give. Their key is made on the network's sign-in page, the first time
// their passkey unlocks it, and kept only encrypted to their passkeys and the devices they let in, here, so no server
// ever holds it. Each artifact's keys are handed by their passkey, or a device of theirs that holds their key, to the
// network's edge alone, encrypted to its key, in the artifact's blob `keys/chosen` (`store`, `chosen.ts`). A server
// holds none: the edge hands the runtime them for one call of the artifact's owner's, or for what they granted.
//
// What a device does is the client's (`apps/encryption/client/native/src/device.rs`), and what each thing is encrypted
// with is `apps/encryption/client/native/src/cipher.rs`, which the runtime runs too, for an encrypted database.
import { defineApp, mutation, onHook, query, RefusedError, schedule, type CallContext, type Env } from "one";
import { chosen, keep, type Choice } from "./chosen.ts";

export const app = defineApp({
  name: "encryption",
  title: "Encryption",
  subtitle: "Data only you can read",
  about: "Encrypts what your apps keep, so whoever stores your network's data can't read it. Your Vault is kept this way.",
  category: "Admin",
  icon: "icon.svg",
  // Nothing looks into it as it runs (`server-debug`): what it's given and keeps are keys, and what they decrypt.
  sensitive: true,
  requires: { "sign-in": "to tell a device that can hold your key, an app's, from a browser or an assistant, which can't" },
  // Whether a device of the app holds your key is a group on its page in Settings.
  settings: [{ in: "device", component: "device", kinds: ["app"] }],
  hooks: [
    {
      name: "artifacts",
      kind: "collect",
      description:
        "The artifacts an app keeps encrypted for whoever it's asked for, by name, so the passkey that first makes their key hands those to the edge too, before the app has used them",
    },
  ],
  // Whose key this is (`users/<name>`, `groups/<name>` or `network`) is the database's subject.
  migrations: [
    `create table key (id integer primary key check (id = 1), "check" text not null, name text)`,
    "create table devices (device text primary key, name text not null, slot text not null)",
    "create table asking (device text primary key, name text not null, x_wing text)",
    "create table owners (who text primary key, slot text not null)",
    "create table encrypted (artifact text primary key)",
  ],
});

type Db = Env<"DB">;
type Look = Env<"DB" | "BLOBS" | "NETWORK">;

const KEY = /^[0-9a-f]{64}$/;
/** Whose an artifact is, by its name: `users/<name>`, `groups/<name>` or `network`. */
const ownerOf = (name: string) => /^((?:users|groups)\/[^/]+|network)(?:\/|$)/.exec(name)?.[1] ?? null;
const actorOf = (ctx: CallContext) => (ctx.caller.kind === "person" ? ctx.caller.user : null);
const whom = (owner: string) => (owner === "network" ? "the network" : owner.split("/").pop()!);
const whose = (owner: string) => `${whom(owner)}'s`;

function subjectOf(ctx: CallContext) {
  if (ctx.subject === null || ctx.subject.startsWith("links/")) throw new RefusedError("A key is a person's, a group's or the network's.");
  return ctx.subject;
}

/**
 * The name the subject's key was made under, which what's sealed with it names (`cipher.rs`), and what an artifact's
 * keys are made from: their name now, unless they were renamed after it was made.
 */
function keyed(env: Db, owner: string) {
  return env.DB.sql.exec<{ name: string | null }>("select name from key").toArray()[0]?.name ?? owner;
}

/** An artifact's name as its keys were made from it: under the name its owner's key was made under. */
function keyedName(env: Db, owner: string, name: string) {
  const was = keyed(env, owner);
  return was === owner ? name : was + name.slice(owner.length);
}

/** An artifact's name now, from the name its keys were made from, which a device says. */
function named(env: Db, owner: string, given: string) {
  const was = keyed(env, owner);
  return given.startsWith(`${was}/`) ? owner + given.slice(was.length) : given;
}

/** The subject's key is theirs alone: nobody asks for a person's. */
function mine(ctx: CallContext) {
  const subject = subjectOf(ctx);
  if (subject.startsWith("users/") && actorOf(ctx) !== subject) throw new RefusedError(`${subject}'s key is theirs alone.`);
  return subject;
}

/**
 * What's encrypted for someone is theirs alone to hand keys for: a person's by that person, and a group's or the
 * network's by an owner of it. No relation lets anyone else, the network's owner included.
 */
async function owner(ctx: CallContext, artifact: string) {
  const subject = subjectOf(ctx);
  if (ownerOf(artifact) !== subject) throw new RefusedError(`${artifact} isn't ${subject}'s`);
  if (subject.startsWith("users/")) {
    if (actorOf(ctx) !== subject) throw new RefusedError(`What's encrypted for ${subject} is theirs alone to hand the keys of.`);
  } else if (!(await ctx.owns(subject))) throw new RefusedError(`Only an owner of ${whom(subject)} hands its keys.`);
  return subject;
}

/**
 * The device a call names, where it can hold a key: any but the one a call through the web came from without an X-Wing
 * key, which is a browser or an assistant, named by a hash of its session or token (`apps/sign-in/edge/auth.ts`): no
 * key anything can be encrypted to, so it holds none. A device that reached its server itself is one of the app's,
 * whose read says no X-Wing key, as only a write does (`core/client/src/rpc.rs`).
 */
function holder(ctx: CallContext, device: string) {
  const browser = ctx.caller.kind === "person" && ctx.caller.client?.web && !ctx.caller.xWing;
  return browser && ctx.caller.device === device ? null : device;
}

// ---- Who holds what ----

const xWing = { type: ["string", "null"], description: "The X-Wing key it published, signed by its own, which what's encrypted to it is encrypted to" } as const;
const server = {
  type: "object",
  properties: { key: { type: "string" }, name: { type: ["string", "null"], description: "What its machine is called" }, x_wing: xWing },
  required: ["key", "name", "x_wing"],
} as const;
const named_ = {
  type: "object",
  properties: { device: { type: "string", description: "The device's key" }, name: { type: "string" } },
  required: ["device", "name"],
} as const;
const asker = { ...named_, properties: { ...named_.properties, x_wing: xWing } } as const;
const access = {
  type: "array",
  description:
    "Each artifact encrypted for you, and which machines hold your key for it: the network's edge, which hands it\nto a server for a call of yours, and none other. Until it holds it, calls of that artifact fail.\n",
  items: {
    type: "object",
    properties: {
      artifact: { type: "string" },
      servers: { type: "array", items: server, description: "The servers that hold it" },
      missing: { type: "array", items: server, description: "Servers that act for you and are waiting for it, which published an X-Wing key to be handed it by" },
      extra: { type: "array", items: server, description: "Servers that hold it and don't act for you" },
      problems: { type: "array", items: { type: "string" }, description: "Each of those, as a person reads it" },
    },
    required: ["artifact", "servers", "missing", "extra", "problems"],
  },
} as const;

type Machine = { key: string; name: string | null; x_wing: string | null };

/** The machines that should hold an artifact's keys, the network's edge alone, and what each of the network's servers is called. */
async function machines(env: Env<"NETWORK">) {
  const [edge, servers] = await Promise.all([env.NETWORK.edge(), env.NETWORK.servers()]);
  const called = new Map(servers.map((one) => [one.key, one.name ?? null]));
  const names = (keys: readonly string[]): Machine[] =>
    keys.map((key) => ({ key, name: called.get(key) ?? (key === edge?.key ? "The network's edge" : null), x_wing: key === edge?.key ? edge.xWing : null }));
  // In a person's words, by what its machine is called, else the start of its key.
  const said = (key: string) => called.get(key) ?? key.slice(0, 8);
  return { holders: edge ? [edge.key] : [], names, said };
}

/** An artifact as it's reached for its `keys/` blobs, which are never encrypted. */
const reach = (env: Env<"BLOBS">, name: string, relation: "viewer" | "owner") => env.BLOBS.open(name, relation);

/**
 * How each artifact encrypted for the subject stands: its epoch, the servers that hold its keys, those that should and
 * don't (`missing`), and those that hold them and shouldn't (`extra`), each with what its machine is called, and each of
 * those as a person reads it (`problems`). An artifact is known once something opened it (`unlocked_on`), and `more`
 * are the ones the apps that keep them name before then (`artifacts`).
 */
async function standings(env: Look, owner: string, more: readonly string[] = []) {
  const listed = env.DB.sql.exec<{ artifact: string }>("select artifact from encrypted").toArray().map((row) => row.artifact);
  const { holders, names, said } = await machines(env);
  return Promise.all(
    [...new Set([...listed, ...more])].map(async (name) => {
      const found = await chosen(await reach(env, name, "viewer"));
      const held = Object.keys(found?.chosen.slots ?? {}).sort();
      const missing = holders.filter((key) => !held.includes(key));
      const extra = held.filter((key) => !holders.includes(key));
      return {
        artifact: keyedName(env, owner, name),
        epoch: found?.chosen.epoch ?? 0,
        servers: names(held),
        missing: names(missing),
        extra: names(extra),
        problems: [
          ...missing.map((key) => `${said(key)} is waiting for ${whose(owner)} key.`),
          ...extra.map((key) => `${said(key)} holds ${whose(owner)} key, which only the network's edge holds now.`),
        ],
      };
    }),
  );
}

/** The artifacts the apps that encrypt for the subject keep encrypted, as each names them (`artifacts`). */
async function encrypted(env: Env<"HOOKS">, owner: string) {
  const parts = await env.HOOKS.collect<string[] | string>("artifacts", {});
  return Object.values(parts).flatMap((names) => [names].flat()).filter((name) => typeof name === "string" && ownerOf(name) === owner);
}

export const key = query({
  description:
    "Says which of your devices are trusted, which want to be, what this device holds of your key, and which servers hold the keys of what's encrypted for you, and which should",
  noStore: true,
  args: { type: "object", properties: { device: { type: "string", format: "device", description: "The device's key. This device's, if left out" } } },
  returns: {
    type: "object",
    properties: {
      owner: { type: "string", description: "Whose key" },
      device: { type: ["string", "null"], description: "The device asked about: none for a browser or an assistant, which can't hold a key" },
      check: { type: ["string", "null"], description: "What tells the key from another, once there's one" },
      slot: { type: ["string", "null"], description: "The key, encrypted to the device asked about, if it holds it" },
      devices: { type: "array", items: named_, description: "The devices that hold it" },
      asking: { type: "array", items: asker, description: "The devices asking to" },
      wrapped: {
        type: ["string", "null"],
        description: "A group's or the network's key, encrypted to your own, which your passkey opens on the sign-in page",
      },
      access,
    },
    required: ["owner", "device", "check", "slot", "devices", "asking", "wrapped", "access"],
  },
  async handler(args, env: Env<"DB" | "BLOBS" | "NETWORK" | "HOOKS">, ctx) {
    const subject = mine(ctx);
    const device = args.device === undefined ? null : holder(ctx, args.device);
    const actor = actorOf(ctx);
    const sql = env.DB.sql;
    const found = sql.exec<{ check: string }>(`select "check" from key`).toArray()[0];
    const slot = device ? (sql.exec<{ slot: string }>("select slot from devices where device = ?", device).toArray()[0]?.slot ?? null) : null;
    // A scheduled call is nobody's, so no key is encrypted to its owner's.
    const wrapped = actor ? (sql.exec<{ slot: string }>("select slot from owners where who = ?", actor).toArray()[0]?.slot ?? null) : null;
    return {
      owner: keyed(env, subject),
      device,
      check: found?.check ?? null,
      slot,
      devices: sql.exec<{ device: string; name: string }>("select device, name from devices order by device").toArray(),
      asking: sql.exec<{ device: string; name: string; x_wing: string | null }>("select device, name, x_wing from asking order by device").toArray(),
      wrapped,
      access: await standings(env, subject, await encrypted(env, subject)),
    };
  },
});

/**
 * What a device needs of an artifact to encrypt for it, for an app's read-only tool to answer (`unlocked_on`): its name
 * as its keys were made, its `epoch`, the machines that open it (`servers`), and the ones that `may` be chosen, which is
 * the network's edge, each with what its machine is called; and its owner's signature of which servers open it, with
 * the public key that signed it, as the device that chose them gave them: a device checks it before it encrypts to
 * them (`device.rs`). It's known from then on, so the passkey that first makes its owner's key hands its keys too.
 */
export const unlocked_on = query({
  internal: true,
  args: { type: "object", properties: { artifact: { type: "string" } }, required: ["artifact"] },
  async handler(args, env: Look, ctx) {
    const subject = subjectOf(ctx);
    if (ownerOf(args.artifact) !== subject) throw new RefusedError(`${args.artifact} isn't ${subject}'s`);
    const [found, { holders, names }] = await Promise.all([reach(env, args.artifact, "viewer").then(chosen), machines(env)]);
    const signed = found ? { signature: found.chosen.signature, signer: found.chosen.signer } : {};
    return {
      artifact: keyedName(env, subject, args.artifact),
      epoch: found?.chosen.epoch ?? 0,
      servers: Object.keys(found?.chosen.slots ?? {}).sort(),
      may: names(holders),
      ...signed,
    };
  },
});

// ---- What the sign-in page and devices hand over ----

/**
 * The first key's check kept is the owner's from then on: what's handed over is kept only if it's that one's.
 */
function checked(env: Db, check: string) {
  env.DB.sql.exec(`insert into key (id, "check") values (1, ?) on conflict do nothing`, check);
  if (env.DB.sql.exec<{ check: string }>(`select "check" from key`).one().check !== check)
    throw new RefusedError("That isn't your key: another was made before it. Use your passkey that unlocks it, or your recovery key.");
}

/** Keeps `slot`, the key `check` says is theirs encrypted to `device`'s key, over the one it had; then the device isn't asking for it. */
function hold(env: Db, device: { key: string; name: string; check: string; slot: string }) {
  if (!KEY.test(device.key)) throw new RefusedError("A device is named by its key.");
  checked(env, device.check);
  env.DB.sql.exec("insert or replace into devices (device, name, slot) values (?, ?, ?)", device.key, device.name, device.slot);
  env.DB.sql.exec("delete from asking where device = ?", device.key);
  return device.key;
}

const base64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Makes the machines that open an artifact the ones its owner's passkey or device handed keys to: `given` is the
 * artifact's keys encrypted to each, with its owner's signature of which. Each one taken off loses its keys. Only
 * whoever the artifact belongs to chooses.
 */
async function choose(env: Env<"DB" | "BLOBS">, ctx: CallContext, given: Record<string, unknown>) {
  const { artifact, epoch, was, slots, signature, signer } = given;
  const valid =
    typeof artifact === "string" &&
    typeof signature === "string" &&
    typeof signer === "string" &&
    Number.isInteger(was) &&
    (epoch === was || epoch === (was as number) + 1) &&
    typeof slots === "object" &&
    slots !== null &&
    !Array.isArray(slots) &&
    Object.entries(slots).every(([machine, slot]) => KEY.test(machine) && typeof slot === "string" && slot.length % 4 === 0 && base64.test(slot));
  if (!valid) throw new RefusedError("That isn't an artifact's keys as the sign-in page encrypts them with your passkey.");
  const name = named(env, subjectOf(ctx), artifact);
  await owner(ctx, name);
  await keep(await reach(env, name, "owner"), given as unknown as Choice);
  env.DB.sql.exec("insert into encrypted (artifact) values (?) on conflict do nothing", name);
  return { artifact: name, servers: Object.keys(slots) };
}

export const store = mutation({
  description:
    "Stores what the network's sign-in page encrypted with your passkey, which nothing else can make: your new key's\ncheck, as it's first made (`check`), your key for a\ndevice of yours (`device`), the keys of what's encrypted for you for the servers that act for you\n(`artifacts`), or a group's or the network's key encrypted to your own (`wrapped`). Only the sign-in page calls it.\n",
  args: {
    type: "object",
    properties: {
      check: { type: "string", description: "What tells your key from another, as it's first made" },
      device: {
        type: "object",
        properties: { key: { type: "string" }, name: { type: "string" }, check: { type: "string" }, slot: { type: "string" } },
        required: ["key", "name", "check", "slot"],
      },
      wrapped: { type: "object", properties: { check: { type: "string" }, slot: { type: "string" } }, required: ["check", "slot"] },
      artifacts: { type: "array", items: { type: "object" } },
    },
  },
  returns: {
    type: "object",
    properties: {
      device: { type: ["string", "null"] },
      wrapped: { type: "boolean" },
      artifacts: {
        type: "array",
        items: {
          type: "object",
          properties: { artifact: { type: "string" }, servers: { type: "array", items: { type: "string" } } },
          required: ["artifact", "servers"],
        },
      },
    },
    required: ["device", "wrapped", "artifacts"],
  },
  async handler(args, env: Env<"DB" | "BLOBS">, ctx) {
    const subject = await owner(ctx, subjectOf(ctx));
    if (args.check !== undefined) checked(env, args.check);
    const device = args.device ? hold(env, args.device) : null;
    if (args.wrapped) {
      if (subject.startsWith("users/")) throw new RefusedError("Your own key is encrypted to your passkeys, not to itself.");
      const held = env.DB.sql.exec<{ check: string }>(`select "check" from key`).toArray()[0];
      if (!held) throw new RefusedError(`${whom(subject)} has no key yet.`);
      if (held.check !== args.wrapped.check) throw new RefusedError(`That isn't ${whose(subject)} key.`);
      env.DB.sql.exec("insert or replace into owners (who, slot) values (?, ?)", actorOf(ctx), args.wrapped.slot);
    }
    const artifacts = [];
    for (const given of args.artifacts ?? []) artifacts.push(await choose(env, ctx, given));
    return { device, wrapped: args.wrapped !== undefined, artifacts };
  },
});

const handed = { type: "object", properties: { device: { type: "string" } }, required: ["device"] } as const;

export const hand_over = mutation({
  description:
    "Lets a device of yours hold your key, from a device that holds it: the one whose QR code your person scanned\nto let it in, or to unlock their Vault there, by its key as the code says it. Whoever holds that device has your\nkey from then on, so only for a device your person named as theirs and in front of them\n",
  args: {
    type: "object",
    properties: {
      device: { type: "string", description: "The device's key, as its QR code says it" },
      name: { type: "string", description: "What it's called" },
      x_wing: { type: "string", description: "The X-Wing key it published, signed by its own, as `sign-in_scanned` says it" },
      keys: { type: "string", format: "device-key", description: "Your key, encrypted to that device, which this device fills in" },
    },
    required: ["device", "name"],
  },
  returns: handed,
  async handler(args, env: Db, ctx) {
    const subject = subjectOf(ctx);
    if (!subject.startsWith("users/")) throw new RefusedError("A device holds its own person's key, not a group's or the network's.");
    if (!KEY.test(args.device)) throw new RefusedError("A device is named by its key.");
    if (args.keys === undefined) throw new RefusedError("Your key is handed over from a device that holds it, in the app there.");
    const { check, slot } = JSON.parse(args.keys) as { check: string; slot: string };
    await owner(ctx, subject);
    return { device: hold(env, { key: args.device, name: args.name, check, slot }) };
  },
});

export const ask = mutation({
  description: "Asks for your key: Unlock with Passkey, on the sign-in page, then lets this device hold it",
  args: {
    type: "object",
    properties: {
      device: { type: "string", format: "device", description: "The device's key. This device's, if left out" },
      name: { type: "string", format: "device-name", description: "What to call it" },
    },
  },
  returns: handed,
  handler(args, env: Db, ctx) {
    mine(ctx);
    const itself = "A device asks for your key from itself: in the app there, or with `one` on it.";
    if (args.device === undefined) throw new RefusedError(itself);
    if (holder(ctx, args.device) === null) throw new RefusedError("A browser can't hold your key. Use the app on your phone or computer for that.");
    if (!KEY.test(args.device)) throw new RefusedError("A device is named by its key.");
    // Its X-Wing key is the one its call says it has, so an ask never depends on which tools the device last listed.
    // Only a device asks for itself.
    if (ctx.caller.kind !== "person" || ctx.caller.device !== args.device || !ctx.caller.xWing) throw new RefusedError(itself);
    // The latest ask is the one kept: one by another name never stands in its place.
    env.DB.sql.exec("insert or replace into asking (device, name, x_wing) values (?, ?, ?)", args.device, args.name ?? "A device", ctx.caller.xWing);
    return { device: args.device };
  },
});

export const revoke = mutation({
  description: "Takes a device's copy of your key away, or its asking for one",
  args: {
    type: "object",
    properties: { device: { type: "string", format: "device", description: "The device's key. This device's, if left out" } },
    required: ["device"],
  },
  returns: handed,
  async handler(args, env: Db, ctx) {
    await owner(ctx, subjectOf(ctx));
    if (!KEY.test(args.device)) throw new RefusedError("A device is named by its key.");
    env.DB.sql.exec("delete from devices where device = ?", args.device);
    env.DB.sql.exec("delete from asking where device = ?", args.device);
    return { device: args.device };
  },
});

// ---- Keeping it so ----

export const reencrypt = mutation({
  description:
    "Encrypts again with the newest keys each blob of what's encrypted for you that's encrypted with an older\nepoch's, so keys a server held before a device took them off at a new epoch open none of it. A device of\nyours does it as it takes servers' keys off; it's done for your call alone, as the edge hands the keys for it.\n",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      artifacts: {
        type: "array",
        items: {
          type: "object",
          properties: { artifact: { type: "string" }, epoch: { type: "integer" }, blobs: { type: "integer", description: "How many blobs it encrypted again" } },
          required: ["artifact", "epoch", "blobs"],
        },
      },
    },
    required: ["artifacts"],
  },
  async handler(_args, env: Env<"DB" | "BLOBS">, ctx) {
    const artifacts = [];
    for (const { artifact: name } of env.DB.sql.exec<{ artifact: string }>("select artifact from encrypted order by artifact").toArray()) {
      await owner(ctx, name);
      const artifact = await reach(env, name, "owner");
      if (!(await chosen(artifact))) continue;
      artifacts.push({ artifact: name, ...(await artifact.reencrypt()) });
    }
    return { artifacts };
  },
});

/** Whether a slot, in base64, was encrypted with X-Wing: it starts with its HPKE suite's IDs, 64 7a 00 01 00 02 (`cipher::X_WING`). What was before it is X25519. */
const isXWing = (slot: string) => slot.startsWith("ZHoAAQAC");

/**
 * How many of what's handed over for the subject is encrypted with X-Wing and how many with X25519, as before it:
 * their key's copies for their devices, a group's or the network's for its owners, and each artifact's slots. Once no
 * network has any X25519 left, which each network's alert rule `x25519 gone` says, the code that opens it goes.
 */
async function wraps(env: Env<"DB" | "BLOBS">) {
  const copies = env.DB.sql
    .exec<{ slot: string }>("select slot from devices union all select slot from owners")
    .toArray()
    .map((row) => row.slot);
  const names = env.DB.sql.exec<{ artifact: string }>("select artifact from encrypted").toArray();
  const slots = await Promise.all(names.map(async ({ artifact }) => Object.values((await chosen(await reach(env, artifact, "viewer")))?.chosen.slots ?? {})));
  const all = [...copies, ...slots.flat()];
  const x_wing = all.filter(isXWing).length;
  return { x_wing, x25519: all.length - x_wing };
}

async function checking(env: Env<"DB" | "BLOBS" | "NETWORK" | "TELEMETRY">, ctx: CallContext) {
  const access = await standings(env, subjectOf(ctx));
  const counted = await wraps(env);
  await env.TELEMETRY.record([
    ...access.map(({ artifact, problems }) => ({
      name: "one.encryption.access",
      attributes: {
        "one.artifact": artifact,
        "one.outcome": problems.length ? "incomplete" : "complete",
        ...(problems.length && { "one.problem": problems.join(" ") }),
      },
    })),
    { name: "one.encryption.wraps", attributes: { "one.encryption.x_wing": counted.x_wing, "one.encryption.x25519": counted.x25519 } },
  ]);
  return { access, wraps: counted };
}

export const check = mutation({
  description:
    "Says in the network's telemetry how what's encrypted for you stands, as the clock does every 10 minutes: a\nrecord `one.encryption.access` for each artifact, `incomplete` while the network's edge is waiting for your\nkey, or a server holds it, and `one.encryption.wraps`, how many of what's handed over is encrypted with\nX-Wing and how many with X25519, as before it. Answers as `key`'s `access`.\n",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      access,
      wraps: {
        type: "object",
        description: "How many of your key's copies and the keys handed to servers are encrypted with X-Wing, and how many with X25519, as before it",
        properties: { x_wing: { type: "integer" }, x25519: { type: "integer" } },
        required: ["x_wing", "x25519"],
      },
    },
    required: ["access", "wraps"],
  },
  handler: (_args, env: Env<"DB" | "BLOBS" | "NETWORK" | "TELEMETRY">, ctx) => checking(env, ctx),
});

export const checkEvery10Minutes = schedule({
  cron: "*/10 * * * *",
  description: "Says how what's encrypted for each person, group and the network stands, as `check` does",
  handler: async (env: Env<"DB" | "BLOBS" | "NETWORK" | "TELEMETRY">, ctx) => void (await checking(env, ctx)),
});

// Someone renamed keeps the key they had, sealed by the name it was made under (`keyed`), and what's encrypted for them
// is listed by its new name. A group's or the network's key is wrapped for them by their new name.
export const renamed = onHook<{ who: string; to: string }, null, "DB">({
  hook: "renamed",
  handler(about, env, ctx) {
    const sql = env.DB.sql;
    if (ctx.subject === about.to) {
      sql.exec("update key set name = ? where name is null", about.who);
      sql.exec("update or replace encrypted set artifact = ? || substr(artifact, ?) where substr(artifact, 1, ?) = ?", about.to, about.who.length + 1, about.who.length + 1, `${about.who}/`);
    } else sql.exec("update or replace owners set who = ? where who = ?", about.to, about.who);
    return null;
  },
});
