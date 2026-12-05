// GitHub Sync: every repo its GitHub App's installation reaches, kept in the network's Git Repos and in step with GitHub,
// which stays the one source of truth. It reaches GitHub as a GitHub App, made with GitHub's manifest flow (`connect`),
// whose private key the network's Vault keeps, and installed on an organisation for the repos chosen there. A repo made
// with `create` is made on GitHub by the app, so its installation reaches it at once.
//
// - GitHub to the network: as GitHub says a repo was pushed to, at the app's webhook, and each hour (`sync`), as GitHub
//   doesn't send a delivery that failed again, each repo whose refs moved on GitHub since it last synced (a conditional
//   request, `moved`), and each one that hasn't synced for an hour, is fetched and its branches and tags pushed into the
//   network's repo of the same name, made the first time, through Git Repos' own `git` tool, as any push is. A repo the
//   installation no longer reaches stops syncing, and its repo in the network stays as it was. Nothing asks GitHub each
//   minute, which kept the network's server awake every minute of the night for nothing (4 Dec).
// - The network to GitHub: Git Repos asks this app before it keeps any change to a synced repo's refs (`git-repos.push`),
//   which goes to GitHub first and is kept only if GitHub took it, so its branch rules hold and what it refuses is refused
//   in its words. A pull request (`refs/pull/<name>`) is the branch `pull/<name>` on GitHub with a pull request from it,
//   and is merged there.
//
// Who pushes is Git Repos' sharing, and this adds nothing to it.
import { defineApp, mutation, onHook, query, RefusedError, schedule, webhook, type ActorStorage, type CallContext, type Database, type Env, type JsonObject } from "one";
import { inTurn, Repos } from "../../../git-repos/v8/server/locks.ts";
import * as GitHub from "./github.ts";
import { ZERO } from "./github.ts";

export const app = defineApp({
  name: "github-sync",
  title: "GitHub Sync",
  subtitle: "Your GitHub repos, in your network",
  about:
    "Keeps your organisation's GitHub repos in your network's Git Repos, both ways: what's pushed on GitHub shows up as GitHub says so, and what's pushed here goes to GitHub first, under GitHub's own rules. Pull requests opened here are opened on GitHub.",
  category: "Developer tools",
  icon: "client/icon.svg",
  // What it keeps is the network's, one for everyone: which app it is, and when each repo last synced.
  own: "network",
  // Its mirrors' turns, which one at a time make the network's one (`git-repos`' lock).
  database: Repos,
  requires: {
    "git-repos": "to keep each GitHub repo in your network",
    vault: "to keep its GitHub App's key",
  },
  settings: [{ in: "app", component: "repos" }],
  migrations: [
    "create table app (id integer primary key check (id = 1), github_id integer not null, slug text not null, org text not null, hooked integer not null default 0)",
    "create table repos (repo text primary key, github text not null, synced integer, error text)",
    // An installation's token (GitHub's are good for an hour), and the etag of a repo's refs on GitHub when it last synced.
    "create table tokens (id integer primary key check (id = 1), token text not null, until integer not null)",
    "create table etags (github text primary key, etag text, until integer not null)",
  ],
});

/** The Vault item that keeps the GitHub App's private key. */
const ITEM = "GitHub Sync";
/** How long an installation's token is kept, and how long a repo that's moved on GitHub no more goes before it's synced again anyway, in milliseconds. */
const TOKEN_KEPT = 45 * 60_000;
const RESYNC = 60 * 60_000;

type Row = Record<string, string | number | null | ArrayBuffer>;
type App = { github_id: number; slug: string; org: string; hooked: number };
interface Synced {
  github: string;
  repo: string;
  synced: number | null;
  error: string | null;
}

const lock = (env: Env<"DB">) => env.DB as Database<Repos>;
const rows = (db: ActorStorage, sql: string, ...bindings: (string | number | null)[]) => db.sql.exec<Row>(sql, ...bindings).toArray();

