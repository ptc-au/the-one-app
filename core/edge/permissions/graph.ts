// Permissions' rules, as the network's relation tuples (`artifact`, `relation`, `who`) say them, over SQL alone: who is
// in which group, who may do what to an artifact, and the steps of moving an artifact to another owner. Pure: nothing
// here reads the time, a bucket or the network, so `graph.test.ts` runs this very code
// (`permissions.ts` gives it a Durable Object's SQLite, `tools.ts` the I/O the tools need). The words and the tuples
// are those of `core/runtime/src/serve/permissions.rs`, which this replaces on Workers.

/** A row, as SQLite answers one. */
export type Row = Record<string, unknown>;

/** The SQL these rules read and write: a Durable Object's `ctx.storage.sql`, or a fake one. */
export type Sql = { exec(query: string, ...params: unknown[]): Row[] };

/** What a tool answers where it refuses: `RefusedError`, as `refused()` in `permissions.rs` says it. */
export class Refused extends Error {
  constructor(why: string) {
    super(why);
    this.name = "RefusedError";
  }
}

/** The 7 migrations of the network's `permissions` database, as `permissions.rs`'s `SCHEMA`. The last is `deleted`: what Soft Delete has deleted, which `reach` refuses. */
export const SCHEMA = [
  `create table tuples (
     artifact text not null, relation text not null, who text not null, primary key (artifact, relation, who)
   ) without rowid`,
  "create index tuples_by_who on tuples (who, relation)",
  "create table names (artifact text primary key, called text not null) without rowid",
  "create table transfers (artifact text primary key, receiver text not null, sender text not null, at integer not null) without rowid",
  "create table moved (old text primary key, new text not null) without rowid",
  "create table moving (artifact text primary key, receiver text not null, sender text not null) without rowid",
  "create table deleted (artifact text primary key, at integer not null) without rowid",
];

const MADE = /^(users\/[^/]+|groups\/[^/]+|network)\/made\/([^/]+)\/([A-Za-z0-9_-]+)$/;
const GROUP_ARTIFACT = /^groups\/[^/]+$/;
export const USER_NAME = /^users\/[a-z0-9][a-z0-9.-]*$/;

const GROUPS = "select artifact as next from tuples where relation = 'member' and who = ?";
const PARENTS = "select who as next from tuples where relation = 'parent' and artifact = ?";
const MEMBERS = "select who as next from tuples where relation = 'member' and artifact = ?";
export const HAVING = "select who from tuples where artifact = ? and relation = ? order by who";

/** What each relation is satisfied by: an owner is an editor, an editor is a viewer, a deployer is deployer or owner. */
export function enough(relation: string): [string, string, string] | null {
  switch (relation) {
    case "viewer": return ["viewer", "editor", "owner"];
    case "editor": return ["editor", "owner", "owner"];
    case "owner": return ["owner", "owner", "owner"];
    case "deployer": return ["deployer", "owner", "owner"];
    default: return null;
  }
}

/** Whose `name` is: `users/<who>`, `groups/<who>`, or `network`. */
export function ownerOf(name: string): string | null {
  const [kind, who] = name.split("/");
  if ((kind === "users" || kind === "groups") && who) return `${kind}/${who}`;
  return kind === "network" ? "network" : null;
}

export function isLink(who: string): boolean {
  if (who.startsWith("links/")) {
    const rest = who.slice("links/".length);
    return rest !== "" && !rest.includes("/");
  }
  const at = who.lastIndexOf("/links/");
  if (at < 0) return false;
  const rest = who.slice(at + "/links/".length);
  return rest !== "" && !rest.includes("/");
}

/** A user is in the network, as the holder of a link that leads to what's theirs isn't. */
export const isUser = (who: string) => who.startsWith("users/") && !isLink(who);

/** Prefix owned by `who` without an explicit tuple: all of a user's, and what was made for a group or the network. */
export const theirs = (who: string) => (who.startsWith("users/") ? `${who}/` : `${who}/made/`);

