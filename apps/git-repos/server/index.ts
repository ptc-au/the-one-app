// Git Repos: git hosting for people and their agents. A repo is an artifact, a person's, a group's or the network's,
// shared as anything is with relation tuples: a `viewer` clones and fetches it and opens pull requests, and an `editor`
// pushes to it and merges or closes pull requests. What it is in the bucket is `mirror.ts`'s.
//
// Git reaches a repo from a person's devices through `one`, which is git's remote helper for `one::` addresses
// (`git clone one::users/alice/made/git-repos/notes`): it runs git's own HTTP transport, and carries each of its requests
// to a server as a call of the tool `git`, signed as every call of the device is. So git needs no password, and works
// wherever the device reaches a server.
//
// A pull request is a push to `refs/pull/<name>` by anyone who may read the repo. The repo's editors merge it into the
// branch it's for, or close it.
import { defineApp, mutation, onHook, query, RefusedError, type Artifact, type CallContext, type Database, type Env, type JsonObject } from "one";
import { Repos } from "./locks.ts";
import * as Mirror from "./mirror.ts";
import { ZERO, git, gitText, type Git, type Mirrors, type PullRequest, type State } from "./mirror.ts";
import * as Wire from "./wire.ts";

export const app = defineApp({
  name: "git-repos",
  title: "Git Repos",
  subtitle: "Code, kept in your network",
  about: "Git hosting of your own: repos for you, your groups or everyone, with branches, history and pull requests, on every device you use.",
  category: "Developer tools",
  icon: "client/icon.svg",
  // Every repo is listed in one index, the network's, which a call reads and writes whoever it's for, so what it keeps is
  // whoever Git Repos is deployed for's, and it runs on their servers.
  own: "network",
  database: Repos,
  requires: { "software-update": "to know what the network's own program is called, which owns its repos" },
  // A repo kept in step with another host, as GitHub Sync keeps one with GitHub, has its say on each change before it's
  // kept, as a git server's pre-receive hook has: there, the change goes to the host first.
  hooks: [
    {
      name: "push",
      kind: "validate",
      description:
        "A repo's refs are about to change, by a push, a merge or a pull request closed: `repo`, `by` whom, `updates` (each `ref`, `old` and `new` sha, `new` all zeros where the ref goes), the push's `pack` as base64 (thin, against what the repo has; `null` where nothing was sent), and `merge`, the pull request a merge takes. Refusing refuses every one of them, and git is told why",
    },
  ],
});

const REPO = /^(users\/[^/]+|groups\/[^/]+|network)\/made\/git-repos\/[a-z0-9][a-z0-9_-]*$/;
/** The most of a file that's shown, and of a commit's changes. */
const SHOWN = 1_048_576;
const PAGE = 25;

type Names = Env<"BLOBS" | "APPS">;
type Run = Env<"BLOBS" | "APPS" | "PROGRAM" | "DB">;

// What a mirror's work needs: git, and the lock of the repo's turn.
const mirrors = (env: Env<"PROGRAM" | "DB">): Mirrors => ({ run: env.PROGRAM, locks: env.DB as Database<Repos> });

const str = (description: string) => ({ type: "string", description }) as const;
const repoArg = str("The repo, as `list` names it: users/alice/made/git-repos/notes, or as it's shown, alice/notes");
const ownerArg = str("Its owner as it's shown: a person's user name, a group's, or the network's command, as GitHub shows an organisation's");
const refArg = str("A branch, a tag or a commit. Left out, the repo's default branch");
const pathArg = str("A path in the repo, like src/app.js. Left out, the top");
const pullRequestArg = str("The pull_request's name, as `pull_requests` lists them");
const cloneArg = str("Its address, to clone it by");
const ms = (description: string) => ({ type: "integer", description: `${description}, in milliseconds since 1970` }) as const;
const commitSchema = {
  type: "object",
  required: ["sha", "subject", "author", "at"],
  properties: { sha: { type: "string" }, subject: { type: "string" }, author: { type: "string" }, at: ms("When") },
} as const;

const address = (name: string) => `one::${name}`;
const whose = (name: string) => name.split("/made/")[0]!;
const by = (ctx: CallContext) => (ctx.caller.kind === "person" ? ctx.caller.user : ctx.subject!);
const lines = (text: string) => text.split("\n").filter(Boolean);
const commitOf = (line: string) => {
  const [sha, subject, author, at] = line.split("\x1f") as [string, string, string, string];
  return { sha, subject, author, at: Number(at) * 1000 };
};

// ---- Names, and who may

/** What the network's own program is run as, which its installers are named for (`<command>.exe`, `<command>-linux.run`): `one` where it has none of its own. */
async function command(env: Names): Promise<string> {
  const { installers } = await env.APPS.call<{ installers: { platform: string; name: string }[] }>("software-update", "installers", {});
  for (const i of installers) {
    if (i.platform === "windows-program") return i.name.replace(/\.[^.]*$/, "");
    if (i.platform === "linux") return i.name.replace(/-linux\.run$/, "");
  }
  return "one";
}

