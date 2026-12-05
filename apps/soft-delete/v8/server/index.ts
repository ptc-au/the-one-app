// Soft delete, which people see as Recently Deleted: what someone deletes waits for 30 days, so it can be restored as it
// was, before it's purged for good. Anything an app made for someone is deleted with this app's `delete`, which an app
// calls for its person as Git Repos does for a repo, and which an agent calls too. So is an app someone deployed
// (`<owner>/apps/<name>`): it stops running for everyone who could see it, until it's restored. How an item moves is
// `items.ts`. Whoever owns an item's owner (a person themselves, a group's or the network's owners) deletes, restores and
// purges it, and every move is told to the apps that hook `moved`, so one that keeps a list of what it made keeps it true.
import { defineApp, mutation, onHook, query, RefusedError, schedule, type CallContext, type DeployedApp, type Env } from "one";
import { APP, appOf, type Item, Items, MADE, renamedIn, RETENTION, STALE } from "./items.ts";

export const app = defineApp({
  name: "soft-delete",
  title: "Recently Deleted",
  subtitle: "Restore what you deleted",
  about: "Keeps what's deleted for 30 days, then deletes it for good. Restore anything before then, even an app you deleted.",
  category: "Utilities",
  icon: "client/icon.svg",
  // Its data is everyone's together: each item says whose it is, and only they reach it.
  own: "network",
  migrations: ["create table items (id text primary key, record text not null)"],
  hooks: [
    {
      name: "moved",
      kind: "collect",
      description:
        "An artifact moved from one state of soft delete to another. It's about the `artifact`'s name and the state it " +
        "moved `to`: `deleted` (with `item`, its id in Recently Deleted, and `agent`: true where an agent deleted it, " +
        "not its person on their screen or their own device's CLI, nor an app's own code), `active` (restored) or " +
        "`purged`. One restored beside something new at its name says where, `as`. An app that keeps a list of what " +
        "it made keeps it true from it. Each move waits for the answers.",
    },
  ],
  settings: [{ in: "settings", name: "Recently Deleted", component: "deleted", icon: "client/icon.svg", group: "system", order: 2 }],
});

type Bound = Env<"DB" | "ARTIFACTS" | "HOOKS">;
const items = (env: Bound) => new Items({ sql: env.DB.sql, artifacts: env.ARTIFACTS, moved: (owner, about) => env.HOOKS.collect("moved", about, { subject: owner }) });

const artifact = { type: "string", description: "An artifact, by its name: users/alice/made/git-repos/notes, or an app: users/alice/apps/notes" } as const;
const item = { type: "string", description: "A deleted item, by the id `list` gives it" } as const;
const purgedSchema = { type: "object", properties: { purged: { type: "array", items: artifact, description: "What was purged" } }, required: ["purged"] } as const;

/**
 * Whether whoever asked owns `name`, as the apps that validate `reach` say (Permissions' `owner`, which sharing gives
 * too): the reason they don't, or `null`. A member running a call for a group or the network owns only what they do
 * themselves.
 */
async function owner(env: Bound, ctx: CallContext, name: string) {
  const who = ctx.caller.kind === "person" ? ctx.caller.user : ctx.caller.kind === "link" ? ctx.caller.link : (ctx.subject ?? "network");
  const said = await env.HOOKS.validate("reach", { who, relation: "owner", artifact: name });
  return said.ok ? null : said.reason;
}

/** Whether the caller owns an item: whoever owns its artifact, and what an app kept for someone is whoever it was kept for. */
const owns = async (env: Bound, ctx: CallContext, item: Item) =>
  item.app
    ? ctx.subject === item.owner
      ? ctx.owns(item.owner)
      : (await owner(env, ctx, item.owner)) === null
    : (await owner(env, ctx, item.artifacts[0]!)) === null;

/** An item, if the caller owns it. */
async function owned(env: Bound, ctx: CallContext, id: string) {
  const one = items(env).get(id);
  if (!one || !(await owns(env, ctx, one))) throw new RefusedError("That isn't in Recently Deleted.\n\n`soft-delete list` lists what is.");
  return one;
}

/** What's in Recently Deleted for the caller: a group's items for a group, and for anyone else whatever they own. */
async function shown(env: Bound, ctx: CallContext) {
  const all = items(env).all().filter(([, one]) => !ctx.subject?.startsWith("groups/") || one.owner === ctx.subject);
  const mine = await Promise.all(all.map(([, one]) => owns(env, ctx, one)));
  return all.filter((_, n) => mine[n]);
}