/** The artifact and what it's in by its name, ending at `network`. */
export function up(artifact: string): string[] {
  const parts = artifact.split("/");
  const names: string[] = [];
  for (let n = parts.length; n >= 2; n--) {
    const joined = parts.slice(0, n).join("/");
    if (!names.includes(joined)) names.push(joined);
  }
  if (!names.includes("network")) names.push("network");
  return names;
}

/** SQL for a column that is `value` or inside it. */
const under = (column: string) => `(${column} = ? or substr(${column}, 1, length(?) + 1) = ? || '/')`;

export function short(artifact: string): string {
  const parts = artifact.split("/");
  return parts.length >= 2 ? parts.slice(-2).join("/") : artifact;
}

export function appOf(artifact: string): string {
  const parts = artifact.split("/");
  const seg = parts.length >= 2 ? parts[parts.length - 2] : "";
  return seg.split("-").map((word) => (word ? word[0].toUpperCase() + word.slice(1) : "")).join(" ");
}

export const named = (who: string) => who.split("/").at(-1)!;

export function whom(who: string): string {
  if (who === "network") return "the network";
  if (who.startsWith("groups/")) return `the ${named(who)} group`;
  return named(who);
}

export const whose = (who: string) => `${whom(who)}'s`;

export const article = (relation: string) => (relation === "owner" || relation === "editor" ? `an ${relation}` : `a ${relation}`);

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32 in lowercase, without padding. */
export function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = ((value << 8) | byte) >>> 0;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** A group's name from what it's called, in `a-z0-9` words joined by `-`, or `group-<random>` where it has none. */
export function groupSlug(called: string, random: Uint8Array): string {
  const plain = called.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  let slug = "";
  let dash = false;
  for (const c of plain) {
    if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9")) {
      if (dash && slug !== "") slug += "-";
      dash = false;
      slug += c;
    } else dash = true;
  }
  return /^[a-z]/.test(slug) ? slug : `group-${base32(random)}`;
}

/** The principal of a call, as `Principal` in `core/runtime/src/serve/mod.rs`. */
export type Principal = { actor: string | null; subject: string | null; caller: { kind?: string; user?: string; link?: string; agent?: boolean; app?: string; client?: { signed?: unknown } } | null };

/** Whoever asks: the call's person or link, or whoever it runs for where nobody asked, as for housekeeping. */
export function asking(who: Principal): string {
  const caller = who.caller ?? {};
  if (caller.kind === "person") return caller.user ?? "network";
  if (caller.kind === "link") return caller.link ?? "network";
  return who.subject ?? "network";
}

const text = (row: Row, key: string) => (typeof row[key] === "string" ? (row[key] as string) : "");

// ---- Graph queries ----

export function followed(sql: Sql, next: string, from: string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const todo = [...from];
  for (let one = todo.shift(); one !== undefined; one = todo.shift()) {
    if (seen.has(one)) continue;
    seen.add(one);
    found.push(one);
    for (const row of sql.exec(next, one)) {
      const more = text(row, "next");
      if (more) todo.push(more);
    }
  }
  return found;
}

export const groupsOf = (sql: Sql, who: string) => [...new Set(followed(sql, GROUPS, [who]).filter((one) => one.startsWith("groups/")))].sort();

/** Whether `who` is in `of`: every user in the network, and a scope in itself. */
export function member(sql: Sql, who: string, of: string): boolean {
  // A network app's scheduled job runs for the network, with nobody asking, and asks about the network: what a scope
  // is, it's in.
  if (who === of) return true;
  if (of === "network" && isUser(who)) return true;
  return followed(sql, GROUPS, [who]).some((one) => one === of);
}