const syncedSchema = {
  type: "object",
  required: ["github", "repo", "synced", "error"],
  properties: {
    github: { type: "string", description: "The repo on GitHub: owner/name" },
    repo: { type: "string", description: "The repo in the network, as Git Repos names it" },
    synced: { type: ["integer", "null"], description: "When it last synced, in milliseconds since 1970" },
    error: { type: ["string", "null"], description: "Why its last sync failed, if it did" },
  },
} as const;

// A GitHub repo's name in the network: as Git Repos names repos, lowercase letters, digits, - and _.
const name = (full: string) => full.split("/").at(-1)!.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
const repoOf = (full: string) => `network/made/git-repos/${name(full)}`;

const connected = (db: ActorStorage) => rows(db, "select * from app")[0] as unknown as App | undefined;
const records = (db: ActorStorage) => rows(db, "select repo, github, synced, error from repos order by repo") as unknown as Synced[];

// The app's key is the network's, in its Vault, which signs its JSON Web Tokens, so no server holds it.
async function jwt(env: Env<"APPS">, appId: number) {
  return (await env.APPS.call<{ jwt: string }>("vault", "jwt", { item: ITEM, field: "private_key", claims: GitHub.claims(appId) })).jwt;
}

// An installation's token, kept while it's good: as the network, whoever's push it's passing on, as who may push is Git
// Repos' to say, before it asks.
async function token(db: ActorStorage, env: Env<"APPS" | "FETCH">, a: App) {
  const kept = rows(db, "select token, until from tokens")[0];
  if (kept && (kept.until as number) > Date.now()) return kept.token as string;
  const fresh = await GitHub.token(env, await jwt(env, a.github_id), a.org);
  db.sql.exec("insert or replace into tokens (id, token, until) values (1, ?, ?)", fresh, Date.now() + TOKEN_KEPT);
  return fresh;
}

// The GitHub App's webhook, pointed at this app's, once: GitHub sends it only the events the app subscribes to, which are
// chosen in the app's settings on GitHub: `push`. A push may wait for the next hourly sync while the server sleeps, so its
// address says `?background` (the edge's `mcp.ts`): it doesn't wake one. An app hooked before that (`hooked = 1`) is
// pointed at a new address.
async function hooked(db: ActorStorage, env: Env<"APPS" | "FETCH" | "WEBHOOKS">, a: App) {
  if (a.hooked === 2) return;
  const { url } = await env.WEBHOOKS.create("github");
  await GitHub.hook(env, await jwt(env, a.github_id), `${url}?background`);
  db.sql.exec("update app set hooked = 2");
}

type Bindings = Env<"DB" | "APPS" | "FETCH" | "PROGRAM">;

export const connect = mutation({
  description:
    "Makes this network's GitHub App from the code GitHub's manifest flow sends back and keeps its key in the network's Vault. Every repo it's installed on then syncs. Only the network's owners connect it",
  args: { type: "object", required: ["code"], properties: { code: { type: "string", description: "The code GitHub sent back once the app was made" } } },
  returns: {
    type: "object",
    required: ["app", "install"],
    properties: {
      app: { type: "string", description: "The GitHub App's slug" },
      install: { type: "string", description: "Where it's installed on its organisation, choosing the repos that sync" },
    },
  },
  async handler(args, env: Env<"DB" | "APPS" | "FETCH" | "WEBHOOKS">, ctx) {
    if (!(await ctx.owns("network"))) throw new RefusedError("Only the network's owners connect it to GitHub.");
    const made = await GitHub.convert(env, args.code);
    await env.APPS.call("vault", "keep", { item: ITEM, fields: { private_key: made.pem }, hosts: ["api.github.com"] });
    env.DB.sql.exec("insert or replace into app (id, github_id, slug, org, hooked) values (1, ?, ?, ?, 0)", made.id, made.slug, made.owner.login);
    await hooked(env.DB, env, connected(env.DB)!);
    return { app: made.slug, install: `https://github.com/apps/${made.slug}/installations/new` };
  },
});

