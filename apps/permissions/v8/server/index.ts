// Permissions: relation tuples, who may do what in a network, each one line of an artifact, a relation and who. They're
// the network's, in one database (`own: "network"`), and this app answers the platform's `reach` hook from them, so an
// app reaches an artifact only where a tuple says both it and whoever it runs for may.
//
// Nothing here knows how anyone signs in. Who asks is the call's caller: a member runs a call for a group or the
// network, and may share, list and check only what they may themselves. Housekeeping is asked by nobody, so it's whoever
// it runs for.
//
// An artifact an app made for someone (`users/alice/made/notes/7`) is moved to whoever else it's to belong to with
// `transfer`, as GitHub's transfer of a repo does: its blobs go to the new owner's place by their names, the tuples that
// name it follow it, and its old name says where it went (`moved`, which `reach` answers with) for as long as nothing else
// is made there. A transfer to someone whose it doesn't already is the caller's (a network's owner owns everything, so
// anyone) waits in `transfers` for that someone to `accept` it. The apps that hook `permissions.transferred` keep what
// they made a list of in step.
import {
  defineApp,
  mutation,
  onHook,
  query,
  RefusedError,
  type CallContext,
  type Database,
  type Env,
  type SqlStorageValue,
  type Subject,
} from "one";

export const app = defineApp({
  name: "permissions",
  title: "Permissions",
  subtitle: "Who can see and change what",
  about:
    "Share what you make with people, groups or a link, and choose who can see or change it. Make groups for your family or team.",
  category: "Admin",
  icon: "icon.svg",
  // Its data is the network's relation tuples, one graph every call is checked against, whoever it's for.
  own: "network",
  requires: { "sign-in": "to know who is in the network" },
  hooks: [
    {
      name: "transferred",
      kind: "collect",
      description:
        "An artifact an app made was moved to another owner: `artifact` is its name until now and `to` its name now. An app that keeps a list of what it made keeps it true from it. A transfer waits for the answers, and says which apps didn't give one.",
    },
  ],
  migrations: [
    `create table tuples (
       artifact text not null, relation text not null, who text not null, primary key (artifact, relation, who)
     ) without rowid`,
    "create index tuples_by_who on tuples (who, relation)",
    // What each group is called, as whoever made it wrote it. A group sharing made is called what it's named.
    "create table names (artifact text primary key, called text not null) without rowid",
    // A transfer waiting to be accepted: one for an artifact at a time, and who it's to.
    "create table transfers (artifact text primary key, receiver text not null, sender text not null, at integer not null) without rowid",
    // Where an artifact went, by its old name: the old name says so while nothing's been made there since.
    "create table moved (old text primary key, new text not null) without rowid",
    // A move begun and not yet finished, which whoever began it finishes by asking again: its blobs, tuples and hooks each
    // run the same twice, where the checks before it would refuse what's half moved.
    "create table moving (artifact text primary key, receiver text not null, sender text not null) without rowid",
  ],
});

type Relation = "viewer" | "editor" | "owner" | "deployer";

// An owner is an editor, and an editor is a viewer: what each relation is enough for. A deployer adds apps for a user, a
// group or the network, which their owner does too, and is nothing more.
const ENOUGH: Record<Relation, readonly string[]> = {
  viewer: ["viewer", "editor", "owner"],
  editor: ["editor", "owner", "owner"],
  owner: ["owner", "owner", "owner"],
  deployer: ["deployer", "owner", "owner"],
};

const MADE = /^(users\/[^/]+|groups\/[^/]+|network)\/made\/([^/]+)\/([A-Za-z0-9_-]+)$/;

type Db = Database;
type Row = Record<string, SqlStorageValue>;

const rows = (db: Db, sql: string, ...values: SqlStorageValue[]) => db.sql.exec<Row>(sql, ...values).toArray();
const text = (value: SqlStorageValue | undefined) => value as string;

// ---- Names ----

/** Whose `who` is: the user, the group or the network that an artifact's name, or a who's, starts with; `null` for a name that starts with nobody's. */
function ownerOf(name: string): string | null {
  const [kind, who] = name.split("/");
  if ((kind === "users" || kind === "groups") && who) return `${kind}/${who}`;
  return kind === "network" ? "network" : null;
}

const isLink = (who: string) => /(^|\/)links\/[^/]+$/.test(who);
/** A user is in the network, as the holder of a link that leads to what's theirs isn't. */
const isUser = (who: string) => who.startsWith("users/") && !isLink(who);

/** How the names start of what's a who's own with no tuple saying so: all of a user's, and what was made for a group or the network. */
const theirs = (who: string) => (who.startsWith("users/") ? `${who}/` : `${who}/made/`);

/** The artifact and what it's in, by its name, then the network: `network/made/vault/x1`, `network/made/vault`, `network/made`, `network`. */
function up(artifact: string): string[] {
  const parts = artifact.split("/");
  const names: string[] = [];
  for (let n = parts.length; n >= 2; n--) names.push(parts.slice(0, n).join("/"));
  return [...new Set([...names, "network"])];
}

/** SQL for whether `column` is a name, given three more times, or something under it: `users/alice`, `users/alice/made/notes/7`. */
const under = (column: string) => `(${column} = ? or substr(${column}, 1, length(?) + 1) = ? || '/')`;