export function may(sql: Sql, who: string, relation: string, artifact: string): boolean {
  const en = enough(relation);
  if (!en) return false;
  const whos = followed(sql, GROUPS, isUser(who) ? [who, "everyone"] : [who]);
  const memberOf = whos.filter((one) => one !== who);
  if (isUser(who)) memberOf.push("network");
  const places = followed(sql, PARENTS, up(artifact));
  const own = theirs(who);
  for (const at of places) {
    if (at.startsWith(own)) return true;
    if (relation === "viewer" && memberOf.some((one) => at.startsWith(theirs(one)))) return true;
    for (const one of whos) {
      if (sql.exec("select 1 from tuples where artifact = ? and who = ? and relation in (?, ?, ?) limit 1", at, one, en[0], en[1], en[2]).length > 0) return true;
    }
  }
  return false;
}

/** The first of `artifact` and what it's in that Soft Delete has deleted, or `null`. */
export function deletedAt(sql: Sql, artifact: string): string | null {
  const names = up(artifact);
  return (sql.exec(`select artifact from deleted where artifact in (${names.map(() => "?").join(", ")}) limit 1`, ...names)[0]?.artifact as string | undefined) ?? null;
}

export function usersWith(sql: Sql, artifact: string, relation: string): string[] {
  const en = enough(relation);
  if (!en) return [];
  const seeds: string[] = [];
  for (const at of followed(sql, PARENTS, up(artifact))) {
    for (const row of sql.exec("select who as next from tuples where artifact = ? and relation in (?, ?, ?)", at, en[0], en[1], en[2])) {
      const w = text(row, "next");
      if (w) seeds.push(w);
    }
  }
  return [...new Set(followed(sql, MEMBERS, seeds).filter((one) => isUser(one) || one === "everyone"))].sort();
}

/** The users the network has, as the tuples name them. */
export function usersNamed(sql: Sql): string[] {
  const rows = sql.exec("select distinct who as name from tuples union select distinct artifact from tuples");
  return [...new Set(rows.map((r) => ownerOf(text(r, "name"))).filter((o): o is string => o !== null && isUser(o)))].sort();
}

export function reachesTx(sql: Sql, who: string, relation: string, artifact: string): void {
  if (!may(sql, who, relation, artifact)) throw new Refused(`${who} isn't ${article(relation)} of ${artifact}.`);
}

/** Whether `asker` may share `at` as `relation`: an owner for the ones that decide who's in, else an editor. */
export function sharesTx(sql: Sql, asker: string, at: string, relation: string): void {
  reachesTx(sql, asker, ["owner", "member", "deployer", "parent"].includes(relation) ? "owner" : "editor", at);
}

/** A group, and the network, keep an owner: the last isn't taken away, nor the first owner of the network. */
export function keepsAnOwner(sql: Sql, first: string | null, at: string, relation: string, who: string): void {
  if (relation !== "owner") return;
  if (at === "network" && first === who) {
    throw new Refused(`${who} is the network's first owner, and stays an owner: it's written again each time the network is set up.`);
  }
  if (at !== "network" && !GROUP_ARTIFACT.test(at)) return;
  const others = sql.exec("select who from tuples where artifact = ? and relation = 'owner' and who != ?", at, who);
  const is = sql.exec("select 1 from tuples where artifact = ? and relation = 'owner' and who = ?", at, who);
  if (others.length === 0 && is.length > 0) throw new Refused(`${who} is the last owner of ${at}. Make someone else its owner first.`);
}

export const mine = (sql: Sql, who: string, to: string) => who === to || may(sql, who, "owner", to);

export function receivers(sql: Sql, to: string): string[] {
  return to.startsWith("users/") ? [to] : usersWith(sql, to, "owner").filter(isUser);
}

/** Where `artifact` may have moved to, by the `moved` table: `(old, new)` candidates, which the bucket confirms (`gone`). */
export function movedCandidates(sql: Sql, artifact: string): [string, string][] {
  const names = up(artifact);
  const rows = sql.exec(`select old, new from moved where old in (${names.map(() => "?").join(", ")})`, ...names);
  return rows.map((r) => [text(r, "old"), text(r, "new")]);
}

// ---- Transfers ----

export type Moving = { receiver: string; sender: string };

