// Encryption's tools on Workers (all-Workers step 5): who holds
// which key, who is asking for one, which artifacts are encrypted, and each artifact's choice of machines (`keys/chosen`).
//
// This is bookkeeping only. What it keeps is ciphertext (a slot is a key encrypted to one machine's public key, which only
// that machine opens) and public values (a device's key, an X-Wing public key, a key's check). Nothing here opens a key:
// opening an artifact's keys and what's encrypted with them, and a device's handover, happen on a device, where the key is. All I/O goes through `deps`, so `tooling/explore` runs this exact code.

/** A refusal for what the caller asked, as Rust's `refused()` writes it, which the server hands on as it does its own. */
export class Failure extends Error {}

const refused = (why: string) => new Failure(JSON.stringify({ name: "RefusedError", message: why }));

/** Who a call is by, as the server says it: a person's, a sharing link's, or housekeeping. */
export type Caller = {
  kind?: string;
  user?: string;
  link?: string;
  device?: string;
  xWing?: string;
  client?: { web?: boolean; signed?: unknown };
} | null;

/** A call of one of Encryption's tools, for `subject`, a person's, a group's or the network's. */
export type Call = { tool: string; args: Record<string, any>; subject: string | null; caller: Caller };

/** An artifact's choice of the machines that open it, as `<artifact>/keys/chosen` keeps it. */
export type Chosen = { epoch: number; slots: Record<string, string>; signature: string; signer: string };

/** What these tools ask of the world outside their database. */
export interface Deps {
  /** One transaction on this subject's database, undone where `work` throws. */
  transaction<T>(work: (sql: Sql) => T): T;
  /** The network's edge key and its signed X-Wing key, or `null` where it has none. */
  edge(): Promise<{ key: string; x_wing: string } | null>;
  /** What `artifact`'s owner last chose, and the tag it was read at, or `null` before any choice. */
  chosen(artifact: string): Promise<{ chosen: Chosen; tag: string } | null>;
  /** Keeps `choice` over the one it was made from, as one write on a condition (`false` where another got there first). */
  keep(artifact: string, tag: string | null, choice: Chosen): Promise<boolean>;
  /** Whether the person who made the call owns `subject`, a group or the network, as the server's permissions say. */
  owns(subject: string): Promise<boolean>;
  /** Says in the network's telemetry. */
  said(name: string, attributes: Record<string, unknown>): void;
  /** Tells the person that `device`, `name`, asks for their key, on `holders`, their devices that hold it: only they can unlock it, with a tap that opens Unlock for it in Settings' Devices. */
  asked(device: string, name: string, holders: string[]): Promise<void>;
  /** Wraps the edge root secret to the network's recovery X-Wing key and stores the backup in R2 (`network` subject only). */
  backupEdgeSecret?(xWing: string, signer: string, check: string): Promise<void>;
}

/** A Durable Object's SQL, as the part these tools use of it. */
export type Sql = { exec(query: string, ...bindings: unknown[]): Record<string, unknown>[] };

/** The migrations of an `encryption` database, one per owner: the Rust's, exactly, so its rows move in as they are. */
export const SCHEMA = [
  `create table if not exists key (id integer primary key check (id = 1), "check" text not null, name text)`,
  "create table if not exists devices (device text primary key, name text not null, slot text not null)",
  "create table if not exists asking (device text primary key, name text not null, x_wing text)",
  "create table if not exists owners (who text primary key, slot text not null)",
  "create table if not exists encrypted (artifact text primary key)",
  "alter table key add column x_wing text",
  "alter table key add column signer text",
];

/** Whose an artifact is, by its name: `users/<name>`, `groups/<name>`, or `network`. */
export function ownerOf(name: string): string | null {
  if (name === "network" || name.startsWith("network/")) return "network";
  const [kind, who] = name.split("/", 3);
  return (kind === "users" || kind === "groups") && who ? `${kind}/${who}` : null;
}

const isKey = (s: string) => /^[0-9a-f]{64}$/.test(s);
const isBase64 = (s: string) => /^[A-Za-z0-9+/]*={0,2}$/.test(s) && s.length % 4 === 0;
const whom = (owner: string) => (owner === "network" ? "the network" : (owner.split("/").pop() ?? owner));
const whose = (owner: string) => `${whom(owner)}'s`;