// A person is their user name, a group its name, and the network what its own program is run as, as GitHub shows an organisation by its name.
const ownerOf = (who: string, program: string) => (who === "network" ? program : who.replace(/^(users|groups)\//, ""));

async function reaches(env: Names, name: string, relation: "viewer" | "editor" | "owner" = "viewer") {
  try {
    await env.BLOBS.open(name, relation);
    return true;
  } catch (error) {
    if (error instanceof RefusedError) return false;
    throw error;
  }
}

function isRepo(name: string) {
  if (!REPO.test(name)) {
    throw new RefusedError(
      `${name} isn't a repo's name.\n\nA repo's name is as \`repos list\` gives them: users/alice/made/git-repos/notes, or alice/notes`,
    );
  }
}

async function reach(env: Names, name: string, relation?: "viewer" | "editor" | "owner") {
  isRepo(name);
  return env.BLOBS.open(name, relation);
}

// A repo is named in a tool's inputs as the tools name it, or as it's shown, `owner/name` (`andre/notes`).
async function named(env: Names, repo: string): Promise<string> {
  const parts = repo.split("/");
  if (parts.length !== 2) return repo;
  const [owner, name] = parts as [string, string];
  const candidates = [...((await command(env)) === owner ? ["network"] : []), `users/${owner}`, `groups/${owner}`];
  for (const who of candidates) {
    const full = `${who}/made/git-repos/${name}`;
    if ((await env.BLOBS.head(`index/${full}`)) && (await reaches(env, full))) return full;
  }
  return repo;
}

// Whoever only reads a repo still opens pull requests on it and closes their own, which this app keeps in the repo: so it
// writes there as an editor, once it has decided what they may do.
async function writable(env: Names, name: string): Promise<Artifact> {
  isRepo(name);
  return env.BLOBS.open(name, (await reaches(env, name, "editor")) ? "editor" : "viewer");
}

// A ref asked for, which git checks; the default branch if none was.
function rev(state: State, ref: string | undefined) {
  const at = ref ?? state.head;
  if (/^[A-Za-z0-9._/-]+$/.test(at) && !at.startsWith("-")) return at;
  throw new RefusedError(`${at} isn't a ref`);
}

// ---- The index: every repo by its name, with when it was last pushed

interface Entry {
  pushed: number;
  removed?: number;
  described?: { at: number; text: string | null };
}

async function entry(env: Names, name: string): Promise<(Entry & { etag: string }) | null> {
  const blob = await env.BLOBS.get(`index/${name}`);
  return blob ? { ...(await blob.json<Entry>()), etag: blob.etag } : null;
}

async function setEntry(env: Names, name: string, change: (was: Entry | null) => Entry | null) {
  for (let tries = 0; tries < 5; tries++) {
    const was = await entry(env, name);
    const next = change(was);
    if (!next) return;
    const put = await env.BLOBS.put(`index/${name}`, JSON.stringify(next), {
      onlyIf: was ? { etagMatches: was.etag } : { etagDoesNotMatch: "*" },
    });
    if (put) return;
  }
}

// The first line of words of the repo's README: not its title if there's a line of words after it, nor a badge, a picture, a rule or a table.
async function describe(run: Git, folder: string, head: string): Promise<string | null> {
  for (const row of (await gitText(run, folder, ["ls-tree", "-z", "-l", head])).split("\0").filter(Boolean)) {
    const [about, file] = row.split("\t", 2) as [string, string];
    const [, type, sha, size] = about.trim().split(/ +/);
    if (type !== "blob" || !/^readme(\.(md|markdown|txt))?$/i.test(file) || Number(size) >= SHOWN) continue;
    const all = (await gitText(run, folder, ["cat-file", "blob", sha!])).split("\n").map((l) => l.trim()).filter(Boolean);
    const prose = all.find((l) => !["#", "![", "[!", "<", "```", "---", "|", "==="].some((p) => l.startsWith(p)));
    const line = prose ?? all[0];
    return line ? line.replace(/<[^>]*>/g, "").replace(/^#+/, "").trim().slice(0, 160) : null;
  }
  return null;
}

// When a repo was last pushed, and its description, for `list`. Two pushes at once each say about the same time, so one that
// finds the other got there first leaves it.
async function pushed(env: Run, name: string, folder: string, state: State) {
  const head = `refs/heads/${state.head}`;
  const text = head in state.refs ? await describe(env.PROGRAM, folder, head) : null;
  const at = Date.now();
  await setEntry(env, name, (was) => ({ ...was, pushed: at, described: { at, text } }));
}

// ---- Reading a repo

async function read(env: Run, name: string) {
  return Mirror.sync(mirrors(env), await reach(env, name));
}

async function commits(run: Git, folder: string, at: string, path: string, skip: number, count: number) {
  const args = ["log", "--format=%H%x1f%s%x1f%an%x1f%at", `--skip=${skip}`, "-n", `${count}`, at, "--", ...(path === "" ? [] : [path])];
  return lines(await gitText(run, folder, args)).map(commitOf);
}

// ---- Tools

const repoAnswer = (more: object) => ({ type: "object", required: ["repo", "clone"], properties: { repo: repoArg, clone: cloneArg, ...more } }) as const;

export const create = mutation({
  description: "Creates an empty repo, yours, or a group's or the network's when asked for them, and answers how to clone it",
  args: { type: "object", required: ["name"], properties: { name: str("Lowercase letters, digits, - and _, like notes") } },
  returns: repoAnswer({}),
  async handler(args, env: Env<"BLOBS">, ctx) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.name)) {
      throw new RefusedError("A repo's name is lowercase letters, digits, - and _, starting with a letter or digit");
    }
    const repo = await env.BLOBS.create(args.name);
    const now = Date.now();
    const state: State = { head: "main", refs: {}, packs: [], retired: [], pull_requests: {}, made: now, by: by(ctx) };
    if (!(await repo.put("repo.json", JSON.stringify(state), { onlyIf: { etagDoesNotMatch: "*" } }))) {
      throw new RefusedError(`${repo.name} is a repo already. Pick another name.`);
    }
    // One deleted at this name is listed as this one now, and one restored goes beside it.
    await env.BLOBS.put(`index/${repo.name}`, JSON.stringify({ pushed: now }));
    return { repo: repo.name, clone: address(repo.name) };
  },
});