// How people say an artifact and whoever it is: its app and its name, a name, `the family group`.
const short = (artifact: string) => artifact.split("/").slice(-2).join("/");
const appOf = (artifact: string) =>
  (artifact.split("/").at(-2) ?? "")
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
const named = (who: string) => who.split("/").at(-1) ?? who;
const whom = (who: string) => (who === "network" ? "the network" : who.startsWith("groups/") ? `the ${named(who)} group` : named(who));
const whose = (who: string) => `${whom(who)}'s`;
const a = (relation: string) => (relation === "owner" || relation === "editor" ? `an ${relation}` : `a ${relation}`);

/** The link's holder as tuples name them: whose it leads to, and the link's hash, so a tuple doesn't hold the link. */
async function holder(link: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(link));
  const hex = [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return [ownerOf(link), "links", hex].filter(Boolean).join("/");
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

function base32(bytes: Uint8Array) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + alphabet[(value << (5 - bits)) & 31] : out;
}

/** Whoever asks: the call's person or link, or whoever it runs for where nobody asked, as for housekeeping. */
function asking(ctx: CallContext): string {
  if (ctx.caller.kind === "person") return ctx.caller.user;
  if (ctx.caller.kind === "link") return ctx.caller.link;
  return ctx.subject ?? "network";
}

// ---- The graph ----

/** Everything reached from `from` by following `next`, each once. */
function followed(db: Db, next: string, from: readonly string[]): string[] {
  const found: string[] = [];
  const todo = [...from];
  for (let one = todo.shift(); one !== undefined; one = todo.shift()) {
    if (found.includes(one)) continue;
    found.push(one);
    for (const row of rows(db, next, one)) todo.push(text(row.next));
  }
  return found;
}

// What's followed from one who or artifact to the next: the groups a who is a member of, and an artifact's parents.
const GROUPS = "select artifact as next from tuples where relation = 'member' and who = ?";
const PARENTS = "select who as next from tuples where relation = 'parent' and artifact = ?";
const MEMBERS = "select who as next from tuples where relation = 'member' and artifact = ?";
const HAVING = "select who from tuples where artifact = ? and relation = ? order by who";

/** Whether `who` is in a group, themselves or through a group that is, or is a user asking about the network, which every user is in. */
function member(db: Db, who: string, of: string) {
  return (of === "network" && isUser(who)) || followed(db, GROUPS, [who]).filter((one) => one !== who).includes(of);
}

/**
 * Whether `who` has the relation to the artifact. `whos` is everyone `who` counts as: themselves, everyone if they're a
 * user, and each group they're a member of, however far that goes. `up` is the artifact, what it's in, by its name, and
 * their parents, as far as those go, ending at the network: a tuple on `network/made/vault` is one on each of the
 * network's Vault items. What an artifact's name says with no tuple: a user owns all that's theirs, and a group or the
 * network what was made for it, which their members see, as a GitHub organization's members read its repositories by default.
 */
function may(db: Db, who: string, relation: Relation, artifact: string) {
  const whos = followed(db, GROUPS, isUser(who) ? [who, "everyone"] : [who]);
  const enough = ENOUGH[relation];
  const memberOf = [...whos.filter((one) => one !== who), ...(isUser(who) ? ["network"] : [])];
  return followed(db, PARENTS, up(artifact)).some(
    (at) =>
      at.startsWith(theirs(who)) ||
      (relation === "viewer" && memberOf.some((one) => at.startsWith(theirs(one)))) ||
      whos.some((one) => rows(db, "select 1 from tuples where artifact = ? and who = ? and relation in (?, ?, ?) limit 1", at, one, ...enough).length > 0),
  );
}

/** The users, and `everyone`, who have the relation to an artifact, through the groups they're in. */
function usersWith(db: Db, artifact: string, relation: Relation) {
  const places = followed(db, PARENTS, up(artifact));
  const who = places.flatMap((at) =>
    rows(db, "select who as next from tuples where artifact = ? and relation in (?, ?, ?)", at, ...ENOUGH[relation]).map((row) => text(row.next)),
  );
  return followed(db, MEMBERS, who)
    .filter((one) => isUser(one) || one === "everyone")
    .sort();
}

function reaches(db: Db, who: string, relation: Relation, artifact: string) {
  if (!may(db, who, relation, artifact)) throw new RefusedError(`${who} isn't ${a(relation)} of ${artifact}.`);
}

/** Whether `who` is `to`, or owns it: a group's or the network's owner, whoever a user is told apart from, or the network's owner for anyone. */
const mine = (db: Db, who: string, to: string) => who === to || may(db, who, "owner", to);

/** Whoever accepts what's to be moved to `to`: a user, or the owners of a group or of the network. */
const receivers = (db: Db, to: string) => (to.startsWith("users/") ? [to] : usersWith(db, to, "owner").filter(isUser));

/** What an artifact was moved to, if it was and nothing has been made at its old name since: its name there. */
async function gone(env: Env<"DB" | "ARTIFACTS">, artifact: string) {
  const names = up(artifact);
  const marks = names.map(() => "?").join(", ");
  for (const row of rows(env.DB, `select old, new from moved where old in (${marks})`, ...names)) {
    const old = text(row.old);
    if ((await env.ARTIFACTS.list(`${old}/`)).length === 0) return text(row.new) + artifact.slice(old.length);
  }
  return null;
}