/** The name `artifact` had when its owner's key was made, under `keyedOwner`, if it was renamed since. */
const keyedName = (artifact: string, owner: string, keyedOwner: string) => (keyedOwner === owner ? artifact : `${keyedOwner}${artifact.slice(owner.length)}`);

/** What `named` is, as its owner's name is now, where it was said by the name their key was made under. */
const namedFrom = (keyedOwner: string, owner: string, given: string) => (given.startsWith(`${keyedOwner}/`) ? `${owner}${given.slice(keyedOwner.length)}` : given);

const rows = (sql: Sql, query: string, ...bindings: unknown[]) => sql.exec(query, ...bindings);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

function subjectOf(call: Call): string {
  const subject = call.subject;
  if (!subject || subject.startsWith("links/")) throw refused("A key is a person's, a group's or the network's.");
  return subject;
}

const actorOf = (call: Call) => (call.caller?.kind === "person" ? (call.caller.user ?? null) : null);

function mine(call: Call): string {
  const subject = subjectOf(call);
  if (subject.startsWith("users/") && actorOf(call) !== subject) throw refused(`${subject}'s key is theirs alone.`);
  return subject;
}

/** The device a call names, where it can hold a key: any but the one a call through the web came from without an X-Wing key, which is a browser or an assistant. */
function holder(call: Call, device: string): string | null {
  const caller = call.caller;
  const browser = caller?.kind === "person" && caller.client?.web === true && !caller.xWing;
  return browser && caller.device === device ? null : device;
}

/** The name `owner`'s key was made under: `owner`, unless they were renamed since. */
function keyedIn(sql: Sql, owner: string): string {
  return text(rows(sql, "select name from key")[0]?.name) || owner;
}

/** The first key's check kept is the owner's from then on: what's handed over is kept only if it's that one's. */
function checkedIn(sql: Sql, check: string) {
  sql.exec(`insert into key (id, "check") values (1, ?) on conflict do nothing`, check);
  if (text(rows(sql, `select "check" from key`)[0]?.check) !== check) {
    throw refused("That isn't your key: another was made before it. Use your passkey that unlocks it, or your recovery key.");
  }
}

/** Keeps `slot`, the key `check` says is theirs encrypted to `device`'s key, over the one it had; then the device isn't asking for it. */
function holdIn(sql: Sql, key: string, name: string, check: string, slot: string): string {
  if (!isKey(key)) throw refused("A device is named by its key.");
  checkedIn(sql, check);
  sql.exec("insert or replace into devices (device, name, slot) values (?, ?, ?)", key, name, slot);
  sql.exec("delete from asking where device = ?", key);
  return key;
}

/** Whether a slot, in base64, was encrypted with X-Wing: it starts with its HPKE suite's IDs, `64 7a 00 01 00 02`. */
const isXWing = (slot: string) => slot.startsWith("ZHoAAQAC");

/** A choice as a device sends it, checked: over the one at epoch `was`, at `was` or the one after. */
function parseChoice(given: any): { artifact: string; was: number; choice: Chosen } {
  const invalid = () => refused("That isn't an artifact's keys as the sign-in page encrypts them with your passkey.");
  const { artifact, signature, signer, was, epoch, slots } = given ?? {};
  if (typeof artifact !== "string" || typeof signature !== "string" || typeof signer !== "string") throw invalid();
  const u32 = (n: unknown) => (Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 0xffffffff ? (n as number) : null);
  if (u32(was) === null || u32(epoch) === null || (epoch !== was && epoch !== was + 1)) throw invalid();
  if (slots === null || typeof slots !== "object" || Array.isArray(slots)) throw invalid();
  for (const [machine, slot] of Object.entries(slots)) if (typeof slot !== "string" || !isKey(machine) || !isBase64(slot)) throw invalid();
  return { artifact, was, choice: { epoch, slots, signature, signer } };
}

type Machines = { edge: { key: string; x_wing: string } | null };

const holders = (machines: Machines) => (machines.edge ? [machines.edge.key] : []);

function machineNames(machines: Machines, keys: string[]) {
  return keys.map((key) => {
    const isEdge = machines.edge?.key === key;
    return { key, name: isEdge ? "The network's edge" : null, x_wing: isEdge ? machines.edge!.x_wing : null };
  });
}

const machineSaid = (machines: Machines, key: string) => (machines.edge?.key === key ? "The network's edge" : key.slice(0, 8));

async function machinesOf(deps: Deps): Promise<Machines> {
  return { edge: await deps.edge() };
}