export const list = query({
  description:
    "Every repo you may read, the latest pushed first: its name, whose it is, who can see it, its description, when it was last pushed, and whether you push to it",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["repos"],
    properties: {
      repos: {
        type: "array",
        description: "The latest pushed first",
        items: {
          type: "object",
          required: ["repo", "whose", "owner", "name", "visibility", "pushed", "pushes", "clone"],
          properties: {
            repo: repoArg,
            whose: str("users/<name>, groups/<name> or network"),
            owner: ownerArg,
            name: str("Its name without its owner: notes"),
            visibility: {
              type: "string",
              enum: ["private", "everyone", "group"],
              description:
                "Who can see it: `private` where only its owner and the people it's shared with by name do, `everyone` where the whole network can read it, `group` where a group does and not everyone",
            },
            group: { type: ["string", "null"], description: "What the group or groups it's visible to are called, for `group`" },
            description: { type: ["string", "null"], description: "Its README's first line of words, if it has a README" },
            pushed: ms("When it was last pushed"),
            pushes: { type: "boolean", description: "Whether you push to it" },
            clone: cloneArg,
          },
        },
      },
    },
  },
  async handler(_args, env: Names) {
    const program = await command(env);
    const { groups } = await env.APPS.call<{ groups: { group: string; called: string }[] }>("permissions", "groups", {});
    const called = new Map(groups.map((g) => [g.group, g.called]));
    const names: string[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = await env.BLOBS.list({ prefix: "index/", cursor });
      names.push(...page.objects.map((o) => o.key.slice("index/".length)));
      if (!page.truncated) break;
      cursor = page.cursor;
    }
    const seen = await Promise.all(names.map(async (name) => ((await reaches(env, name)) ? [name, await entry(env, name)] as const : null)));
    const repos = [];
    for (const row of seen) {
      if (!row || !row[1]) continue;
      const [name, stored] = row;
      // A repo restored while Git Repos wasn't deployed for the network wasn't heard of, so one marked removed is looked for.
      if (stored.removed && !(await env.BLOBS.head(`${name}/repo.json`))) continue;
      const who = whose(name);
      const [visibility, group] = await visible(env, name, who, called);
      repos.push({
        repo: name,
        whose: who,
        owner: ownerOf(who, program),
        name: name.split("/").at(-1)!,
        visibility,
        group,
        description: stored.described?.text ?? null,
        pushed: stored.pushed,
        pushes: await reaches(env, name, "editor"),
        clone: address(name),
      });
    }
    return { repos: repos.sort((a, b) => b.pushed - a.pushed) };
  },
});

// Who can see a repo, from what Permissions says: what the network's owns, everyone in it does, and what a group's owns,
// its members do; one of a person's only they do, unless it's shared with everyone or with a group.
async function visible(env: Names, name: string, who: string, called: Map<string, string>): Promise<["private" | "everyone" | "group", string | null]> {
  if (who === "network") return ["everyone", null];
  const { tuples } = await env.APPS.call<{ tuples: { who: string }[] }>("permissions", "shared", { artifact: name });
  const sharedWith = tuples.map((t) => t.who);
  const groups = [...new Set([...(who.startsWith("groups/") ? [who] : []), ...sharedWith.filter((w) => w.startsWith("groups/"))])].map(
    (g) => called.get(g) ?? g.replace(/^groups\//, ""),
  );
  if (sharedWith.includes("everyone")) return ["everyone", null];
  return groups.length ? ["group", groups.join(", ")] : ["private", null];
}

export const branches = query({
  description: "A repo's branches, each with its newest commit, the default first, and its address to clone it by",
  args: { type: "object", required: ["repo"], properties: { repo: repoArg } },
  returns: {
    type: "object",
    required: ["repo", "head", "whose", "owner", "clone", "pushes", "owns", "branches"],
    properties: {
      repo: repoArg,
      head: str("The default branch"),
      whose: { type: "string" },
      owner: ownerArg,
      clone: cloneArg,
      pushes: { type: "boolean", description: "Whether you push to it" },
      owns: { type: "boolean", description: "Whether you own it" },
      branches: {
        type: "array",
        description: "The default first",
        items: { ...commitSchema, properties: { ...commitSchema.properties, branch: { type: "string" } } },
      },
    },
  },
  async handler(args, env: Run) {
    const name = await named(env, args.repo);
    const { folder, state } = await read(env, name);
    const format = "--format=%(refname:lstrip=2)%1f%(objectname)%1f%(subject)%1f%(authorname)%1f%(committerdate:unix)";
    const found = lines(await gitText(env.PROGRAM, folder, ["for-each-ref", "--sort=-committerdate", format, "refs/heads"])).map((line) => {
      const [branch, sha, subject, author, at] = line.split("\x1f") as [string, string, string, string, string];
      return { branch, sha, subject, author, at: Number(at) * 1000 };
    });
    return {
      repo: name,
      head: state.head,
      whose: whose(name),
      owner: ownerOf(whose(name), await command(env)),
      clone: address(name),
      pushes: await reaches(env, name, "editor"),
      owns: await reaches(env, name, "owner"),
      branches: found.sort((a, b) => Number(a.branch !== state.head) - Number(b.branch !== state.head)),
    };
  },
});

const treeArgs = { type: "object", required: ["repo"], properties: { repo: repoArg, ref: refArg, path: pathArg } } as const;
const treeAnswer = {
  type: "object",
  required: ["repo", "clone", "entries"],
  properties: {
    repo: repoArg,
    empty: { type: "boolean", description: "Only there, and true, for a repo nothing was pushed to" },
    ref: { type: "string" },
    path: { type: "string" },
    clone: cloneArg,
    entries: {
      type: "array",
      description: "Folders first",
      items: {
        type: "object",
        required: ["name", "type", "mode", "sha", "size"],
        properties: {
          name: { type: "string" },
          type: str("tree for a folder, blob for a file, commit for a submodule"),
          mode: { type: "string" },
          sha: { type: "string" },
          size: { type: ["integer", "null"], description: "A file's, in bytes" },
        },
      },
    },
    readme: {
      type: ["object", "null"],
      properties: { name: { type: "string" }, text: { type: "string" } },
      description: "Its README, if it has one",
    },
    commit: { anyOf: [commitSchema, { type: "null" }], description: "The newest commit that touched it" },
    commits: { type: "integer", description: "How many commits the ref has" },
  },
} as const;

async function tree(env: Run, repo: string, ref: string | undefined, path: string | undefined) {
  const name = await named(env, repo);
  const { folder, state } = await read(env, name);
  if (Object.keys(state.refs).length === 0) return { repo: name, empty: true, clone: address(name), entries: [] };
  const at = rev(state, ref);
  const where = (path ?? "").replace(/^\/+|\/+$/g, "");
  const run = env.PROGRAM;
  const entries = (await gitText(run, folder, ["ls-tree", "-z", "-l", `${at}:${where}`]))
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [about, file] = row.split("\t", 2) as [string, string];
      const [mode, type, sha, size] = about.trim().split(/ +/) as [string, string, string, string];
      return { name: file, type, mode, sha, size: size === "-" ? null : Number(size) };
    })
    .sort((a, b) => Number(a.type !== "tree") - Number(b.type !== "tree") || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  let readme: { name: string; text: string } | null = null;
  for (const e of entries) {
    if (e.type === "blob" && /^readme(\.(md|markdown|txt))?$/i.test(e.name) && (e.size ?? 0) < SHOWN) {
      readme = { name: e.name, text: await gitText(run, folder, ["cat-file", "blob", e.sha]) };
      break;
    }
  }
  return {
    repo: name,
    ref: at,
    path: where,
    clone: address(name),
    entries,
    readme,
    commit: (await commits(run, folder, at, where, 0, 1))[0] ?? null,
    commits: Number((await gitText(run, folder, ["rev-list", "--count", at])).trim()),
  };
}

