// What Permissions does: the checks the network's front door asks (`reach`, `groupsOf`) and the 14 `permissions_*`
// tools, as `serve/permissions.rs` has them on a server, over `Host`: its database in transactions, the bucket where
// an artifact's blobs move, and the platform (the apps and hooks that live on a server). Each step that touches more
// than one of those is its own transaction, as there, so one cut short is finished by asking again.
import {
  HAVING, Refused, deletedAt, USER_NAME, appOf, article, asking, enough, followed, groupSlug, groupsOf, isUser, keepsAnOwner, madeBy, may, member, mine, movable, movedCandidates, movingTx,
  moveTuplesTx, named, ownerOf, receivers, reachesTx, renameTx, renamedTo, sharesTx, short, usersNamed, usersWith, waitingForTx, whom, whose,
  type Moving, type Principal, type Row, type Sql, type TransferFacts,
} from "./graph.ts";

/** What the tools reach outside their database. */
export type Host = {
  /** Runs `work` on the database in one transaction, which what it throws undoes. */
  transaction<T>(work: (sql: Sql) => T): T;
  bucket: {
    /** The keys that start with `prefix`. */
    list(prefix: string): Promise<string[]>;
    /** Moves every blob under `from` to the same name under `to`: one already there is left if it's the same, and one that isn't stops it (`bindings::moved`). */
    moved(from: string, to: string): Promise<void>;
  };
  /** What a server answers of the platform (`one/platform`, as `app` permissions), for `who`. */
  platform(what: string, args: unknown, who: Principal): Promise<any>;
};

const text = (row: Row, key: string) => (typeof row[key] === "string" ? (row[key] as string) : "");
const refused = (why: string) => new Refused(why);

/** The first group's name that's taken, which a call's random bytes make unlikely. */
const sha256hex = async (data: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The holder of a sharing link, as tuples name it (`link_holder` in `serve/mod.rs`). */
async function linkHolder(link: string): Promise<string> {
  const [first, second] = link.split("/");
  const owner = first === "network" ? "network" : first === "users" || first === "groups" ? (second ? `${first}/${second}` : null) : null;
  const hash = await sha256hex(link);
  return owner ? `${owner}/links/${hash}` : `links/${hash}`;
}

const base64url = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });

// ---- What the front door asks ----

/** Why `who` isn't `relation` of `artifact`, or `null` where they are: as `permissions_reach` in `permissions.rs` words it. */
export async function reach(host: Host, who: string, relation: string, artifact: string): Promise<string | null> {
  type Check = { ok: true } | { deny: string } | { moved: [string, string][]; allowed: boolean };
  const check = host.transaction((sql): Check => {
    if (relation === "member") {
      return member(sql, who, artifact) ? { ok: true } : { deny: `${who} isn't a member of ${artifact}. Whoever owns it adds them, with permissions_share.` };
    }
    if (relation === "deployer") {
      return may(sql, who, "deployer", artifact)
        ? { ok: true }
        : { deny: `${who} can't deploy apps for ${artifact}. Whoever can deploys it for them, or its owner lets them, with permissions_share --relation deployer.` };
    }
    const deleted = deletedAt(sql, artifact);
    if (deleted !== null) return { deny: `${deleted} is in Recently Deleted. \`soft-delete restore\` brings it back, and nothing else reaches it until then.` };
    const moved = movedCandidates(sql, artifact);
    const allowed = may(sql, who, relation, artifact);
    if (moved.length === 0) return allowed ? { ok: true } : { deny: `${who} isn't ${article(relation)} of ${artifact}. Whoever owns it shares it, with permissions_share.` };
    return { moved, allowed };
  });
  if ("ok" in check) return null;
  if ("deny" in check) return check.deny;
  const now = await gone(host, check.moved, artifact);
  if (now) return `${artifact} was moved to ${now}. Use that name.`;
  return check.allowed ? null : `${who} isn't ${article(relation)} of ${artifact}. Whoever owns it shares it, with permissions_share.`;
}