// ---- Hooks the platform asks ----

// The network is the top parent of every artifact, and its first owner's tuple is the one nobody shares: it's written as
// the platform makes them.
export const owner = onHook({
  hook: "owner",
  async handler(about, env: Env<"DB" | "NETWORK">) {
    const who = (about as { who: string }).who;
    if ((await env.NETWORK.firstOwner()) !== who) return { ok: false as const, reason: `${who} isn't the network's first owner` };
    env.DB.sql.exec("insert or ignore into tuples (artifact, relation, who) values ('network', 'owner', ?)", who);
    return { ok: true as const };
  },
});

// Someone renamed is named by their new name in every tuple, transfer and move, as everything of theirs is.
export const renamed = onHook({
  hook: "renamed",
  handler(about, env: Env<"DB">) {
    const { who: old, to } = about as { who: string; to: string };
    env.DB.transactionSync(() => {
      for (const [table, column] of [["tuples", "artifact"], ["tuples", "who"], ["moved", "old"], ["moved", "new"], ["transfers", "artifact"], ["transfers", "receiver"], ["transfers", "sender"]]) {
        env.DB.sql.exec(`update or replace ${table} set ${column} = ? || substr(${column}, length(?) + 1) where ${under(column!)}`, to!, old, old, old, old);
      }
    });
  },
});

// The groups someone is in, for an assistant to list those groups' apps beside theirs.
export const groupsOf = onHook({
  hook: "groups",
  handler(about, env: Env<"DB">) {
    return { groups: followed(env.DB, GROUPS, [(about as { who: string }).who]).filter((one) => one.startsWith("groups/")) };
  },
});

// Asked by the runtime before an app's function reaches an artifact, for the caller and for the app: `who` may have
// `relation` to `artifact`, or the answer says why not. `member` is asked of a group the call runs for, `deployer` before
// an app is deployed for someone.
export const reach = onHook({
  hook: "reach",
  async handler(about, env: Env<"DB" | "ARTIFACTS">) {
    const { who, relation, artifact } = about as { who: string; relation: Relation | "member"; artifact: string };
    if (relation === "member") {
      return member(env.DB, who, artifact)
        ? { ok: true as const }
        : { ok: false as const, reason: `${who} isn't a member of ${artifact}. Whoever owns it adds them, with permissions_share.` };
    }
    if (relation === "deployer") {
      return may(env.DB, who, "deployer", artifact)
        ? { ok: true as const }
        : {
            ok: false as const,
            reason: `${who} can't deploy apps for ${artifact}. Whoever can deploys it for them, or its owner lets them, with permissions_share --relation deployer.`,
          };
    }
    const now = await gone(env, artifact);
    if (now) return { ok: false as const, reason: `${artifact} was moved to ${now}. Use that name.` };
    if (may(env.DB, who, relation, artifact)) return { ok: true as const };
    return { ok: false as const, reason: `${who} isn't ${a(relation)} of ${artifact}. Whoever owns it shares it, with permissions_share.` };
  },
});

// ---- Tools ----

const artifact = { type: "string", description: "The artifact's name, such as users/alice/made/notes/7" } as const;
const who = {
  type: "string",
  description: "Who: users/<name>, groups/<name>, everyone, an app's artifact's name, or a link's holder",
} as const;
const relation = { type: "string", enum: ["viewer", "editor", "owner", "deployer", "member", "parent"], description: "The relation" } as const;
const reaching = { type: "string", enum: ["viewer", "editor", "owner"], description: "The relation. viewer if left out" } as const;
const tuple = {
  type: "object",
  properties: { artifact, relation, who },
  required: ["artifact", "relation", "who"],
} as const;
const transferred = {
  type: "object",
  properties: {
    artifact,
    to: { type: "string", description: "Whose it is to be" },
    now: { type: "string", description: "What it's named once it's moved" },
    state: { type: "string", enum: ["moved", "waiting"], description: "waiting for them to accept, or moved" },
  },
  required: ["artifact", "to", "now", "state"],
} as const;
const changesShares = ["shared", "check", "users", "members", "groups"] as const;

type Shares = Env<"DB" | "NETWORK">;

/** Raises unless whoever asks may write or remove a tuple with this relation to the artifact: an owner or an editor shares up to their own relation, and only an owner adds or removes an owner, a member or a parent, or says who deploys apps. */
function shares(env: Env<"DB">, ctx: CallContext, at: string, relation: string) {
  const owner = ["owner", "member", "deployer", "parent"].includes(relation);
  reaches(env.DB, asking(ctx), owner ? "owner" : "editor", at);
}

/**
 * The network and a group are owned only by their owner tuples, so removing the last one leaves nobody who can change
 * who owns it. The network's first owner is its owner whatever tuples say: the `owner` hook writes the tuple again each
 * time the network is set up.
 */