export const repos = query({
  description: "Which GitHub repos sync with the network, and when each last synced",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["app", "org", "repos"],
    properties: {
      app: { type: ["string", "null"], description: "The GitHub App's slug, or null before it's connected" },
      org: { type: ["string", "null"], description: "The GitHub organisation it's installed on" },
      repos: { type: "array", items: syncedSchema },
    },
  },
  handler(_args, env: Env<"DB">) {
    const a = connected(env.DB);
    return { app: a?.slug ?? null, org: a?.org ?? null, repos: records(env.DB) as never };
  },
});

export const create = mutation({
  description:
    "Makes a repo on GitHub, in the organisation the app is installed on, and syncs it: it's in the network's Git Repos at once, to push to. Only the network's owners make one",
  args: {
    type: "object",
    required: ["name"],
    properties: {
      name: { type: "string", description: "Lowercase letters, digits, - and _, like notes" },
      private: { type: "boolean", description: "Whether only those it's shared with on GitHub see it. True unless said" },
    },
  },
  returns: syncedSchema,
  async handler(args, env: Bindings, ctx) {
    if (!(await ctx.owns("network"))) throw new RefusedError("Only the network's owners make a repo on GitHub.");
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.name)) {
      throw new RefusedError("A repo's name is lowercase letters, digits, - and _, starting with a letter or digit.");
    }
    const a = connected(env.DB);
    if (!a) throw new RefusedError("GitHub Sync isn't connected to GitHub yet.");
    const tok = await token(env.DB, env, a);
    const full = await GitHub.create(env, tok, a.org, args.name, args.private ?? true);
    const record = await synced(env, tok, full, null, await moved(env, tok, full, null));
    return record as never;
  },
});

// Whether GitHub's refs of `full` moved since it last synced, `was` being its record (`GitHub.moved`): "unchanged", the etag
// to keep, or why not. A repo that isn't kept, or whose last sync failed, has moved whatever GitHub says.
async function moved(env: Env<"DB" | "FETCH">, tok: string, full: string, was: Synced | null): Promise<"unchanged" | { etag: string | null } | { error: unknown }> {
  try {
    const kept = was && was.error === null ? rows(env.DB, "select etag, until from etags where github = ?", full)[0] : undefined;
    const etag = kept && (kept.until as number) > Date.now() ? (kept.etag as string | null) : null;
    return await GitHub.moved(env, tok, full, etag);
  } catch (error) {
    return { error };
  }
}