export const repo = query({
  description:
    "A repo's page, by its owner as it's shown and its name, as GitHub's are: its top folder at its default branch, as `tree` gives it, with its README. It's Git Repos' screen of it, at /git-repos/alice/notes.",
  args: {
    type: "object",
    required: ["owner", "name"],
    properties: { owner: ownerArg, name: str("Its name without its owner: notes") },
  },
  returns: { type: "object", required: ["repo"], properties: { repo: repoArg }, description: "As `tree` answers its top folder" },
  handler: (args, env: Run) => tree(env, `${args.owner}/${args.name}`, undefined, undefined) as never,
});

export const treeOf = query({
  name: "tree",
  description: "A folder of a repo at a ref: its files and folders, folders first, the newest commit that touched it, and its README's text",
  args: treeArgs,
  returns: treeAnswer,
  handler: (args, env: Run) => tree(env, args.repo, args.ref, args.path) as never,
});

export const file = query({
  description: "A file of a repo at a ref: its text, or that it's binary or too large to show (then clone it), and its size",
  args: {
    type: "object",
    required: ["repo", "path"],
    properties: { repo: repoArg, ref: refArg, path: str("The file's path, like src/app.js") },
  },
  returns: {
    type: "object",
    required: ["path", "size"],
    properties: {
      path: { type: "string" },
      size: { type: "integer", description: "In bytes" },
      text: str("Its text, where it's text and not too large"),
      binary: { type: "boolean", description: "True where it isn't text" },
      too_large: { type: "boolean", description: "True where it's too large to show: clone the repo" },
    },
  },
  async handler(args, env: Run) {
    const { folder, state } = await read(env, await named(env, args.repo));
    const at = `${rev(state, args.ref)}:${args.path.replace(/^\/+|\/+$/g, "")}`;
    const size = Number((await gitText(env.PROGRAM, folder, ["cat-file", "-s", at])).trim());
    if (size > SHOWN) return { path: args.path, size, too_large: true };
    const data = (await git(env.PROGRAM, folder, ["cat-file", "blob", at])).stdout;
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
      return text.includes("\0") ? { path: args.path, size, binary: true } : { path: args.path, size, text };
    } catch {
      return { path: args.path, size, binary: true };
    }
  },
});

export const log = query({
  description: `A repo's history at a ref, newest first, ${PAGE} commits a page, of the whole repo or one path: each commit's sha, subject, author and time, and whether there's more`,
  args: {
    type: "object",
    required: ["repo"],
    properties: { repo: repoArg, ref: refArg, path: pathArg, page: { type: "integer", description: "0, the default, for the newest, then 1, 2 and on" } },
  },
  returns: {
    type: "object",
    required: ["commits", "more"],
    properties: { commits: { type: "array", items: commitSchema, description: "Newest first" }, more: { type: "boolean", description: "Whether there's another page" } },
  },
  async handler(args, env: Run) {
    const { folder, state } = await read(env, await named(env, args.repo));
    if (Object.keys(state.refs).length === 0) return { commits: [], more: false };
    const found = await commits(env.PROGRAM, folder, rev(state, args.ref), args.path ?? "", (args.page ?? 0) * PAGE, PAGE + 1);
    return { commits: found.slice(0, PAGE), more: found.length > PAGE };
  },
});