function keepsAnOwner(db: Db, first: string | null, at: string, relation: string, who: string) {
  if (relation !== "owner") return;
  if (at === "network" && first === who) {
    throw new RefusedError(`${who} is the network's first owner, and stays an owner: it's written again each time the network is set up.`);
  }
  if (at !== "network" && !/^groups\/[^/]+$/.test(at)) return;
  const others = rows(db, "select who from tuples where artifact = ? and relation = 'owner' and who != ?", at, who);
  const is = rows(db, "select 1 from tuples where artifact = ? and relation = 'owner' and who = ?", at, who);
  if (others.length === 0 && is.length > 0) throw new RefusedError(`${who} is the last owner of ${at}. Make someone else its owner first.`);
}

/** Who owns the network is the edge's to keep too, as only its owners add a server, which is handed its people's keys. */
async function edgeOwners(env: Shares, change: "add" | "remove", at: string, relation: string, who: string) {
  if (at === "network" && relation === "owner" && env.NETWORK.address && who.startsWith("users/")) {
    await env.NETWORK.setOwner(change, who as `users/${string}`);
  }
}

export const share = mutation({
  description: "Writes a relation tuple: who has which relation to an artifact",
  changes: changesShares,
  args: tuple,
  returns: tuple,
  async handler(args, env: Shares, ctx) {
    shares(env, ctx, args.artifact, args.relation);
    await edgeOwners(env, "add", args.artifact, args.relation, args.who);
    shares(env, ctx, args.artifact, args.relation);
    env.DB.sql.exec("insert or ignore into tuples (artifact, relation, who) values (?, ?, ?)", args.artifact, args.relation, args.who);
    return { artifact: args.artifact, relation: args.relation, who: args.who };
  },
});

export const unshare = mutation({
  description: "Removes a relation tuple, if it's there",
  changes: changesShares,
  args: tuple,
  returns: tuple,
  async handler(args, env: Shares, ctx) {
    const first = await env.NETWORK.firstOwner();
    shares(env, ctx, args.artifact, args.relation);
    keepsAnOwner(env.DB, first, args.artifact, args.relation, args.who);
    await edgeOwners(env, "remove", args.artifact, args.relation, args.who);
    shares(env, ctx, args.artifact, args.relation);
    keepsAnOwner(env.DB, first, args.artifact, args.relation, args.who);
    env.DB.sql.exec("delete from tuples where artifact = ? and relation = ? and who = ?", args.artifact, args.relation, args.who);
    return { artifact: args.artifact, relation: args.relation, who: args.who };
  },
});

export const shared = query({
  description: "Lists an artifact's relation tuples: who it's shared with, and as what",
  args: { type: "object", properties: { artifact }, required: ["artifact"] },
  returns: {
    type: "object",
    properties: {
      tuples: {
        type: "array",
        items: { type: "object", properties: { relation, who }, required: ["relation", "who"] },
      },
    },
    required: ["tuples"],
  },
  handler(args, env: Env<"DB">, ctx) {
    reaches(env.DB, asking(ctx), "viewer", args.artifact);
    const tuples = rows(env.DB, "select relation, who from tuples where artifact = ? order by relation, who", args.artifact);
    return { tuples: tuples.map((row) => ({ relation: text(row.relation), who: text(row.who) })) };
  },
});

export const check = query({
  description: "Says whether someone may reach an artifact",
  args: {
    type: "object",
    properties: { artifact, relation: reaching, who: { ...who, description: "Who. You, if left out" } },
    required: ["artifact"],
  },
  returns: {
    type: "object",
    properties: { who, relation: reaching, artifact, may: { type: "boolean", description: "Whether they may" } },
    required: ["who", "relation", "artifact", "may"],
  },
  handler(args, env: Env<"DB">, ctx) {
    const asked = asking(ctx);
    const target = args.who ?? asked;
    const wanted = (args.relation ?? "viewer") as Relation;
    if (target !== asked) reaches(env.DB, asked, "viewer", args.artifact);
    return { who: target, relation: wanted, artifact: args.artifact, may: may(env.DB, target, wanted, args.artifact) };
  },
});

// Whoever may see an artifact, or is in it, sees who has which relation to it: everyone in the network sees who owns it
// and deploys its apps. A tuple's who is a user, a group, whose members are followed, or everyone.
export const users = query({
  description:
    "Lists the users who have a relation to an artifact, through the groups they're in: who owns the network, or may deploy apps for it",
  args: {
    type: "object",
    properties: { artifact, relation: { ...relation, enum: ["viewer", "editor", "owner", "deployer"] } },
    required: ["artifact", "relation"],
  },
  returns: {
    type: "object",
    properties: { users: { type: "array", items: { type: "string" }, description: "users/<name>, or everyone" } },
    required: ["users"],
  },
  handler(args, env: Env<"DB">, ctx) {
    const asked = asking(ctx);
    if (!(member(env.DB, asked, args.artifact) || may(env.DB, asked, "viewer", args.artifact))) {
      throw new RefusedError(`${asked} isn't in ${args.artifact}, nor sees it, so doesn't see who has it.`);
    }
    return { users: usersWith(env.DB, args.artifact, args.relation as Relation) };
  },
});