/** What the bucket and the apps say of an artifact about to move (`TransferFacts`). */
export type TransferFacts = { owner: string; app: string; blobs: string[]; taken: boolean; encrypted: boolean; hooked: boolean };

/** What an artifact is called once moved to `to`: `<to>/made/<app>/<id>`. */
export function renamedTo(at: string, to: string): string {
  const caps = MADE.exec(at);
  if (!caps) throw new Refused(`${at} isn't something an app made for someone: users/alice/made/notes/7`);
  const [, from, app, id] = caps;
  if (ownerOf(to) !== to) throw new Refused(`${to} isn't a user, a group or the network: users/<name>, groups/<name>, network`);
  if (from === to) throw new Refused(`${at} is ${whose(to)} already.`);
  return `${to}/made/${app}/${id}`;
}

export const madeBy = (at: string) => MADE.exec(at);

export function movingTx(sql: Sql, at: string): Moving | null {
  const row = sql.exec("select receiver, sender from moving where artifact = ?", at)[0];
  return row ? { receiver: text(row, "receiver"), sender: text(row, "sender") } : null;
}

export function waitingForTx(sql: Sql, at: string): Moving {
  const row = sql.exec("select receiver, sender from transfers where artifact = ?", at)[0];
  if (!row) throw new Refused(`Nothing is waiting to move ${at}. \`transfers\` lists what is.`);
  return { receiver: text(row, "receiver"), sender: text(row, "sender") };
}

export function movable(sql: Sql, at: string, now: string, f: TransferFacts, movedTo: string | null): void {
  const begun = movingTx(sql, at);
  if (begun) throw new Refused(`${at} is being moved to ${whom(begun.receiver)}. ${named(begun.sender)} finishes it by asking again.`);
  if (movedTo) throw new Refused(`${at} was moved to ${movedTo} already.`);
  if (!f.hooked) {
    throw new Refused(`${f.app} doesn't say that what it made can be moved to someone else, so ${at} stays ${whose(f.owner)}. An app says so by hooking permissions.transferred.`);
  }
  if (f.blobs.length === 0) throw new Refused(`There's nothing at ${at}.`);
  if (f.taken) throw new Refused(`${now} is something already. Whoever owns it renames or removes it first.`);
  if (f.encrypted) {
    throw new Refused(`${at} is encrypted, and its key is ${whose(f.owner)}. A key reaches someone else only by their passkey and nothing hands one on yet, so it stays ${whose(f.owner)}.`);
  }
}

/** Applies the tuple, moved and transfers updates of moving `at` to `now` (for `to`) in one transaction; the same again after a crash is the same. */
export function moveTuplesTx(sql: Sql, at: string, to: string, now: string): void {
  const from = ownerOf(at) ?? "";
  const rename = (col: string) => `? || substr(${col}, length(?) + 1)`;
  sql.exec(`update or replace tuples set artifact = ${rename("artifact")} where ${under("artifact")}`, now, at, at, at, at);
  sql.exec(`update or replace tuples set who = ${rename("who")} where relation = 'parent' and ${under("who")}`, now, at, at, at, at);
  sql.exec(`delete from tuples where relation = 'owner' and who in (?, ?) and ${under("artifact")}`, from, to, now, now, now);
  sql.exec("delete from moved where old = ?", now);
  sql.exec("update moved set new = ? where new = ?", now, at);
  sql.exec("insert or replace into moved (old, new) values (?, ?)", at, now);
  sql.exec("delete from transfers where artifact = ?", at);
}

/** Rewrites every tuple, moved and transfer row naming `old` to `to`. */
export function renameTx(sql: Sql, old: string, to: string): void {
  for (const [table, column] of [["deleted", "artifact"], ["tuples", "artifact"], ["tuples", "who"], ["moved", "old"], ["moved", "new"], ["transfers", "artifact"], ["transfers", "receiver"], ["transfers", "sender"]]) {
    sql.exec(`update or replace ${table} set ${column} = ? || substr(${column}, length(?) + 1) where ${under(column)}`, to, old, old, old, old);
  }
}