export const commit = query({
  description: "One commit: its message, author, time, parents, and what it changed, as a diff",
  args: { type: "object", required: ["repo", "sha"], properties: { repo: repoArg, sha: str("The commit's sha, or its start") } },
  returns: {
    type: "object",
    required: ["sha", "parents", "author", "email", "at", "message", "diff"],
    properties: {
      sha: { type: "string" },
      parents: { type: "array", items: { type: "string" } },
      author: { type: "string" },
      email: { type: "string" },
      at: ms("When"),
      message: { type: "string" },
      diff: str("What it changed, cut short where it's long"),
    },
  },
  async handler(args, env: Run) {
    const { folder } = await read(env, await named(env, args.repo));
    const format = "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%B%x1e";
    const out = await gitText(env.PROGRAM, folder, ["show", "--no-color", "--patch", "--stat", format, args.sha]);
    const cut = out.indexOf("\x1e");
    const [sha, parents, author, email, at, message] = out.slice(0, cut).split("\x1f") as [string, string, string, string, string, string];
    const diff = out.slice(cut + 1);
    return {
      sha,
      parents: parents.split(" ").filter(Boolean),
      author,
      email,
      at: Number(at) * 1000,
      message: message.trim(),
      diff: new TextEncoder().encode(diff).length > SHOWN ? `${diff.slice(0, SHOWN)}\n…` : diff.trim(),
    };
  },
});

export const pullRequests = query({
  name: "pull_requests",
  description:
    "A repo's pull requests, open ones first: each one's name, who opened it, the branch it's for, its title, its commits, and whether it was merged or closed",
  args: { type: "object", required: ["repo"], properties: { repo: repoArg } },
  returns: {
    type: "object",
    required: ["pull_requests"],
    properties: {
      pull_requests: {
        type: "array",
        description: "Open ones first",
        items: {
          type: "object",
          required: ["name", "by", "into", "title", "at", "state", "commits"],
          properties: {
            name: pullRequestArg,
            by: str("Who opened it"),
            into: str("The branch it's for"),
            title: { type: "string" },
            at: ms("When it was opened"),
            state: { type: "string", enum: ["open", "merged", "closed"] },
            by_then: str("Who merged or closed it"),
            then: ms("When it was merged or closed"),
            commits: { type: "array", items: commitSchema },
          },
        },
      },
    },
  },
  async handler(args, env: Run) {
    const { folder, state } = await read(env, await named(env, args.repo));
    const found = await Promise.all(
      Object.entries(state.pull_requests).map(async ([name, about]) => {
        const tip = about.commit ?? state.refs[`refs/pull/${name}`]!;
        // Its commits are those the branch it's for didn't have, then or now.
        const into = about.state === "open" ? state.refs[`refs/heads/${about.into}`] : about.from;
        const range = into ? [`${into}..${tip}`] : [tip];
        const log = await gitText(env.PROGRAM, folder, ["log", "--format=%H%x1f%s%x1f%an%x1f%at", ...range]);
        return { ...about, name, commits: lines(log).map(commitOf) };
      }),
    );
    return { pull_requests: found.sort((a, b) => Number(a.state !== "open") - Number(b.state !== "open") || b.at - a.at) as never };
  },
});

// What the apps that validate `git-repos.push` say of a change to the repo `name`'s refs, before it's kept.
async function validated(env: Env<"HOOKS">, name: string, who: string, updates: readonly JsonObject[], more: JsonObject) {
  if (updates.length === 0) return null;
  const answer = await env.HOOKS.validate("push", { repo: name, by: who, updates, pack: null, ...more });
  return answer.ok ? null : answer.reason;
}

const update = (state: State, ref: string, next: string) => ({ ref, old: state.refs[ref] ?? ZERO, new: next });

const open = (state: State, name: string): PullRequest => {
  const about = state.pull_requests[name];
  if (!about) throw new RefusedError(`There's no pull request ${name}.\n\n\`repos pull_requests\` lists them.`);
  if (about.state !== "open") throw new RefusedError(`${name} was ${about.state} already.`);
  return about;
};

// A merge of `tip` into `base` that git makes without a working tree, as its own pack. Gives the merge and the pack, or throws with the files that conflict.
async function mergeCommit(run: Git, folder: string, base: string, tip: string, message: string, person: { called?: string; email?: string }, who: string) {
  const made = await git(run, folder, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base, tip]);
  const out = new TextDecoder().decode(made.stdout);
  if (made.exit === 1) {
    const [, ...files] = lines(out);
    throw new RefusedError(
      `It doesn't merge cleanly: ${files.join(", ")} changed on both sides. Its author fetches, merges the branch it's for and pushes the pull_request again.`,
    );
  }
  if (made.exit !== 0) throw new Error(`git merge-tree failed: ${made.stderr.trim()}`);
  // Git wants an email, and where signing in has none, whoever took it is said as relation tuples say them.
  const [n, e] = [person.called ?? who, person.email ?? who];
  const ident = { GIT_AUTHOR_NAME: n, GIT_AUTHOR_EMAIL: e, GIT_COMMITTER_NAME: n, GIT_COMMITTER_EMAIL: e };
  const merged = (await gitText(run, folder, ["commit-tree", out.trim(), "-p", base, "-p", tip, "-m", message], { env: ident })).trim();
  const pack = await gitText(run, folder, ["pack-objects", "--revs", "-q", "objects/pack/pack"], { input: `${merged}\n^${base}\n^${tip}\n` });
  return { merged, packs: [pack.trim()] };
}

const ancestor = async (run: Git, folder: string, base: string, tip: string) =>
  (await git(run, folder, ["merge-base", "--is-ancestor", base, tip])).exit === 0;