export const members = query({
  description: "Lists the users in a group, through the groups in it, or every user the network's tuples name",
  args: {
    type: "object",
    properties: { of: { type: "string", description: "groups/<name>, or network" } },
    required: ["of"],
  },
  returns: {
    type: "object",
    properties: { members: { type: "array", items: { type: "string" }, description: "users/<name>, or everyone" } },
    required: ["members"],
  },
  handler(args, env: Env<"DB">, ctx) {
    const asked = asking(ctx);
    if (args.of === "network") {
      // Every user is in the network, so its members are every user a tuple names, as who or as whose an artifact is.
      if (!isUser(asked)) throw new RefusedError("Only a user lists the network's users.");
      const named = rows(env.DB, "select distinct who as name from tuples union select distinct artifact from tuples");
      const owners = named.map((row) => ownerOf(text(row.name))).filter((one): one is string => one !== null && isUser(one));
      return { members: [...new Set(owners)].sort() };
    }
    if (!args.of.startsWith("groups/")) throw new RefusedError(`${args.of} isn't a group or the network.`);
    if (!(member(env.DB, asked, args.of) || may(env.DB, asked, "viewer", args.of))) {
      throw new RefusedError(`${asked} isn't in ${args.of}, so doesn't see who is.`);
    }
    return { members: followed(env.DB, MEMBERS, [args.of]).filter(isUser).sort() };
  },
});

/** Whoever the network's sign-in lists as in it. */
async function people(env: Env<"APPS">) {
  const everyone = await env.APPS.call<{ people: { who: string }[] }>("sign-in", "everyone", {});
  return everyone.people.map((one) => one.who);
}

// Someone out of the network is in nothing, so their name is free for someone new to join by and inherits none of it.
// Who's in the network is the app that signs people in's to say, so it's asked: it took them out first.
export const forget = mutation({
  description:
    "Removes every tuple naming someone removed from the network as subject: the groups they were in, and what was shared with them. Taking someone out calls it",
  changes: changesShares,
  args: {
    type: "object",
    properties: { who: { type: "string", pattern: "^users/[a-z0-9][a-z0-9.-]*$", description: "Who: users/<name>" } },
    required: ["who"],
  },
  returns: {
    type: "object",
    properties: { who: { type: "string" }, tuples: { type: "integer", description: "How many tuples named them" } },
    required: ["who", "tuples"],
  },
  async handler(args, env: Env<"DB" | "APPS">) {
    if ((await people(env)).includes(args.who)) {
      throw new RefusedError(`${args.who} is in the network. Taking them out with sign-in_remove_person forgets them here too.`);
    }
    const forgotten = rows(env.DB, "delete from tuples where who = ? returning artifact", args.who);
    return { who: args.who, tuples: forgotten.length };
  },
});

// A group is named after what it's called, in lowercase letters, digits and hyphens: The Smiths is groups/the-smiths, and
// Wiśniewski groups/wisniewski. What's called in a script with no such letters (نور, 王家) or starts with a digit gets a name
// of its own, groups/group-<random>, and keeps what it's called.
export const group = mutation({
  description: "Makes a group, with you as its owner and its first member",
  changes: ["groups", "members", "shared", "check", "users"],
  args: {
    type: "object",
    properties: { name: { type: "string", description: "What it's called, as people write it: The Smiths" } },
    required: ["name"],
  },
  returns: {
    type: "object",
    properties: {
      group: { type: "string", description: "groups/<name>" },
      called: { type: "string", description: "What it's called, as people write it" },
    },
    required: ["group", "called"],
  },
  handler(args, env: Env<"DB">, ctx) {
    const called = args.name.trim();
    if (called === "") throw new RefusedError("A group needs a name.");
    const plain = called.normalize("NFD").replace(/\p{Mn}/gu, "").toLowerCase();
    const slug = plain.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const name = /^[a-z]/.test(slug) ? slug : `group-${base32(crypto.getRandomValues(new Uint8Array(5)))}`;
    const made = `groups/${name}`;
    if (rows(env.DB, "select 1 from tuples where artifact = ? limit 1", made).length > 0) {
      throw new RefusedError(`There's a group called ${called} already.`);
    }
    for (const relation of ["owner", "member"]) {
      env.DB.sql.exec("insert into tuples (artifact, relation, who) values (?, ?, ?)", made, relation, asking(ctx));
    }
    env.DB.sql.exec("insert into names (artifact, called) values (?, ?)", made, called);
    return { group: made, called };
  },
});

export const groups = query({
  description: "Lists the groups you're in, each with what it's called, its members and its owners",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      groups: {
        type: "array",
        items: {
          type: "object",
          properties: {
            group: { type: "string", description: "groups/<name>" },
            called: { type: "string", description: "What it's called, as people write it" },
            members: { type: "array", items: { type: "string" } },
            owners: { type: "array", items: { type: "string" } },
          },
          required: ["group", "called", "members", "owners"],
        },
      },
    },
    required: ["groups"],
  },
  handler(_args, env: Env<"DB">, ctx) {
    const asked = asking(ctx);
    const mine = followed(env.DB, GROUPS, [asked]).filter((one) => one !== asked && one.startsWith("groups/")).sort();
    const having = (at: string, relation: string) => rows(env.DB, HAVING, at, relation).map((row) => text(row.who));
    return {
      groups: mine.map((at) => ({
        group: at,
        // A group that sharing with it made, and not `group`, is called what it's named.
        called: text(rows(env.DB, "select called from names where artifact = ?", at)[0]?.called) ?? at.replace("groups/", ""),
        members: having(at, "member"),
        owners: having(at, "owner"),
      })),
    };
  },
});