// Syncs one repo, making it in the network the first time, if its refs moved on GitHub, and keeps how that went. Gives its
// record, or "unchanged".
async function synced(
  env: Bindings,
  tok: string,
  full: string,
  was: Synced | null,
  move: Awaited<ReturnType<typeof moved>>,
): Promise<Synced | "unchanged"> {
  const repo = repoOf(full);
  const keep = (record: Synced) => {
    env.DB.sql.exec("insert or replace into repos (repo, github, synced, error) values (?, ?, ?, ?)", record.repo, record.github, record.synced, record.error);
    return record;
  };
  try {
    if (move === "unchanged") return "unchanged";
    if ("error" in move) throw move.error;
    if (!was) {
      const { repos: listed } = await env.APPS.call<{ repos: { repo: string }[] }>("git-repos", "list", {});
      if (!listed.some((r) => r.repo === repo)) await env.APPS.call("git-repos", "create", { name: name(full) });
    }
    await pull(env, tok, full, repo);
    env.DB.sql.exec("insert or replace into etags (github, etag, until) values (?, ?, ?)", full, move.etag, Date.now() + RESYNC);
    return keep({ github: full, repo, synced: Date.now(), error: null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`github-sync: ${full} didn't sync: ${message}`);
    return keep({ github: full, repo, synced: was?.synced ?? null, error: message });
  }
}

const text = new TextEncoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

// What `git-repos`' `git` tool answers, bytes.
async function gitRepos(env: Env<"APPS">, args: JsonObject): Promise<Uint8Array> {
  const answer = (await env.APPS.call("git-repos", "git", args)) as unknown as Response;
  return new Uint8Array(await answer.arrayBuffer());
}

// GitHub's branches and tags, pushed into the network's repo where they differ, through Git Repos' `git` tool as git itself
// would push them: each from where the network has it.
async function pull(env: Bindings, tok: string, full: string, repo: string) {
  const network = GitHub.advertisement(await gitRepos(env, { repo, path: "info/refs?service=git-receive-pack" }));
  const [commands, pack] = await inTurn(lock(env), `github:${full}`, async () => {
    const folder = await GitHub.mirror(env.PROGRAM, full, tok);
    const github = await GitHub.refs(env.PROGRAM, folder);
    const theirs = Object.fromEntries(Object.entries(network).filter(([ref]) => ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/")));
    const commands: GitHub.Command[] = [...new Set([...Object.keys(github), ...Object.keys(theirs)])]
      .filter((ref) => github[ref] !== theirs[ref])
      .map((ref) => ({ old: theirs[ref] ?? ZERO, new: github[ref] ?? ZERO, ref }));
    const wants = [...new Set(commands.filter((c) => c.new !== ZERO).map((c) => c.new))];
    const pack = wants.length ? await GitHub.pack(env.PROGRAM, folder, wants, [...new Set(Object.values(network))]) : new Uint8Array();
    return [commands, pack] as const;
  });
  if (commands.length === 0) return;
  const body = GitHub.concat([
    ...commands.map((c, i) => GitHub.pkt(`${c.old} ${c.new} ${c.ref}${i === 0 ? "\0report-status" : ""}\n`)),
    text.encode("0000"),
    pack,
  ]);
  const report = await gitRepos(env, { repo, path: "git-receive-pack", body: b64(body) });
  const refused = GitHub.pktLines(report).map((l) => new TextDecoder().decode(l)).filter((l) => l.startsWith("ng ")).map((l) => l.slice(3).trim());
  if (refused.length) throw new Error(`the network refused ${refused.join("; ")}`);
}

// Brings every synced repo up to date with GitHub: the work of `sync`, the webhook and the hourly job.
async function syncAll(env: Env<"DB" | "APPS" | "FETCH" | "PROGRAM" | "WEBHOOKS">, ctx: CallContext) {
  const a = connected(env.DB);
  if (!a) return [];
  await hooked(env.DB, env, a);
  const tok = await token(env.DB, env, a);
  const fulls = await GitHub.repos(env, tok);
  const wanted = new Set(fulls.map(repoOf));
  const before = records(env.DB);
  // A repo the installation no longer reaches stops syncing.
  const gone = before.filter((r) => !wanted.has(r.repo));
  for (const r of gone) env.DB.sql.exec("delete from repos where repo = ?", r.repo);
  // A sync in which nothing moved on GitHub asks it only whether anything did, of every repo at once.
  const known = new Map(before.map((r) => [r.repo, r]));
  const moves = await Promise.all(fulls.map((full) => moved(env, tok, full, known.get(repoOf(full)) ?? null)));
  const results: (Synced | "unchanged")[] = [];
  for (const [i, full] of fulls.entries()) results.push(await synced(env, tok, full, known.get(repoOf(full)) ?? null, moves[i]!));
  const kept = gone.length === 0 && results.every((r) => r === "unchanged") ? before : records(env.DB);
  // Only a sync that changed what a screen shows says so: one every minute that changed only when each repo last synced told
  // every client every minute (3 Dec: 8,000 a week on the owner's Mac).
  const strip = (list: Synced[]) => JSON.stringify(list.map(({ synced: _s, ...rest }) => rest));
  if (strip(before) !== strip(kept)) ctx.changed();
  return kept;
}

export const sync = mutation({
  description: "Brings every synced repo up to date with GitHub now, as GitHub's webhook and an hourly sync do",
  args: { type: "object" },
  taskSupport: "optional",
  returns: { type: "object", required: ["repos"], properties: { repos: { type: "array", items: syncedSchema } } },
  async handler(_args, env: Env<"DB" | "APPS" | "FETCH" | "PROGRAM" | "WEBHOOKS">, ctx) {
    return { repos: (await syncAll(env, ctx)) as never };
  },
});

export const hourly = schedule({
  cron: "0 * * * *",
  description: "Brings every synced repo up to date with GitHub",
  handler: async (env: Env<"DB" | "APPS" | "FETCH" | "PROGRAM" | "WEBHOOKS">, ctx) => void (await syncAll(env, ctx)),
});

// What GitHub sends the app's webhook (`hooked`): a push, as to a branch or a tag made or deleted, has it sync then. Whoever
// has the address could send it, and all it does is sync, which reads only what GitHub says.
export const github = webhook({
  name: "github",
  handler(request, env: Env<"DB" | "APPS" | "FETCH" | "PROGRAM" | "WEBHOOKS">, ctx) {
    if (request.method !== "POST") return new Response("", { status: 405 });
    const event = request.headers.get("x-github-event");
    if (event && ["push", "create", "delete", "installation_repositories"].includes(event)) ctx.waitUntil(syncAll(env, ctx));
    return new Response("", { status: 202 });
  },
});

// A change to a synced repo goes to GitHub first: each ref only from where GitHub has it, which is where the network has it,
// all or none. One GitHub has already, as what `sync` brings, has nothing to send.
export const push = onHook({
  hook: "git-repos.push",
  async handler(about: JsonObject, env: Env<"DB" | "APPS" | "FETCH">) {
    const { repo, by, updates, pack, merge } = about as {
      repo: string;
      by: string;
      updates: { ref: string; old: string; new: string }[];
      pack: string | null;
      merge?: string | null;
    };
    const a = connected(env.DB);
    const record = rows(env.DB, "select github from repos where repo = ?", repo)[0];
    if (!a || !record) return { ok: true as const };
    const full = record.github as string;
    if (typeof merge === "string") {
      return { ok: false as const, reason: `${merge} is merged on GitHub, where it's the pull request from pull/${merge}: https://github.com/${full}/pulls` };
    }
    const tok = await token(env.DB, env, a);
    const github = await GitHub.advertised(env, tok, full);
    const onGitHub = (ref: string) => (ref.startsWith("refs/pull/") ? `refs/heads/pull/${ref.slice("refs/pull/".length)}` : ref);
    const changes = updates
      .map((u) => ({ at: github[onGitHub(u.ref)] ?? ZERO, old: u.old, new: u.new, to: onGitHub(u.ref) }))
      .filter((c) => c.at !== c.new);
    if (changes.length === 0) return { ok: true as const };
    if (changes.some((c) => c.at !== c.old)) return { ok: false as const, reason: "fetch first: it moved on GitHub since you fetched" };
    const done = await GitHub.receivePack(env, tok, full, changes.map((c) => ({ old: c.at, new: c.new, ref: c.to })), pack ? Uint8Array.from(atob(pack), (c) => c.charCodeAt(0)) : null);
    if (done !== "ok") return { ok: false as const, reason: `GitHub refused it: ${done.no}` };
    // A pull request in Git Repos is one on GitHub from its branch, which says who opened it and where.
    for (const c of changes) {
      if (!c.to.startsWith("refs/heads/pull/") || c.new === ZERO) continue;
      const pullName = c.to.slice("refs/heads/pull/".length);
      const { people } = await env.APPS.call<{ people: { called?: string }[] }>("sign-in", "people", { users: [by] });
      const body = `Opened by ${people[0]?.called ?? by} as \`${pullName}\` in Git Repos (\`${repo}\`).`;
      await GitHub.pullRequest(env, tok, full, `pull/${pullName}`, await GitHub.subject(env, tok, full, c.new), body);
    }
    return { ok: true as const };
  },
});