export const merge = mutation({
  description:
    "Merges a pull request into the branch it's for: a fast-forward where it can be, or else a merge. Only someone who pushes to the repo merges one",
  args: { type: "object", required: ["repo", "pull_request"], properties: { repo: repoArg, pull_request: pullRequestArg } },
  returns: {
    type: "object",
    required: ["pull_request", "into", "sha"],
    properties: { pull_request: pullRequestArg, into: str("The branch it was merged into"), sha: str("The commit that branch is at now") },
  },
  async handler(args, env: Run & Env<"HOOKS">, ctx) {
    const name = await named(env, args.repo);
    const repo = await reach(env, name, "editor");
    const who = by(ctx);
    const { people } = await env.APPS.call<{ people: { called?: string; email?: string }[] }>("sign-in", "people", { users: [who] });
    const done = await Mirror.change(
      mirrors(env),
      repo,
      null,
      async (state, folder) => {
        const about = open(state, args.pull_request);
        const tip = state.refs[`refs/pull/${args.pull_request}`]!;
        const into = `refs/heads/${about.into}`;
        const base = state.refs[into];
        const made =
          base === undefined || (await ancestor(env.PROGRAM, folder, base, tip))
            ? { merged: tip, packs: [] as string[] }
            : await mergeCommit(env.PROGRAM, folder, base, tip, `Take ${args.pull_request}: ${about.title}`, people[0]!, who);
        const { [`refs/pull/${args.pull_request}`]: _gone, ...rest } = state.refs;
        const refs = { ...rest, [into]: made.merged };
        const why = await validated(
          env,
          name,
          who,
          [update(state, into, made.merged), update(state, `refs/pull/${args.pull_request}`, ZERO)],
          { merge: args.pull_request },
        );
        if (why) throw new RefusedError(why);
        const merged: PullRequest = { ...about, state: "merged", commit: tip, from: base ?? null, by_then: who, then: Date.now() };
        return {
          state: { ...state, refs, pull_requests: { ...state.pull_requests, [args.pull_request]: merged } },
          packs: made.packs,
          result: { pull_request: args.pull_request, into: about.into, sha: refs[into]! },
        };
      },
      ctx.waitUntil,
    );
    ctx.waitUntil(pushed(env, name, done.folder, done.state));
    return done.result;
  },
});

export const close = mutation({
  description:
    "Closes a pull request: it's no longer open, and nothing of it reaches a branch. Whoever pushes to the repo closes one, and so does whoever opened it",
  args: { type: "object", required: ["repo", "pull_request"], properties: { repo: repoArg, pull_request: pullRequestArg } },
  returns: { type: "object", required: ["pull_request"], properties: { pull_request: pullRequestArg } },
  async handler(args, env: Run & Env<"HOOKS">, ctx) {
    const name = await named(env, args.repo);
    await reach(env, name);
    const repo = await writable(env, name);
    const who = by(ctx);
    const editor = await reaches(env, name, "editor");
    const done = await Mirror.change(
      mirrors(env),
      repo,
      null,
      async (state) => {
        const about = open(state, args.pull_request);
        if (!editor && about.by !== who) throw new RefusedError(`Only whoever pushes to ${name}, or opened ${args.pull_request}, closes it.`);
        const ref = `refs/pull/${args.pull_request}`;
        const closed: PullRequest = { ...about, state: "closed", commit: state.refs[ref], from: state.refs[`refs/heads/${about.into}`], by_then: who, then: Date.now() };
        const { [ref]: _gone, ...refs } = state.refs;
        const why = await validated(env, name, who, [update(state, ref, ZERO)], {});
        if (why) throw new RefusedError(why);
        return {
          state: { ...state, refs, pull_requests: { ...state.pull_requests, [args.pull_request]: closed } },
          packs: [],
          result: { pull_request: args.pull_request },
        };
      },
      ctx.waitUntil,
    );
    return done.result;
  },
});

export const remove = mutation({
  description: "Removes a repo you own: nobody reads, clones or pushes to it, until `soft-delete_restore` brings it back as it was",
  args: { type: "object", required: ["repo"], properties: { repo: repoArg } },
  returns: { type: "object", required: ["repo"], properties: { repo: repoArg } },
  async handler(args, env: Names) {
    const name = await named(env, args.repo);
    isRepo(name);
    await env.APPS.call("soft-delete", "delete", { artifact: name });
    return { repo: name };
  },
});

// ---- git's smart HTTP protocol

async function bodyOf(env: Env<"BLOBS">, args: { body?: string; upload?: string }): Promise<Uint8Array | null> {
  if (args.upload) {
    const blob = await env.BLOBS.get(args.upload);
    if (!blob) throw new RefusedError("What git sent isn't there any more.");
    const data = new Uint8Array(await blob.arrayBuffer());
    await env.BLOBS.delete(args.upload);
    return data;
  }
  if (args.body) return Uint8Array.from(atob(args.body), (c) => c.charCodeAt(0));
  return null;
}