// ---- Transfers ----

/**
 * What an artifact is called once it's moved to `to`: `<to>/made/<app>/<name>`. Raises for what no app made for someone,
 * for what isn't a user, a group or the network, and for what's `to`'s already.
 */
function renamedTo(at: string, to: string) {
  const found = MADE.exec(at);
  if (!found) throw new RefusedError(`${at} isn't something an app made for someone: users/alice/made/notes/7`);
  const [, from, app, id] = found;
  if (ownerOf(to) !== to) throw new RefusedError(`${to} isn't a user, a group or the network: users/<name>, groups/<name>, network`);
  if (from === to) throw new RefusedError(`${at} is ${whose(to)} already.`);
  return `${to}/made/${app}/${id}`;
}

/** The move of `artifact` that's begun and not finished, if there is one. */
function moving(db: Db, at: string) {
  const row = rows(db, "select receiver, sender from moving where artifact = ?", at)[0];
  return row ? { receiver: text(row.receiver), sender: text(row.sender) } : null;
}

function waitingFor(db: Db, at: string) {
  const row = rows(db, "select receiver, sender from transfers where artifact = ?", at)[0];
  if (!row) throw new RefusedError(`Nothing is waiting to move ${at}. \`transfers\` lists what is.`);
  return { receiver: text(row.receiver), sender: text(row.sender) };
}

/** Raises unless `to` is a user in the network, a group that's made, or the network. */
async function exists(env: Env<"DB" | "APPS">, to: string) {
  let here: boolean;
  if (to.startsWith("users/")) {
    // Whoever sign-in lists, or whom the network's tuples name: a network being built lists nobody.
    here = (await people(env)).includes(to) || (await env.APPS.call<{ members: string[] }>("permissions", "members", { of: "network" })).members.includes(to);
  } else if (to.startsWith("groups/")) {
    here = rows(env.DB, "select 1 from tuples where artifact = ? limit 1", to).length > 0;
  } else {
    here = to === "network";
  }
  if (!here) throw new RefusedError(`${to} isn't in this network.`);
}

/**
 * What of the artifact is where it is now, which `movable` checks it against: its blobs, what's at its new name, whether
 * anything of it is encrypted for its owner, and whether its app hooks the move.
 */
async function facts(env: Env<"ARTIFACTS" | "APPS">, at: string, now: string) {
  const [, owner, app] = MADE.exec(at)!;
  const blobs = await env.ARTIFACTS.list(`${at}/`);
  const installed = await env.APPS.list({ subject: owner as `users/${string}` });
  return {
    owner: owner!,
    app: app!,
    blobs,
    taken: (await env.ARTIFACTS.list(`${now}/`)).length > 0,
    encrypted:
      (await env.ARTIFACTS.list(`${owner}/made/encryption/encrypted/${at}`)).some((path) => path === `${owner}/made/encryption/encrypted/${at}`) ||
      blobs.some((path) => path.startsWith(`${at}/keys/`)),
    hooked: installed.some((one) => one.app === app && one.hooks.includes("permissions.transferred")),
  };
}

/**
 * Raises unless the artifact can be moved to `now` as it is: it's there and not moved already, its app says it can be,
 * nothing is at its new name, and nothing of it is encrypted for its owner, whose key it's under: a key reaches someone
 * else only by their passkey, so it stays where it is.
 */
function movable(db: Db, at: string, now: string, f: Awaited<ReturnType<typeof facts>>, nowName: string | null) {
  const begun = moving(db, at);
  if (begun) throw new RefusedError(`${at} is being moved to ${whom(begun.receiver)}. ${named(begun.sender)} finishes it by asking again.`);
  if (nowName) throw new RefusedError(`${at} was moved to ${nowName} already.`);
  // What an app made may be tied to what it keeps, as the Vault's items are to its database, so only an app that hears
  // of the move (`permissions.transferred`) says it's safe to move what it made.
  if (!f.hooked) {
    throw new RefusedError(
      `${f.app} doesn't say that what it made can be moved to someone else, so ${at} stays ${whose(f.owner)}. An app says so by hooking permissions.transferred.`,
    );
  }
  if (f.blobs.length === 0) throw new RefusedError(`There's nothing at ${at}.`);
  if (f.taken) throw new RefusedError(`${now} is something already. Whoever owns it renames or removes it first.`);
  if (f.encrypted) {
    throw new RefusedError(
      `${at} is encrypted, and its key is ${whose(f.owner)}. A key reaches someone else only by their passkey and nothing hands one on yet, so it stays ${whose(f.owner)}.`,
    );
  }
}

/** Tells each of them, as the network does, so whoever asks needn't share a group with them. Sent for the artifact's own app so a tap opens the app the text names (such as Git Repos), not Permissions. */
async function told(env: Env<"NOTIFY">, users: readonly string[], at: string, title: string, body: string) {
  const app = MADE.exec(at)?.[2];
  for (const to of users) {
    await env.NOTIFY.send({ title, body, subject: to as `users/${string}`, ...(app ? { url: `one://${app}` } : {}) });
  }
}