/** Each of `names`' standing: which machines hold its key, which should and don't, which do and shouldn't. */
async function standings(deps: Deps, owner: string, keyedOwner: string, names: string[]) {
  const chosen = new Map<string, Chosen | null>();
  for (const name of new Set(names)) chosen.set(name, (await deps.chosen(name))?.chosen ?? null);
  const machines = await machinesOf(deps);
  const keys = holders(machines);
  const out = [];
  for (const [name, found] of chosen) {
    const held = Object.keys(found?.slots ?? {});
    const missing = keys.filter((k) => !held.includes(k));
    const extra = held.filter((k) => !keys.includes(k));
    const problems = [
      ...missing.map((key) => `${machineSaid(machines, key)} is waiting for ${whose(owner)} key.`),
      ...extra.map((key) => `${machineSaid(machines, key)} holds ${whose(owner)} key, which only the network's edge holds now.`),
    ];
    out.push({
      artifact: keyedName(name, owner, keyedOwner),
      epoch: found?.epoch ?? 0,
      servers: machineNames(machines, held),
      missing: machineNames(machines, missing),
      extra: machineNames(machines, extra),
      problems,
    });
  }
  return out;
}

/** Whose key `call` may hand: their own for a person, an owner's for a group or the network. */
async function handsOwner(deps: Deps, call: Call, artifact: string): Promise<string> {
  const subject = subjectOf(call);
  if (ownerOf(artifact) !== subject) throw refused(`${artifact} isn't ${subject}'s`);
  if (subject.startsWith("users/")) {
    if (actorOf(call) !== subject) throw refused(`What's encrypted for ${subject} is theirs alone to hand the keys of.`);
  } else if (!(await deps.owns(subject))) throw refused(`Only an owner of ${whom(subject)} hands its keys.`);
  return subject;
}

async function key(deps: Deps, call: Call) {
  const subject = mine(call);
  const device = call.args.device ? holder(call, String(call.args.device)) : null;
  const actor = actorOf(call);
  const known = deps.transaction((sql) => {
    const keyRow = rows(sql, `select "check", x_wing, signer from key`)[0];
    return {
      keyedOwner: keyedIn(sql, subject),
      check: text(keyRow?.check) ?? null,
      ownerXWing: text(keyRow?.x_wing) ?? null,
      ownerSigner: text(keyRow?.signer) ?? null,
      slot: device ? (text(rows(sql, "select slot from devices where device = ?", device)[0]?.slot) ?? null) : null,
      wrapped: actor ? (text(rows(sql, "select slot from owners where who = ?", actor)[0]?.slot) ?? null) : null,
      devices: rows(sql, "select device, name from devices order by device"),
      asking: rows(sql, "select device, name, x_wing from asking order by device"),
      listed: rows(sql, "select artifact from encrypted").map((r) => r.artifact as string),
    };
  });
  const access = await standings(deps, subject, known.keyedOwner, [...new Set([...known.listed, `${subject}/made/vault/items`])]);
  return {
    owner: known.keyedOwner,
    device,
    check: known.check,
    owner_x_wing: known.ownerXWing,
    owner_signer: known.ownerSigner,
    slot: known.slot,
    devices: known.devices,
    asking: known.asking,
    wrapped: known.wrapped,
    access,
  };
}

async function unlockedOn(deps: Deps, call: Call) {
  const subject = subjectOf(call);
  const artifact = String(call.args.artifact ?? "");
  if (ownerOf(artifact) !== subject) throw refused(`${artifact} isn't ${subject}'s`);
  const keyedOwner = deps.transaction((sql) => keyedIn(sql, subject));
  const found = (await deps.chosen(artifact))?.chosen ?? null;
  const machines = await machinesOf(deps);
  const out: Record<string, unknown> = {
    artifact: keyedName(artifact, subject, keyedOwner),
    epoch: found?.epoch ?? 0,
    servers: Object.keys(found?.slots ?? {}),
    may: machineNames(machines, holders(machines)),
  };
  if (found) {
    out.signature = found.signature;
    out.signer = found.signer;
  }
  return out;
}