// A push: each ref moves only from where its pusher saw it. Whoever only reads the repo pushes pull_requests.
async function receivePack(env: Run & Env<"HOOKS">, ctx: CallContext, name: string, repo: Artifact, body: Uint8Array): Promise<Wire.Answer> {
  const editor = await reaches(env, name, "editor");
  const who = by(ctx);
  const { commands, caps, pack } = Wire.commands(body);
  const run = env.PROGRAM;
  const done = await Mirror.change(
    mirrors(env),
    repo,
    pack.length ? pack : null,
    async (state, folder) => {
      let changed: State = state;
      const results: (readonly [string, Wire.Result])[] = [];
      for (const command of commands) {
        const moved = await push(run, changed, folder, command, editor, who);
        if ("state" in moved) {
          changed = moved.state;
          results.push([command.ref, "ok"]);
        } else results.push([command.ref, moved]);
      }
      const updates = commands.filter((c) => state.refs[c.ref] !== changed.refs[c.ref]).map((c) => update(state, c.ref, c.new));
      const why = await validated(env, name, who, updates, { pack: pack.length ? base64(pack) : null });
      if (why) {
        // What git is told is a line of text for each ref, which a NUL would end.
        const said = why.replace(/\s*[\x00-\x1f\x7f]+\s*/g, " ");
        return { state: null, packs: [], result: { results: results.map(([ref, r]) => [ref, r === "ok" ? { no: said } : r] as const), folder } };
      }
      return { state: changed !== state ? changed : null, packs: [], result: { results, folder } };
    },
    ctx.waitUntil,
  );
  const { results, folder } = done.result;
  // When it was pushed is for `list`, not what git is answered.
  if (results.some(([, r]) => r === "ok")) ctx.waitUntil(pushed(env, name, folder, done.state));
  const moved = commands.filter((c) => c.new !== ZERO && c.ref.startsWith("refs/heads/") && results.some(([r, v]) => r === c.ref && v === "ok"));
  const said = await deploy(env, name, done.state.head, folder, moved.map((c) => [c.ref.slice("refs/heads/".length), c.new] as const));
  return Wire.report(results, caps, said);
}

type Pushed = { state: State } | { no: string };

async function push(run: Git, state: State, folder: string, command: Wire.Command, editor: boolean, who: string): Promise<Pushed> {
  const { old, new: next, ref } = command;
  const now = state.refs[ref] ?? ZERO;
  const valid =
    ref.startsWith("refs/pull/")
      ? /^[a-z0-9][a-z0-9_-]*$/.test(ref.slice("refs/pull/".length))
      : /^refs\/(heads|tags)\//.test(ref) && (await git(run, folder, ["check-ref-format", ref])).exit === 0;
  if (!valid) return { no: "a repo keeps branches, tags and pull_requests (refs/pull/<name>)" };
  if (now === next) return { state };
  if (ref.startsWith("refs/pull/")) return pullRequest(run, state, folder, command, editor, who);
  if (!editor) return { no: "you may read this repo but not push to it: open a pull request with git push origin HEAD:refs/pull/<name>" };
  if (now !== old) return { no: "fetch first: it moved since you fetched" };
  if (next === ZERO) {
    const { [ref]: _gone, ...refs } = state.refs;
    return { state: { ...state, refs } };
  }
  if (!(await connected(run, folder, next))) return { no: "objects are missing from the push" };
  return { state: { ...state, refs: { ...state.refs, [ref]: next } } };
}

async function pullRequest(run: Git, state: State, folder: string, command: Wire.Command, editor: boolean, who: string): Promise<Pushed> {
  const name = command.ref.slice("refs/pull/".length);
  const was = state.pull_requests[name];
  const now = state.refs[command.ref] ?? ZERO;
  if (command.new === ZERO) return { no: "a pull request is closed with `repos close`, not deleted" };
  if (was && was.state === "open" && was.by !== who && !editor) return { no: `${name} is someone else's pull_request: pick another name` };
  if (now !== command.old) return { no: "fetch first: it moved since you fetched" };
  if (!(await connected(run, folder, command.new))) return { no: "objects are missing from the push" };
  const title = (await gitText(run, folder, ["log", "-1", "--format=%s", command.new])).trim();
  const into = was?.state === "open" ? was.into : state.head;
  const about: PullRequest = { by: who, into, title, at: Date.now(), state: "open" };
  return { state: { ...state, refs: { ...state.refs, [command.ref]: command.new }, pull_requests: { ...state.pull_requests, [name]: about } } };
}

const connected = async (run: Git, folder: string, sha: string) =>
  (await git(run, folder, ["rev-list", "--objects", "--quiet", sha, "--not", "--all"])).exit === 0;