/**
 * Moves the artifact, which `moving` says is begun: its blobs to the new name, then its tuples and where it went, and what
 * waited for it is done. Then every app that hooks the move is told. Each part runs the same again where a move cut short
 * is asked again.
 */
async function moveTo(env: Env<"DB" | "ARTIFACTS" | "HOOKS">, at: string, to: string, now: string) {
  const from = ownerOf(at)!;
  await env.ARTIFACTS.move(`${at}/`, `${now}/`);
  env.DB.transactionSync(() => {
    const rename = (column: string) => `? || substr(${column}, length(?) + 1)`;
    env.DB.sql.exec(`update or replace tuples set artifact = ${rename("artifact")} where ${under("artifact")}`, now, at, at, at, at);
    env.DB.sql.exec(`update or replace tuples set who = ${rename("who")} where relation = 'parent' and ${under("who")}`, now, at, at, at, at);
    // Whoever it was whose, and whoever it's whose now, have it by its name: a tuple that says so is no more than that.
    env.DB.sql.exec(`delete from tuples where relation = 'owner' and who in (?, ?) and ${under("artifact")}`, from, to, now, now, now);
    env.DB.sql.exec("delete from moved where old = ?", now);
    env.DB.sql.exec("update moved set new = ? where new = ?", now, at);
    env.DB.sql.exec("insert or replace into moved (old, new) values (?, ?)", at, now);
    env.DB.sql.exec("delete from transfers where artifact = ?", at);
  });
  // An app that hooks the move and doesn't hear it fails the call, saying which: the move stays begun, so asking again
  // tells the apps again, and finishes it once they all hear.
  await env.HOOKS.collect("permissions.transferred", { artifact: at, to: now }, { subject: to as Subject });
  env.DB.sql.exec("delete from moving where artifact = ?", at);
}

type Mover = Env<"DB" | "ARTIFACTS" | "APPS" | "HOOKS" | "NOTIFY">;

// An artifact's owner moves it, and so does the network's, to anyone. Whoever it's to be, if it isn't the caller's to give
// it to, accepts it first. It goes to the new owner's place by the same name, `<owner>/made/<app>/<name>`.
export const transfer = mutation({
  description:
    "Moves something an app made to another owner, a person, a group or the network, who it's then `<owner>/made/<app>/<name>` of: its history, its other shares and its links go with it, and its old name says where it went. Its owner moves it, and the network's owner moves anything, to anyone at once. Anyone else's waits for whoever it's to be moved to to `accept` it. Whatever is encrypted for its owner isn't moved: the key stays theirs",
  changes: ["transfers", "shared", "check", "users"],
  args: {
    type: "object",
    properties: {
      artifact: { type: "string", description: "What an app made, as its app names it: users/alice/made/notes/7" },
      to: { type: "string", description: "Whose it is to be: users/<name>, groups/<name> or network" },
    },
    required: ["artifact", "to"],
  },
  returns: transferred,
  async handler(args, env: Mover, ctx) {
    const by = asking(ctx);
    const now = renamedTo(args.artifact, args.to);
    await exists(env, args.to);
    const f = await facts(env, args.artifact, now);
    const movedTo = await gone(env, args.artifact);

    const { waits, to: heard } = env.DB.transactionSync(() => {
      const begun = moving(env.DB, args.artifact);
      let waits = false;
      if (!(begun && begun.receiver === args.to && begun.sender === by)) {
        reaches(env.DB, by, "owner", args.artifact);
        movable(env.DB, args.artifact, now, f, movedTo);
        waits = !mine(env.DB, by, args.to);
      }
      if (waits) {
        env.DB.sql.exec("insert or replace into transfers (artifact, receiver, sender, at) values (?, ?, ?, ?)", args.artifact, args.to, by, Date.now());
      } else {
        env.DB.sql.exec("insert or replace into moving (artifact, receiver, sender) values (?, ?, ?)", args.artifact, args.to, by);
      }
      return { waits, to: receivers(env.DB, args.to).filter((one) => one !== by) };
    });

    if (waits) {
      await told(env, heard, args.artifact, `${named(by)} wants to move ${short(args.artifact)} to ${whom(args.to)}`, `Accept it, or decline it, in ${appOf(args.artifact)}.`);
      return { artifact: args.artifact, to: args.to, now, state: "waiting" as const };
    }
    await moveTo(env, args.artifact, args.to, now);
    await told(
      env,
      heard,
      args.artifact,
      `${short(args.artifact)} is ${args.to.startsWith("users/") ? "yours" : whose(args.to)} now`,
      `${named(by)} moved it to ${whom(args.to)}. It's at ${now}.`,
    );
    return { artifact: args.artifact, to: args.to, now, state: "moved" as const };
  },
});

export const transfers = query({
  description: "Lists the transfers waiting to be accepted that you asked for, or that are to you or a group you own",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      transfers: {
        type: "array",
        items: {
          ...transferred,
          properties: { ...transferred.properties, by: { type: "string", description: "Who asked for it" } },
        },
      },
    },
    required: ["transfers"],
  },
  handler(_args, env: Env<"DB">, ctx) {
    const by = asking(ctx);
    const waiting = rows(env.DB, "select artifact, receiver, sender from transfers order by at");
    return {
      transfers: waiting
        .filter((row) => text(row.sender) === by || mine(env.DB, by, text(row.receiver)))
        .map((row) => ({
          artifact: text(row.artifact),
          to: text(row.receiver),
          now: renamedTo(text(row.artifact), text(row.receiver)),
          state: "waiting" as const,
          by: text(row.sender),
        })),
    };
  },
});