/** Where `artifact` moved to, if nothing new has been made at its old name since. */
async function gone(host: Host, candidates: [string, string][], artifact: string): Promise<string | null> {
  for (const [old, now] of candidates) {
    if ((await host.bucket.list(`${old}/`)).length === 0) return `${now}${artifact.slice(old.length)}`;
  }
  return null;
}

export const groupsOfWho = (host: Host, who: string) => host.transaction((sql) => groupsOf(sql, who));

/** Gives the network's first owner their `('network', 'owner', who)` tuple, as it's set up (`network.rs::set_up`). */
export async function ensureOwner(host: Host, who: string): Promise<void> {
  const first = await host.platform("network.firstOwner", {}, housekeeping());
  if (first !== who) throw new Error(`${who} isn't the network's first owner`);
  host.transaction((sql) => void sql.exec("insert or ignore into tuples (artifact, relation, who) values ('network', 'owner', ?)", who));
}

/** Soft Delete's: `reach` refuses `artifacts` from `at` on, or stops refusing them where `at` is `null`. */
export const setDeleted = (host: Host, artifacts: string[], at: number | null) =>
  host.transaction((sql) => {
    for (const artifact of artifacts) {
      if (at === null) sql.exec("delete from deleted where artifact = ?", artifact);
      else sql.exec("insert or replace into deleted (artifact, at) values (?, ?)", artifact, at);
    }
  });

export const renamed = (host: Host, old: string, to: string) => host.transaction((sql) => renameTx(sql, old, to));

export const housekeeping = (): Principal => ({ actor: null, subject: "network", caller: { kind: "housekeeping" } });

// ---- Side effects on the apps ----

/** Whom the network's Sign-In has, as `sign_in_people`. */
async function signInPeople(host: Host, who: Principal): Promise<string[]> {
  const everyone = await host.platform("apps.call", { app: "sign-in", tool: "everyone", args: {} }, who);
  return ((everyone?.people ?? []) as { who?: string }[]).map((p) => p.who).filter((w): w is string => typeof w === "string");
}

async function existsTarget(host: Host, to: string, who: Principal): Promise<void> {
  let here: boolean;
  if (to.startsWith("users/")) {
    const people = await signInPeople(host, who).catch(() => [] as string[]);
    here = people.includes(to) || host.transaction((sql) => usersNamed(sql).includes(to));
  } else if (to.startsWith("groups/")) {
    here = host.transaction((sql) => sql.exec("select 1 from tuples where artifact = ? limit 1", to).length > 0);
  } else here = to === "network";
  if (!here) throw refused(`${to} isn't in this network.`);
}

async function transferFacts(host: Host, at: string, now: string): Promise<TransferFacts> {
  const caps = madeBy(at);
  if (!caps) throw refused(`${at} isn't something an app made`);
  const [, owner, app] = caps;
  const hooked = (await host.platform("permissions.transferHooked", { app, owner }, housekeeping())) === true;
  const blobs = await host.bucket.list(`${at}/`);
  const taken = (await host.bucket.list(`${now}/`)).length > 0;
  const marker = `${owner}/made/encryption/encrypted/${at}`;
  const encrypted = (await host.bucket.list(marker)).includes(marker) || blobs.some((p) => p.startsWith(`${at}/keys/`));
  return { owner, app, blobs, taken, encrypted, hooked };
}

async function transferGone(host: Host, at: string): Promise<string | null> {
  const candidates = host.transaction((sql) => movedCandidates(sql, at));
  return candidates.length === 0 ? null : gone(host, candidates, at);
}

async function notifyUsers(host: Host, users: string[], at: string, title: string, body: string, who: Principal): Promise<void> {
  const app = madeBy(at)?.[2];
  for (const to of users) {
    const asked: Record<string, unknown> = { title, text: body, to };
    if (app) asked.url = `one://${app}`;
    await host.platform("apps.call", { app: "notifications", tool: "send", args: asked }, who).catch(() => {});
  }
}