async function store(deps: Deps, call: Call) {
  const subject = await handsOwner(deps, call, subjectOf(call));
  const { args } = call;
  const check = text(args.check);
  const given = args.device && typeof args.device === "object" ? args.device : null;
  const wrapped = args.wrapped && typeof args.wrapped === "object" ? args.wrapped : null;
  const ownerXWing = args.owner_x_wing && typeof args.owner_x_wing === "object" ? args.owner_x_wing : null;
  const actor = actorOf(call);
  const { device, keyedOwner, backup } = deps.transaction((sql) => {
    if (check !== undefined) checkedIn(sql, check);
    const device = given ? holdIn(sql, text(given.key) ?? "", text(given.name) ?? "", text(given.check) ?? "", text(given.slot) ?? "") : null;
    if (wrapped) {
      if (subject.startsWith("users/")) throw refused("Your own key is encrypted to your passkeys, not to itself.");
      const held = text(rows(sql, `select "check" from key`)[0]?.check);
      if (held === undefined) throw refused(`${whom(subject)} has no key yet.`);
      if (held !== (text(wrapped.check) ?? "")) throw refused(`That isn't ${whose(subject)} key.`);
      sql.exec("insert or replace into owners (who, slot) values (?, ?)", actor, wrapped.slot ?? null);
    }
    let backup: { xWing: string; signer: string; check: string } | null = null;
    if (ownerXWing) {
      const rx = text(ownerXWing.x_wing) ?? "";
      const signer = (text(ownerXWing.signer) ?? "").toLowerCase();
      const keyCheck = text(ownerXWing.check) ?? "";
      if (!isBase64(rx) || !isKey(signer)) throw refused("Invalid recovery X-Wing key or signer.");
      checkedIn(sql, keyCheck);
      sql.exec("update key set x_wing = ?, signer = ? where id = 1", rx, signer);
      if (subject === "network") backup = { xWing: rx, signer, check: keyCheck };
    }
    return { device, keyedOwner: keyedIn(sql, subject), backup };
  });
  if (backup && deps.backupEdgeSecret) {
    await deps.backupEdgeSecret(backup.xWing, backup.signer, backup.check);
  }
  const artifacts = [];
  for (const each of Array.isArray(args.artifacts) ? args.artifacts : []) {
    const { artifact, was, choice } = parseChoice(each);
    const name = namedFrom(keyedOwner, subject, artifact);
    await handsOwner(deps, call, name);
    const had = await deps.chosen(name);
    const kept = had ? had.chosen.epoch === was && (await deps.keep(name, had.tag, choice)) : was === 0 && (await deps.keep(name, null, choice));
    if (!kept) throw refused(`Which servers open ${name} was changed from another device just now. Look, and do this again.`);
    deps.transaction((sql) => void sql.exec("insert into encrypted (artifact) values (?) on conflict do nothing", name));
    artifacts.push({ artifact: name, servers: Object.keys(choice.slots) });
  }
  return { device, wrapped: wrapped !== null, artifacts };
}

async function handOver(deps: Deps, call: Call) {
  const subject = subjectOf(call);
  if (!subject.startsWith("users/")) throw refused("A device holds its own person's key, not a group's or the network's.");
  const device = String(call.args.device ?? "");
  const name = String(call.args.name ?? "");
  if (!isKey(device)) throw refused("A device is named by its key.");
  if (typeof call.args.keys !== "string") throw refused("Your key is handed over from a device that holds it, in the app there.");
  const parsed = JSON.parse(call.args.keys);
  await handsOwner(deps, call, subject);
  const kept = deps.transaction((sql) => holdIn(sql, device, name, text(parsed.check) ?? "", text(parsed.slot) ?? ""));
  return { device: kept };
}

async function ask(call: Call, deps: Deps) {
  mine(call);
  const itself = "A device asks for your key from itself: in the app there, or with `one` on it.";
  const device = text(call.args.device);
  if (!device) throw refused(itself);
  if (holder(call, device) === null) throw refused("A browser can't hold your key. Use the app on your phone or computer for that.");
  if (!isKey(device)) throw refused("A device is named by its key.");
  const xWing = call.caller?.xWing || undefined;
  if (call.caller?.kind !== "person" || call.caller.device !== device || !xWing) throw refused(itself);
  const name = text(call.args.name) ?? "A device";
  const { had, holders } = deps.transaction((sql) => {
    const had = rows(sql, "select 1 from asking where device = ?", device).length > 0;
    sql.exec("insert or replace into asking (device, name, x_wing) values (?, ?, ?)", device, name, xWing);
    return { had, holders: rows(sql, "select device, name from devices where device != ?", device) };
  });
  // Only the first time, so a device that asks each time something needs the key doesn't notify each time, unless
  // its person pressed for it (`notify`). And only where something can unlock it: with no other device holding the
  // key, a tap has nothing to do.
  const notified = (!had || call.args.notify === true) && holders.length > 0;
  if (notified) await deps.asked(device, name, holders.map((r) => r.device as string));
  // Who can unlock it, by name, and whether they were notified just now, so the asking device can say where to act.
  return { device, holders: holders.map((r) => r.name as string), notified };
}