/** An app as people read it, by its name, as the Marketplace lists it, whether or not it runs now. */
const deployed = (apps: readonly DeployedApp[], name: string | null) => apps.find((one) => one.app.split("/").pop() === name);
/** Whether the app an item's artifacts are of runs for its owner, so they open once they're back. */
function opens(apps: readonly DeployedApp[], one: Item) {
  const name = one.app?.name ?? (MADE.test(one.artifacts[0]) ? appOf(one.artifacts[0]) : null);
  if (!name) return true;
  const runs = deployed(apps, name)?.runsFor ?? [];
  return runs.includes(one.owner) || runs.includes("network");
}

export const remove = mutation({
  name: "delete",
  description:
    "Deletes something you own that an app made, such as a repo, or an app you deployed: it's gone from everywhere, until `restore` brings it back as it was. After 30 days it's purged for good",
  args: { type: "object", properties: { artifact }, required: ["artifact"] },
  returns: { type: "object", properties: { item, artifact }, required: ["item", "artifact"] },
  async handler(args, env: Env<"DB" | "ARTIFACTS" | "HOOKS" | "APPS">, ctx) {
    const name = args.artifact;
    if (!(APP.test(name) || (MADE.test(name) && appOf(name) !== "soft-delete")))
      throw new RefusedError(
        `${name} isn't something an app made, or an app someone deployed, as its name says.\n\nusers/alice/made/git-repos/notes, users/alice/apps/notes`,
      );
    const not = await owner(env, ctx, name);
    if (not !== null) throw new RefusedError(not);
    const these = items(env);
    if (!(await these.taken(name))) throw new RefusedError(`There's nothing at ${name}.\n\n\`soft-delete list\` lists what's deleted.`);
    const caller = ctx.caller;
    // An agent deleted it: not its person on a screen or their own device's CLI, nor an app's own code as its person asked.
    const agent = caller.kind === "person" && caller.agent === true && !caller.app;
    const by = caller.kind === "person" ? caller.user : (ctx.subject ?? "network");
    const title = deployed(await env.APPS.deployed(), appOf(name))?.title ?? appOf(name) ?? name;
    return { item: await these.delete(name, by, agent, title), artifact: name };
  },
});

export const list = query({
  description: "What you own that was deleted in the last 30 days, the latest first: each item's artifacts, who deleted it and when, and when it's purged",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      deleted: {
        type: "array",
        items: {
          type: "object",
          properties: {
            item,
            state: { type: "string", enum: ["deleted", "purging"] },
            artifacts: { type: "array", items: artifact, description: "What it holds" },
            app: { type: ["string", "null"], description: "The app it was kept with, where it was what an app kept for someone when it was taken away from them" },
            title: { type: "string", description: "The name of the app its artifacts are of, as people read it" },
            icon: { type: ["string", "null"], description: "That app's icon, where a client reads it, named for what's in it: ui://icons/<sha256>/icon.svg" },
            opens: { type: "boolean", description: "Whether that app runs for its owner, to open it once it's restored" },
            owner: { type: "string", description: "Whose it is: users/<name>, groups/<name> or network" },
            names: {
              type: ["string", "null"],
              description: "The app to ask what its artifacts are called, by its tool `names`, where their names don't say: the Vault's are ids, as its items' names are encrypted",
            },
            by: { type: "string", description: "Who deleted it" },
            at: { type: "integer", description: "When, in milliseconds since 1970" },
            purges: { type: "integer", description: "When it's purged, in milliseconds since 1970" },
            why: { type: ["string", "null"], description: "Why purging it last failed; it's tried again the next day" },
          },
          required: ["item", "state", "artifacts", "app", "title", "icon", "opens", "owner", "names", "by", "at", "purges", "why"],
        },
      },
    },
    required: ["deleted"],
  },
  async handler(_args, env: Env<"DB" | "ARTIFACTS" | "HOOKS" | "APPS">, ctx) {
    const apps = await env.APPS.deployed();
    const deleted = (await shown(env, ctx))
      .filter(([, one]) => one.state === "deleted" || one.state === "purging")
      .map(([id, one]) => {
        // The app that says what its one artifact is called, where its name doesn't: one that offers `names`.
        const of = appOf(one.artifacts[0]);
        const names = !one.app && one.artifacts.length === 1 && deployed(apps, of)?.tools.includes("names") ? of : null;
        return {
          item: id,
          state: one.state as "deleted" | "purging",
          artifacts: one.artifacts,
          app: one.app?.name ?? null,
          title: one.title,
          icon: deployed(apps, one.app?.name ?? of)?.icon ?? null,
          opens: opens(apps, one),
          owner: one.owner,
          names,
          by: one.by,
          at: one.at,
          purges: one.at + RETENTION,
          why: one.why ?? null,
        };
      });
    return { deleted: deleted.sort((a, b) => b.at - a.at) };
  },
});