async function moveTo(host: Host, at: string, to: string, now: string): Promise<void> {
  await host.bucket.moved(`${at}/`, `${now}/`);
  host.transaction((sql) => moveTuplesTx(sql, at, to, now));
  await host.platform("hooks.collect", { hook: "permissions.transferred", about: { artifact: at, to: now }, subject: to }, { ...housekeeping(), subject: to });
  host.transaction((sql) => void sql.exec("delete from moving where artifact = ?", at));
}

/** Tells the network's edge `owner` is added or removed, where the network's owners change. */
async function edgeOwners(host: Host, change: "add" | "remove", at: string, relation: string, target: string, who: Principal): Promise<void> {
  if (at === "network" && relation === "owner" && target.startsWith("users/")) await host.platform("network.setOwner", { change, owner: target, signed: who.caller?.client?.signed }, who);
}

// ---- The tools ----

/** A `permissions_*` tool (`tool` without the prefix): its answer, or a refusal as `Refused`. */
export async function tool(host: Host, name: string, args: Record<string, unknown>, who: Principal): Promise<unknown> {
  const asker = asking(who);
  const arg = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  switch (name) {
    case "share": {
      const [artifact, relation, target] = [arg("artifact"), arg("relation"), arg("who")];
      host.transaction((sql) => sharesTx(sql, asker, artifact, relation));
      await edgeOwners(host, "add", artifact, relation, target, who);
      host.transaction((sql) => {
        sharesTx(sql, asker, artifact, relation);
        sql.exec("insert or ignore into tuples (artifact, relation, who) values (?, ?, ?)", artifact, relation, target);
      });
      return { artifact, relation, who: target };
    }
    case "unshare": {
      const [artifact, relation, target] = [arg("artifact"), arg("relation"), arg("who")];
      const first = (await host.platform("network.firstOwner", {}, housekeeping())) as string | null;
      const check = (sql: Sql) => {
        sharesTx(sql, asker, artifact, relation);
        keepsAnOwner(sql, first, artifact, relation, target);
      };
      host.transaction(check);
      await edgeOwners(host, "remove", artifact, relation, target, who);
      host.transaction((sql) => {
        check(sql);
        sql.exec("delete from tuples where artifact = ? and relation = ? and who = ?", artifact, relation, target);
      });
      return { artifact, relation, who: target };
    }
    case "shared": {
      const artifact = arg("artifact");
      return host.transaction((sql) => {
        reachesTx(sql, asker, "viewer", artifact);
        return { tuples: sql.exec("select relation, who from tuples where artifact = ? order by relation, who", artifact).map((r) => ({ relation: text(r, "relation"), who: text(r, "who") })) };
      });
    }
    case "check": {
      const artifact = arg("artifact");
      const target = typeof args.who === "string" ? args.who : asker;
      const wanted = typeof args.relation === "string" ? args.relation : "viewer";
      return host.transaction((sql) => {
        if (target !== asker) reachesTx(sql, asker, "viewer", artifact);
        return { who: target, relation: wanted, artifact, may: may(sql, target, wanted, artifact) };
      });
    }
    case "users": {
      const [artifact, relation] = [arg("artifact"), arg("relation")];
      return host.transaction((sql) => {
        if (!(member(sql, asker, artifact) || may(sql, asker, "viewer", artifact))) throw refused(`${asker} isn't in ${artifact}, nor sees it, so doesn't see who has it.`);
        return { users: usersWith(sql, artifact, relation) };
      });
    }
    case "members": {
      const of = arg("of");
      return host.transaction((sql) => {
        if (of === "network") {
          if (!isUser(asker)) throw refused("Only a user lists the network's users.");
          return { members: usersNamed(sql) };
        }
        if (!of.startsWith("groups/")) throw refused(`${of} isn't a group or the network.`);
        if (!(member(sql, asker, of) || may(sql, asker, "viewer", of))) throw refused(`${asker} isn't in ${of}, so doesn't see who is.`);
        return { members: [...new Set(followed(sql, "select who as next from tuples where relation = 'member' and artifact = ?", [of]).filter(isUser))].sort() };
      });
    }
    case "forget": {
      const target = arg("who");
      if (!USER_NAME.test(target)) throw refused(`${target} isn't a user: users/<name>`);
      if ((await signInPeople(host, who)).includes(target)) {
        throw refused(`${target} is in the network. Taking them out with sign-in_remove_person forgets them here too.`);
      }
      const tuples = host.transaction((sql) => sql.exec("delete from tuples where who = ? returning artifact", target).length);
      return { who: target, tuples };
    }
    case "group": {
      const called = arg("name").trim();
      if (called === "") throw refused("A group needs a name.");
      const made = `groups/${groupSlug(called, crypto.getRandomValues(new Uint8Array(5)))}`;
      host.transaction((sql) => {
        if (sql.exec("select 1 from tuples where artifact = ? limit 1", made).length > 0) throw refused(`There's a group called ${called} already.`);
        for (const rel of ["owner", "member"]) sql.exec("insert into tuples (artifact, relation, who) values (?, ?, ?)", made, rel, asker);
        sql.exec("insert into names (artifact, called) values (?, ?)", made, called);
      });
      return { group: made, called };
    }
    case "groups": {
      return host.transaction((sql) => {
        const mineGroups = [...new Set(followed(sql, "select artifact as next from tuples where relation = 'member' and who = ?", [asker]).filter((one) => one !== asker && one.startsWith("groups/")))].sort();
        return {
          groups: mineGroups.map((at) => {
            const called = text(sql.exec("select called from names where artifact = ?", at)[0] ?? {}, "called") || at.replace(/^groups\//, "");
            const who = (relation: string) => sql.exec(HAVING, at, relation).map((r) => text(r, "who"));
            return { group: at, called, members: who("member"), owners: who("owner") };
          }),
        };
      });
    }
    case "transfer": {
      const [artifact, to] = [arg("artifact"), arg("to")];
      const now = renamedTo(artifact, to);
      await existsTarget(host, to, who);
      const f = await transferFacts(host, artifact, now);
      const movedTo = await transferGone(host, artifact);
      const { waits, heard } = host.transaction((sql) => {
        const begun = movingTx(sql, artifact);
        let waits = false;
        if (!(begun && begun.receiver === to && begun.sender === asker)) {
          reachesTx(sql, asker, "owner", artifact);
          movable(sql, artifact, now, f, movedTo);
          waits = !mine(sql, asker, to);
        }
        if (waits) sql.exec("insert or replace into transfers (artifact, receiver, sender, at) values (?, ?, ?, ?)", artifact, to, asker, Date.now());
        else sql.exec("insert or replace into moving (artifact, receiver, sender) values (?, ?, ?)", artifact, to, asker);
        return { waits, heard: receivers(sql, to).filter((u) => u !== asker) };
      });
      if (waits) {
        await notifyUsers(host, heard, artifact, `${named(asker)} wants to move ${short(artifact)} to ${whom(to)}`, `Accept it, or decline it, in ${appOf(artifact)}.`, who);
        return { artifact, to, now, state: "waiting" };
      }
      await moveTo(host, artifact, to, now);
      const belongs = to.startsWith("users/") ? "yours" : whose(to);
      await notifyUsers(host, heard, artifact, `${short(artifact)} is ${belongs} now`, `${named(asker)} moved it to ${whom(to)}. It's at ${now}.`, who);
      return { artifact, to, now, state: "moved" };
    }
    case "transfers": {
      return host.transaction((sql) => {
        const out: unknown[] = [];
        for (const row of sql.exec("select artifact, receiver, sender from transfers order by at")) {
          const [art, rec, snd] = [text(row, "artifact"), text(row, "receiver"), text(row, "sender")];
          if (snd === asker || mine(sql, asker, rec)) out.push({ artifact: art, to: rec, now: renamedTo(art, rec), state: "waiting", by: snd });
        }
        return { transfers: out };
      });
    }
    case "accept": {
      const artifact = arg("artifact");
      const { begunBefore, wanted } = host.transaction((sql) => {
        const begun = movingTx(sql, artifact);
        const wanted = begun ?? waitingForTx(sql, artifact);
        if (!mine(sql, asker, wanted.receiver)) throw refused(`Only ${whom(wanted.receiver)}, or whoever owns it, accepts ${artifact}.`);
        if (!begun && !may(sql, wanted.sender, "owner", artifact)) throw refused(`${wanted.sender} doesn't own ${artifact} any more, so it isn't theirs to move.`);
        return { begunBefore: begun !== null, wanted };
      });
      const now = renamedTo(artifact, wanted.receiver);
      if (!begunBefore) {
        const f = await transferFacts(host, artifact, now);
        const movedTo = await transferGone(host, artifact);
        host.transaction((sql) => {
          const still: Moving = waitingForTx(sql, artifact);
          if (still.receiver !== wanted.receiver || still.sender !== wanted.sender) throw refused(`Nothing is waiting to move ${artifact}. \`transfers\` lists what is.`);
          if (!mine(sql, asker, still.receiver)) throw refused(`Only ${whom(still.receiver)}, or whoever owns it, accepts ${artifact}.`);
          if (!may(sql, still.sender, "owner", artifact)) throw refused(`${still.sender} doesn't own ${artifact} any more, so it isn't theirs to move.`);
          movable(sql, artifact, now, f, movedTo);
          sql.exec("insert into moving (artifact, receiver, sender) values (?, ?, ?)", artifact, still.receiver, still.sender);
        });
      }
      await moveTo(host, artifact, wanted.receiver, now);
      await notifyUsers(host, [wanted.sender].filter((u) => u !== asker), artifact, `${short(artifact)} was moved to ${whom(wanted.receiver)}`, `${named(asker)} accepted it. It's at ${now}.`, who);
      return { artifact, to: wanted.receiver, now, state: "moved" };
    }
    case "decline": {
      const artifact = arg("artifact");
      const wanted = host.transaction((sql) => {
        const w = waitingForTx(sql, artifact);
        if (asker !== w.sender && !mine(sql, asker, w.receiver)) {
          throw refused(`Only ${named(w.sender)}, who asked for it, or ${whom(w.receiver)}, or whoever owns it, declines ${artifact}.`);
        }
        sql.exec("delete from transfers where artifact = ?", artifact);
        return w;
      });
      await notifyUsers(host, [wanted.sender].filter((u) => u !== asker), artifact, `${short(artifact)} wasn't moved to ${whom(wanted.receiver)}`, `${named(asker)} declined it.`, who);
      return { artifact };
    }
    case "link": {
      const artifact = arg("artifact");
      const wanted = typeof args.relation === "string" ? args.relation : "viewer";
      const owner = ownerOf(artifact);
      if (!owner) throw refused(`${artifact} has no owner, so no link leads to it.`);
      const made = `${owner}/${base64url(crypto.getRandomValues(new Uint8Array(24)))}`;
      const holding = await linkHolder(made);
      host.transaction((sql) => {
        sharesTx(sql, asker, artifact, wanted);
        sql.exec("insert into tuples (artifact, relation, who) values (?, ?, ?)", artifact, wanted, holding);
      });
      return { link: made, who: holding, relation: wanted, artifact };
    }
    default:
      throw refused(`There's no tool permissions_${name}.`);
  }
}

export { enough };