// A folder's tree at a commit, which is the same for two commits only where its files are; `null` for a commit the repo hasn't.
async function treeSha(run: Git, folder: string, commit: string | undefined, path: string | undefined) {
  if (!commit) return null;
  const out = await git(run, folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${commit}:${path ?? ""}`]);
  return out.exit === 0 ? new TextDecoder().decode(out.stdout) : null;
}

// A push to the branch an app was deployed from deploys it at the commit pushed, as `one deploy` would, for whoever pushed,
// who may, as they change the repo: each app of the repo whose branch it is (its `ref`, or the repo's default branch where it
// names none) and whose folder changed, once wherever it's deployed. Git is answered after, so what each deploy says, or why
// it failed, reaches whoever pushed as git's `remote:` lines; one that fails leaves the version running as it is.
async function deploy(env: Run, name: string, head: string, folder: string, moved: readonly (readonly [string, string])[]): Promise<string[]> {
  if (moved.length === 0) return [];
  const todo = new Map<string, { app: string; commit: string; from: NonNullable<Awaited<ReturnType<Names["APPS"]["deployed"]>>[number]["from"]> }>();
  for (const deployed of await env.APPS.deployed()) {
    const from = deployed.from;
    if (!from || !from.source.endsWith(`::${name}`)) continue;
    for (const [branch, commit] of moved) {
      if (![branch, `refs/heads/${branch}`].includes(from.ref ?? head)) continue;
      if ((await treeSha(env.PROGRAM, folder, from.commit, from.path)) === (await treeSha(env.PROGRAM, folder, commit, from.path))) continue;
      const app = deployed.app.split("/").at(-1)!;
      todo.set(`${app}\0${from.path ?? ""}`, { app, commit, from });
    }
  }
  const said: string[] = [];
  for (const { app, commit, from } of todo.values()) {
    const began = Date.now();
    try {
      await env.APPS.deploy(app, { ...from, commit });
      said.push(`Deployed ${app} at ${commit.slice(0, 12)} in ${Date.now() - began} ms`);
    } catch (error) {
      said.push(`${app} wasn't deployed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return said;
}

// A push asked again finds each ref where it moved it, which it answers `ok`, and a fetch only reads.
export const gitRequest = mutation({
  name: "git",
  idempotent: true,
  description:
    "Carries one request of git's smart HTTP protocol to a repo. It's for `git-remote-one`, which git runs for `one::` addresses, not for calling by hand: clone, fetch and push with git",
  args: {
    type: "object",
    required: ["repo", "path"],
    properties: {
      repo: repoArg,
      path: str("What follows the repo's address: info/refs?service=..., or the service"),
      body: { type: "string", contentEncoding: "base64", description: "What git sent, if it's small" },
      upload: { type: "string", format: "upload", description: "What git sent, if it's large" },
      protocol: str("Git's Git-Protocol header"),
      encoding: str("Git's Content-Encoding header"),
    },
  },
  returns: {
    type: "object",
    properties: { mimeType: str("Git's Content-Type"), size: { type: "integer" } },
  },
  async handler(args, env: Run & Env<"HOOKS">, ctx) {
    const name = await named(env, args.repo);
    const repo = await reach(env, name);
    const body = await bodyOf(env, args);
    const [route, query = ""] = args.path.split("?", 2) as [string, string?];
    let answer: Wire.Answer;
    if (route === "info/refs" && query === "service=git-receive-pack") {
      answer = Wire.advertise((await Mirror.sync(mirrors(env), repo)).state);
    } else if (route === "git-receive-pack") {
      answer = await receivePack(env, ctx, name, await writable(env, name), body ?? new Uint8Array());
    } else if (route === "info/refs" || route === "git-upload-pack") {
      const { folder } = await Mirror.sync(mirrors(env), repo);
      answer = await Wire.uploadPack(env.PROGRAM, folder, args.path, body, args.protocol, args.encoding);
    } else throw new RefusedError(`${args.path} isn't a request of git's smart HTTP protocol`);
    return new Response(new Uint8Array(answer.body), { headers: { "content-type": answer.type } });
  },
});

// ---- Hooks

const indexed = async (env: Names, name: string, to: string, as: string) => {
  if (to === "active" && as !== name) return setEntry(env, as, (was) => was ?? { pushed: Date.now() });
  await setEntry(env, name, (was) => {
    if (!was) return null;
    if (to === "deleted") return { ...was, removed: was.removed ?? Date.now() };
    if (to === "active") {
      const { removed: _removed, ...rest } = was;
      return rest;
    }
    return null;
  });
  // A repo purged after it was removed leaves the index.
  if (to === "purged") {
    const was = await entry(env, name);
    if (was?.removed) await env.BLOBS.delete(`index/${name}`);
  }
};

export const softDeleteMoved = onHook({
  hook: "soft-delete.moved",
  async handler(about: JsonObject, env: Env<"BLOBS" | "APPS">) {
    const { artifact, to, as } = about as { artifact: string; to: string; as?: string };
    if (REPO.test(artifact)) await indexed(env, artifact, to, as ?? artifact);
  },
});

// Base64 of bytes a repo's size, which spreading into one call's arguments overflows the stack for.
function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

// A repo an app was deployed from, as git clones it (`one::users/alice/made/git-repos/notes`, by whichever program's name), for
// a server looking for the app's update: all of it as a bundle, where whoever the app is may read it. A repo this network
// hasn't, as one in another network (`ptc::` deployed to `one::`) or one removed, is nothing this app gives.
export const source = onHook({
  hook: "source",
  async handler(about: JsonObject, env: Run) {
    const name = /^[a-z][a-z0-9+.-]*::(.+)$/.exec(about.source as string)?.[1];
    if (!name || !REPO.test(name)) return null;
    let repo: Artifact;
    try {
      repo = await reach(env, name);
    } catch {
      return null;
    }
    const found = await Mirror.found(mirrors(env), repo);
    if (!found) return null;
    const bundle = await git(env.PROGRAM, found.folder, ["bundle", "create", "--quiet", "-", "--all"]);
    return { bundle: base64(bundle.stdout) };
  },
});

// Someone renamed: their repos are listed by their new names.
export const renamed = onHook({
  hook: "renamed",
  async handler(about: JsonObject, env: Env<"BLOBS">) {
    const { who, to } = about as { who: string; to: string };
    const listed = await env.BLOBS.list({ prefix: `index/${who}/` });
    for (const object of listed.objects) {
      const blob = await env.BLOBS.get(object.key);
      if (!blob) continue;
      await env.BLOBS.put(`index/${to}${object.key.slice(`index/${who}`.length)}`, await blob.arrayBuffer());
      await env.BLOBS.delete(object.key);
    }
  },
});

// A repo moved to another owner is listed at its new name, with what was kept of it.
export const transferred = onHook({
  hook: "permissions.transferred",
  async handler(about: JsonObject, env: Env<"BLOBS">) {
    const { artifact, to } = about as { artifact: string; to: string };
    const blob = REPO.test(artifact) ? await env.BLOBS.get(`index/${artifact}`) : null;
    if (!blob) return;
    await env.BLOBS.put(`index/${to}`, await blob.arrayBuffer());
    await env.BLOBS.delete(`index/${artifact}`);
  },
});