async function revoke(deps: Deps, call: Call) {
  await handsOwner(deps, call, subjectOf(call));
  const device = String(call.args.device ?? "");
  if (!isKey(device)) throw refused("A device is named by its key.");
  deps.transaction((sql) => {
    sql.exec("delete from devices where device = ?", device);
    sql.exec("delete from asking where device = ?", device);
  });
  return { device };
}

/** `encryption_check`, and its scheduled check: every artifact's standing, and how many keys are X-Wing's. */
async function checking(deps: Deps, subject: string) {
  const { keyedOwner, listed, copies } = deps.transaction((sql) => ({
    keyedOwner: keyedIn(sql, subject),
    listed: rows(sql, "select artifact from encrypted").map((r) => r.artifact as string),
    copies: rows(sql, "select slot from devices union all select slot from owners").map((r) => r.slot as string),
  }));
  const access = await standings(deps, subject, keyedOwner, listed);
  const slots = [...copies];
  for (const artifact of listed) slots.push(...Object.values((await deps.chosen(artifact))?.chosen.slots ?? {}));
  const xWing = slots.filter(isXWing).length;
  const x25519 = slots.length - xWing;
  for (const entry of access) {
    const problems = entry.problems;
    deps.said("one.encryption.access", {
      "one.artifact": entry.artifact,
      "one.outcome": problems.length === 0 ? "complete" : "incomplete",
      ...(problems.length > 0 && { "one.problem": problems.join(" ") }),
    });
  }
  deps.said("one.encryption.wraps", { "one.encryption.x_wing": xWing, "one.encryption.x25519": x25519 });
  return { access, wraps: { x_wing: xWing, x25519 } };
}

/** What a subject's `encryption` database says that a server asks for, which it can't ask of the bucket now: the key's name, its devices, what's encrypted. */
function internal(deps: Deps, call: Call) {
  const subject = call.subject;
  if (!subject) throw refused("A key is a person's, a group's or the network's.");
  switch (call.tool) {
    case "keyed_owner":
      return { owner: deps.transaction((sql) => keyedIn(sql, subject)) };
    case "devices":
      return { devices: deps.transaction((sql) => rows(sql, "select device from devices order by device").map((r) => r.device as string)) };
    case "listed":
      return { artifacts: deps.transaction((sql) => rows(sql, "select artifact from encrypted order by artifact").map((r) => r.artifact as string)) };
    case "owner_x_wing": {
      const row = deps.transaction((sql) => rows(sql, `select "check", x_wing, signer from key`)[0]);
      if (!row?.x_wing || !row?.signer || !row?.check) return { recovery: null };
      return { recovery: { x_wing: String(row.x_wing), signer: String(row.signer), check: String(row.check) } };
    }
    case "renamed": {
      // Updates Encryption's tables when `who` is renamed to `to`, run for `to`, `network` and each group (`scope`).
      const { scope, who, to } = call.args as { scope: string; who: string; to: string };
      deps.transaction((sql) => {
        if (scope === to) {
          sql.exec("update key set name = ? where name is null", who);
          sql.exec("update or replace encrypted set artifact = ? || substr(artifact, ?) where substr(artifact, 1, ?) = ?", to, who.length + 1, who.length + 1, `${who}/`);
        } else sql.exec("update or replace owners set who = ? where who = ?", to, who);
      });
      return {};
    }
  }
  throw refused(`Encryption has no tool ${call.tool}.`);
}

/** A call of one of Encryption's tools, or what a server asks of its database: its answer, or a `Failure` that says why not. */
export async function tool(deps: Deps, call: Call): Promise<unknown> {
  switch (call.tool) {
    case "key":
      return key(deps, call);
    case "unlocked_on":
      return unlockedOn(deps, call);
    case "store":
      return store(deps, call);
    case "hand_over":
      return handOver(deps, call);
    case "ask":
      return ask(call, deps);
    case "revoke":
      return revoke(deps, call);
    case "check":
      return checking(deps, subjectOf(call));
    default:
      return internal(deps, call);
  }
}