export const accept = mutation({
  description: "Accepts a transfer waiting for you, or a group you own: it's moved to them now",
  changes: ["transfers", "shared", "check", "users"],
  args: { type: "object", properties: { artifact }, required: ["artifact"] },
  returns: transferred,
  async handler(args, env: Mover, ctx) {
    const by = asking(ctx);
    const begunBefore = moving(env.DB, args.artifact);
    const wanted = begunBefore ?? waitingFor(env.DB, args.artifact);
    if (!mine(env.DB, by, wanted.receiver)) throw new RefusedError(`Only ${whom(wanted.receiver)}, or whoever owns it, accepts ${args.artifact}.`);
    const now = renamedTo(args.artifact, wanted.receiver);
    if (!begunBefore) {
      if (!may(env.DB, wanted.sender, "owner", args.artifact)) {
        throw new RefusedError(`${wanted.sender} doesn't own ${args.artifact} any more, so it isn't theirs to move.`);
      }
      const f = await facts(env, args.artifact, now);
      const movedTo = await gone(env, args.artifact);
      env.DB.transactionSync(() => {
        const still = waitingFor(env.DB, args.artifact);
        if (still.receiver !== wanted.receiver || still.sender !== wanted.sender) {
          throw new RefusedError(`Nothing is waiting to move ${args.artifact}. \`transfers\` lists what is.`);
        }
        if (!mine(env.DB, by, still.receiver)) {
          throw new RefusedError(`Only ${whom(still.receiver)}, or whoever owns it, accepts ${args.artifact}.`);
        }
        if (!may(env.DB, still.sender, "owner", args.artifact)) {
          throw new RefusedError(`${still.sender} doesn't own ${args.artifact} any more, so it isn't theirs to move.`);
        }
        movable(env.DB, args.artifact, now, f, movedTo);
        env.DB.sql.exec("insert into moving (artifact, receiver, sender) values (?, ?, ?)", args.artifact, still.receiver, still.sender);
      });
    }
    await moveTo(env, args.artifact, wanted.receiver, now);
    await told(env, [wanted.sender].filter((one) => one !== by), args.artifact, `${short(args.artifact)} was moved to ${whom(wanted.receiver)}`, `${named(by)} accepted it. It's at ${now}.`);
    return { artifact: args.artifact, to: wanted.receiver, now, state: "moved" as const };
  },
});

export const decline = mutation({
  description: "Declines a transfer waiting for you or a group you own, or takes back one you asked for",
  changes: ["transfers"],
  args: { type: "object", properties: { artifact }, required: ["artifact"] },
  returns: { type: "object", properties: { artifact }, required: ["artifact"] },
  async handler(args, env: Env<"DB" | "NOTIFY">, ctx) {
    const by = asking(ctx);
    const { receiver, sender } = waitingFor(env.DB, args.artifact);
    if (by !== sender && !mine(env.DB, by, receiver)) {
      throw new RefusedError(`Only ${named(sender)}, who asked for it, or ${whom(receiver)}, or whoever owns it, declines ${args.artifact}.`);
    }
    env.DB.sql.exec("delete from transfers where artifact = ?", args.artifact);
    await told(env, [sender].filter((one) => one !== by), args.artifact, `${short(args.artifact)} wasn't moved to ${whom(receiver)}`, `${named(by)} declined it.`);
    return { artifact: args.artifact };
  },
});

// The link is random, after whose the artifact is, and the tuple names it by its hash, as the platform names whoever shows
// it. So the tuples don't hold the link, and nothing but the link gives it.
export const link = mutation({
  description: "Makes a sharing link to an artifact. Whoever holds it reaches the artifact without signing in",
  changes: ["shared", "check"],
  args: {
    type: "object",
    properties: {
      artifact,
      relation: { type: "string", enum: ["viewer", "editor"], description: "What its holder is. viewer if left out" },
    },
    required: ["artifact"],
  },
  returns: {
    type: "object",
    properties: {
      link: { type: "string", description: "The link, which its holder shows: keep it as a secret" },
      who: { type: "string", description: "Its holder, as tuples name them" },
      relation: { type: "string", enum: ["viewer", "editor"] },
      artifact,
    },
    required: ["link", "who", "relation", "artifact"],
  },
  async handler(args, env: Env<"DB">, ctx) {
    const wanted = args.relation ?? "viewer";
    const owner = ownerOf(args.artifact);
    if (!owner) throw new RefusedError(`${args.artifact} has no owner, so no link leads to it.`);
    const made = `${owner}/${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
    const holding = await holder(made);
    shares(env, ctx, args.artifact, wanted);
    env.DB.sql.exec("insert into tuples (artifact, relation, who) values (?, ?, ?)", args.artifact, wanted, holding);
    return { link: made, who: holding, relation: wanted, artifact: args.artifact };
  },
});