export const restore = mutation({
  description:
    "Restores a deleted item as it was: each artifact at its name, or beside it as notes-2 where something new is there since. One whose app doesn't run for its owner opens once it does",
  args: { type: "object", properties: { item }, required: ["item"] },
  returns: {
    type: "object",
    properties: {
      restored: {
        type: "array",
        items: { type: "object", properties: { artifact, as: { type: "string", description: "Where it is now: its name, or beside it, as notes-2" } }, required: ["artifact", "as"] },
      },
      opens: { type: "boolean", description: "Whether the app its artifacts are of runs for its owner, to open them" },
      title: { type: "string", description: "That app's name, as people read it" },
    },
    required: ["restored", "opens", "title"],
  },
  async handler(args, env: Env<"DB" | "ARTIFACTS" | "HOOKS" | "APPS">, ctx) {
    await owned(env, ctx, args.item);
    const one = await items(env).restore(args.item);
    return { restored: one.artifacts.map((name) => ({ artifact: name, as: one.as![name] })), opens: opens(await env.APPS.deployed(), one), title: one.title };
  },
});

export const purge = mutation({
  description: "Deletes a deleted item for good now, rather than after 30 days. It can't be restored after",
  args: { type: "object", properties: { item }, required: ["item"] },
  returns: purgedSchema,
  async handler(args, env: Bound, ctx) {
    await owned(env, ctx, args.item);
    const done = await items(env).purge(args.item);
    if (!Array.isArray(done)) throw new Error(done.error);
    return { purged: done };
  },
});

export const purge_all = mutation({
  description: "Deletes everything you own in Recently Deleted for good now. None of it can be restored after",
  args: { type: "object", properties: {} },
  returns: purgedSchema,
  async handler(_args, env: Bound, ctx) {
    const these = items(env);
    const done = [];
    for (const [id, one] of await shown(env, ctx)) if (one.state === "deleted") done.push(await these.purge(id));
    if (done.some((one) => !Array.isArray(one))) throw new Error("Some couldn't be deleted for good yet. They're tried again tomorrow.");
    return { purged: done.flat() as string[] };
  },
});

export const expire = mutation({
  description: "Purges what was deleted more than 30 days ago, and finishes any move that was cut short. The clock calls it each day",
  args: { type: "object", properties: {} },
  returns: purgedSchema,
  async handler(_args, env: Bound) {
    return { purged: await expired(env) };
  },
});

async function expired(env: Bound) {
  const these = items(env);
  const purged: string[] = [];
  for (const [id, one] of these.all()) {
    try {
      purged.push(...(await these.expire(id, one, Date.now() - STALE))[0]);
    } catch (error) {
      console.error(`soft-delete couldn't expire ${id}: ${(error as Error).message}`);
    }
  }
  return purged;
}

export const daily = schedule({ cron: "17 3 * * *", description: "Expires what's deleted, each day", handler: async (env: Bound) => void (await expired(env)) });

/**
 * What a backup leaves out, as it may be moving aside, back or being erased a blob at a time: everything of an item not
 * at rest, and what's aside. An item deleted and moved aside whole leaves nothing at its name: what's there is made since.
 */
export const changing = onHook({ hook: "backups.changing", handler: (_about, env: Bound) => items(env).changing() });

/** Someone renamed: what they deleted is kept by their new name, where its blobs went aside. */
export const renamed = onHook({
  hook: "renamed",
  handler(about: { who: string; to: string }, env: Env<"DB">) {
    for (const row of env.DB.sql.exec<{ id: string; record: string }>("select id, record from items").toArray())
      env.DB.sql.exec("update items set record = ? where id = ?", JSON.stringify(renamedIn(JSON.parse(row.record), about.who, about.to)), row.id);
    return null;
  },
});
