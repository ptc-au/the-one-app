// Git Repos: git hosting for people and their agents, backed by Cloudflare Artifacts (`env.GIT`). A repo is an artifact,
// a person's, a group's or the network's, shared as anything is with relation tuples: a `viewer` clones and fetches it
// and opens pull requests, and an `editor` pushes to it and merges or closes pull requests.
//
// Git reaches a repo from a person's devices through `one`, which is git's remote helper for `one::` addresses
// (`git clone one::users/alice/made/git-repos/notes`): it calls `token` to mint a repo-scoped Cloudflare Artifacts token
// and talks directly to Artifacts' Git endpoint. Pushes that need pre-receive hooks (`github-sync`) or viewer-opened pull
// requests (`refs/pull/<name>`) transit `git`, which validates them and forwards straight to Artifacts — no sandbox or
// container anywhere.
import { defineApp, mutation, onHook, query, RefusedError, type Artifact, type CallContext, type Env, type GitCommitMetadata, type JsonObject } from "one";
import * as Artifacts from "./artifacts.ts";
import { SHOWN, ZERO, type PullRequest, type State } from "./artifacts.ts";
import * as Wire from "./wire.ts";

export const app = defineApp({
  name: "git-repos",
  title: "Git Repos",
  subtitle: "Code, kept in your network",
  about: "Git hosting of your own: repos for you, your groups or everyone, with branches, history and pull requests, on every device you use.",
  category: "Developer tools",
  icon: "client/icon.svg",
  own: "network",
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
const PAGE = 25;

type Names = Env<"BLOBS" | "APPS" | "NETWORK">;
type Run = Env<"BLOBS" | "APPS" | "NETWORK" | "GIT" | "FETCH">;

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
const subjectOf = (commit: GitCommitMetadata) => commit.message.split("\n", 1)[0] ?? "";
const summaryOf = (commit: GitCommitMetadata) => ({
  sha: commit.hash,
  subject: subjectOf(commit),
  author: commit.author.name,
  at: commit.committedAt * 1000,
});

// ---- Names, and who may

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

async function named(env: Names, repo: string): Promise<string> {
  const parts = repo.split("/");
  if (parts.length !== 2) return repo;
  const [owner, name] = parts as [string, string];
  const candidates = [...((await env.NETWORK.program()) === owner ? ["network"] : []), `users/${owner}`, `groups/${owner}`];
  for (const who of candidates) {
    const full = `${who}/made/git-repos/${name}`;
    if ((await env.BLOBS.head(`index/${full}`)) && (await reaches(env, full))) return full;
  }
  return repo;
}

async function writable(env: Names, name: string): Promise<Artifact> {
  isRepo(name);
  return env.BLOBS.open(name, (await reaches(env, name, "editor")) ? "editor" : "viewer");
}

function rev(state: State, refs: Artifacts.RefList, ref: string | undefined) {
  const at = ref ?? refs.headBranch ?? state.head;
  if (/^[A-Za-z0-9._/-]+$/.test(at) && !at.startsWith("-")) return at;
  throw new RefusedError(`${at} isn't a ref`);
}

function validRefName(ref: string): boolean {
  if (!/^refs\/(heads|tags)\/.+/.test(ref)) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  if (ref.includes("..") || ref.includes("//") || ref.includes("@{") || ref.endsWith(".") || ref.endsWith("/")) return false;
  const parts = ref.split("/");
  return parts.every((p) => p.length > 0 && !p.startsWith(".") && !p.endsWith(".lock") && p !== "@");
}

// ---- The index: every repo by its name, with when it was last pushed and its Artifacts repo name

interface Entry {
  pushed: number;
  artifact?: string;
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

async function refreshIndex(env: Run, name: string, state: State, refs?: Artifacts.RefList) {
  const r = refs ?? (await Artifacts.listRefs(env, state));
  const headBranch = r.headBranch ?? state.head;
  const headSha = r.refs[`refs/heads/${headBranch}`] ?? r.head;
  const text = headSha ? await Artifacts.describeReadme(env.GIT.get(state.artifact), headSha) : null;
  const at = Date.now();
  await setEntry(env, name, (was) => ({ ...was, artifact: state.artifact, pushed: Math.max(was?.pushed ?? 0, at), described: { at, text } }));
}

async function read(env: Run, name: string) {
  const art = await reach(env, name);
  const { state } = await Artifacts.requireState(art);
  const refs = await Artifacts.listRefs(env, state);
  return { art, state, refs, repo: env.GIT.get(state.artifact) };
}

/** The repo of a name, for a tool that asks nothing of its refs: reading them is a round trip to git. */
async function bare(env: Run, name: string) {
  const art = await reach(env, name);
  const { state } = await Artifacts.requireState(art);
  return { state, repo: env.GIT.get(state.artifact) };
}

// ---- Tools

const repoAnswer = (more: object) => ({ type: "object", required: ["repo", "clone"], properties: { repo: repoArg, clone: cloneArg, ...more } }) as const;

export const create = mutation({
  description: "Creates an empty repo, yours, or a group's or the network's when asked for them, and answers how to clone it",
  args: { type: "object", required: ["name"], properties: { name: str("Lowercase letters, digits, - and _, like notes") } },
  returns: repoAnswer({}),
  async handler(args, env: Env<"BLOBS" | "GIT">, ctx) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.name)) {
      throw new RefusedError("A repo's name is lowercase letters, digits, - and _, starting with a letter or digit");
    }
    const repo = await env.BLOBS.create(args.name);
    if (await repo.head("repo.json")) {
      throw new RefusedError(`${repo.name} is a repo already. Pick another name.`);
    }
    const artifact = Artifacts.artifactName(repo.name);
    const created = await env.GIT.create(artifact, { setDefaultBranch: "main" });
    const now = Date.now();
    const state: State = {
      artifact: created.name,
      remote: created.remote,
      head: created.defaultBranch || "main",
      pull_requests: {},
      made: now,
      by: by(ctx),
    };
    if (!(await repo.put("repo.json", JSON.stringify(state), { onlyIf: { etagDoesNotMatch: "*" } }))) {
      await env.GIT.delete(created.name).catch(() => {});
      throw new RefusedError(`${repo.name} is a repo already. Pick another name.`);
    }
    await env.BLOBS.put(`index/${repo.name}`, JSON.stringify({ pushed: now, artifact: created.name }));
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
  async handler(_args, env: Env<"BLOBS" | "APPS" | "NETWORK" | "GIT">) {
    const program = await env.NETWORK.program();
    const { groups } = await env.APPS.call<{ groups: { group: string; called: string }[] }>("permissions", "groups", {});
    const called = new Map(groups.map((g) => [g.group, g.called]));
    const names: string[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = await env.BLOBS.list({ prefix: "index/", cursor });
      names.push(...page.objects.map((o) => o.key.slice("index/".length)));
      if (!page.truncated) break;
      cursor = page.cursor;
    }
    const pushTimes = new Map<string, number>();
    try {
      for (let cursor: string | undefined; ; ) {
        const page = await env.GIT.list({ limit: 200, cursor });
        for (const r of page.repos) {
          if (r.lastPushAt) pushTimes.set(r.name, Date.parse(r.lastPushAt));
        }
        if (!page.cursor) break;
        cursor = page.cursor;
      }
    } catch {
      // Listing Artifacts metadata is optional; fall back to stored index timestamps.
    }
    const seen = await Promise.all(names.map(async (name) => ((await reaches(env, name)) ? ([name, await entry(env, name)] as const) : null)));
    const repos = [];
    for (const row of seen) {
      if (!row || !row[1]) continue;
      const [name, stored] = row;
      if (stored.removed && !(await env.BLOBS.head(`${name}/repo.json`))) continue;
      const who = whose(name);
      const [visibility, group] = await visible(env, name, who, called);
      const artPush = stored.artifact ? (pushTimes.get(stored.artifact) ?? 0) : 0;
      repos.push({
        repo: name,
        whose: who,
        owner: ownerOf(who, program),
        name: name.split("/").at(-1)!,
        visibility,
        group,
        description: stored.described?.text ?? null,
        pushed: Math.max(stored.pushed, artPush),
        pushes: await reaches(env, name, "editor"),
        clone: address(name),
      });
    }
    return { repos: repos.sort((a, b) => b.pushed - a.pushed) };
  },
});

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

export const token = mutation({
  description:
    "Mints a repo-scoped Cloudflare Artifacts Git token for whoever the network allows (read for viewers, write for editors), with its HTTPS remote URL",
  args: {
    type: "object",
    required: ["repo"],
    properties: {
      repo: repoArg,
      scope: { type: "string", enum: ["read", "write"], description: "Requested scope: read or write. Left out, write if you may push directly, else read" },
      ttl: { type: "integer", description: "Seconds until the token expires (60 to 31536000; default 3600)" },
    },
  },
  returns: {
    type: "object",
    required: ["repo", "remote", "token", "scope", "expires_at", "direct"],
    properties: {
      repo: repoArg,
      remote: str("The repo's Cloudflare Artifacts Git smart-HTTP URL"),
      token: str("The repo-scoped Bearer token for Artifacts' Git endpoint"),
      scope: { type: "string", enum: ["read", "write"] },
      expires_at: str("ISO 8601 expiry timestamp"),
      direct: {
        type: "boolean",
        description: "True when git pushes go straight to `remote`; false when pushes transit `git` (for viewer pull requests or GitHub Sync)",
      },
    },
  },
  async handler(args, env: Env<"BLOBS" | "APPS" | "NETWORK" | "GIT">) {
    const name = await named(env, args.repo);
    const art = await reach(env, name);
    const { state } = await Artifacts.requireState(art);
    const editor = await reaches(env, name, "editor");
    if (args.scope === "write" && !editor) {
      throw new RefusedError("you may read this repo but not push to it: open a pull request with git push origin HEAD:refs/pull/<name>");
    }
    let synced = false;
    if (args.scope === undefined && editor) {
      try {
        const res = await env.APPS.call<{ repos: { repo: string }[] }>("github-sync", "repos", {});
        synced = res.repos.some((r) => r.repo === name);
      } catch {
        synced = false;
      }
    }
    const scope: "read" | "write" = args.scope ?? (editor && !synced ? "write" : "read");
    const ttl = args.ttl !== undefined ? Math.max(60, Math.min(31_536_000, Math.trunc(args.ttl))) : 3600;
    const minted = await env.GIT.get(state.artifact).createToken(scope, ttl);
    return {
      repo: name,
      remote: state.remote,
      token: minted.plaintext,
      scope: minted.scope,
      expires_at: minted.expiresAt,
      direct: scope === "write" && !synced,
    };
  },
});

export const pushed = mutation({
  description: "Updates a repo's index (pushed time and README description) and deploys any apps tracking branches that moved after a direct Artifacts push",
  args: {
    type: "object",
    required: ["repo"],
    properties: {
      repo: repoArg,
      moved: {
        type: "array",
        items: { type: "object", required: ["branch", "sha"], properties: { branch: { type: "string" }, sha: { type: "string" } } },
      },
    },
  },
  returns: {
    type: "object",
    required: ["said"],
    properties: { said: { type: "array", items: { type: "string" } } },
  },
  async handler(args, env: Run, ctx) {
    const name = await named(env, args.repo);
    const { state, refs } = await read(env, name);
    ctx.waitUntil(refreshIndex(env, name, state, refs));
    const head = refs.headBranch ?? state.head;
    const pairs: [string, string][] =
      args.moved && args.moved.length > 0
        ? args.moved.map((m) => [m.branch, m.sha])
        : Object.entries(refs.refs)
            .filter(([r]) => r.startsWith("refs/heads/"))
            .map(([r, sha]) => [r.slice("refs/heads/".length), sha]);
    const said = await deploy(env, name, state, head, pairs);
    return { said };
  },
});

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
    const { state, refs, repo } = await read(env, name);
    const head = refs.headBranch ?? state.head;
    const heads = Object.entries(refs.refs).filter(([r]) => r.startsWith("refs/heads/"));
    const found = (
      await Promise.all(
        heads.map(async ([r, sha]) => {
          const commit = await repo.readCommit(sha);
          return commit ? { branch: r.slice("refs/heads/".length), ...summaryOf(commit) } : null;
        }),
      )
    )
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => Number(a.branch !== head) - Number(b.branch !== head) || b.at - a.at);
    return {
      repo: name,
      head,
      whose: whose(name),
      owner: ownerOf(whose(name), await env.NETWORK.program()),
      clone: address(name),
      pushes: await reaches(env, name, "editor"),
      owns: await reaches(env, name, "owner"),
      branches: found,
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

async function tree(env: Run, repoInput: string, ref: string | undefined, path: string | undefined) {
  const name = await named(env, repoInput);
  const { state, refs, repo } = await read(env, name);
  if (Object.keys(refs.refs).length === 0 && !refs.head) return { repo: name, empty: true, clone: address(name), entries: [] };
  const at = rev(state, refs, ref);
  const where = (path ?? "").replace(/^\/+|\/+$/g, "");
  const { sha, commit } = await Artifacts.resolveCommit(repo, refs, at);
  const { entries: raw } = await Artifacts.treeAtPath(repo, commit.treeHash, where);
  const entries = raw
    .map((e) => ({
      name: e.name,
      type: e.type === "tree" ? "tree" : e.type === "gitlink" ? "commit" : "blob",
      mode: e.mode.padStart(6, "0"),
      sha: e.hash,
      size: null as number | null,
    }))
    .sort((a, b) => Number(a.type !== "tree") - Number(b.type !== "tree") || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  let readme: { name: string; text: string } | null = null;
  for (const e of entries) {
    if (e.type === "blob" && /^readme(\.(md|markdown|txt))?$/i.test(e.name)) {
      const blob = await repo.readBlob(e.sha);
      if (blob && blob.size < SHOWN) {
        e.size = blob.size;
        readme = { name: e.name, text: await blob.text() };
        break;
      }
    }
  }
  const [touching, total] = await Promise.all([
    where === "" ? Promise.resolve([commit]) : Artifacts.commitsLog(repo, sha, where, 0, 1),
    Artifacts.countCommits(repo, sha),
  ]);
  return {
    repo: name,
    ref: at,
    path: where,
    clone: address(name),
    entries,
    readme,
    commit: touching[0] ? summaryOf(touching[0]) : null,
    commits: total,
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
    const { state, refs, repo } = await read(env, await named(env, args.repo));
    const at = rev(state, refs, args.ref);
    const clean = args.path.replace(/^\/+|\/+$/g, "");
    const { sha } = await Artifacts.resolveCommit(repo, refs, at);
    const blob = await repo.readFile({ ref: sha, path: clean });
    if (!blob) throw new RefusedError(`${args.path} isn't a file at ${at}`);
    const size = blob.size;
    if (size > SHOWN) return { path: args.path, size, too_large: true };
    const data = await blob.bytes();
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
    const { state, refs, repo } = await read(env, await named(env, args.repo));
    if (Object.keys(refs.refs).length === 0 && !refs.head) return { commits: [], more: false };
    const { sha } = await Artifacts.resolveCommit(repo, refs, rev(state, refs, args.ref));
    const found = await Artifacts.commitsLog(repo, sha, (args.path ?? "").replace(/^\/+|\/+$/g, ""), (args.page ?? 0) * PAGE, PAGE + 1);
    return { commits: found.slice(0, PAGE).map(summaryOf), more: found.length > PAGE };
  },
});

/** One file a commit changed, as `commit` lists it: where it is, whether it's there at either end, and the blob either
 * side of it. */
const blobArg = { type: ["string", "null"], description: "The blob's SHA, or null where the file isn't there" } as const;
const changedFileArg = {
  type: "object",
  required: ["path", "before", "after"],
  properties: {
    path: { type: "string" },
    before: blobArg,
    after: blobArg,
  },
} as const;
const changedFileSchema = {
  type: "object",
  required: ["path", "status", "before", "after"],
  properties: {
    path: { type: "string" },
    status: str("added, removed or changed"),
    before: blobArg,
    after: blobArg,
  },
} as const;

export const commit = query({
  description: "One commit: its message, author, time, parents, and the files it changed. `patches` has their diffs, a few at a time",
  args: { type: "object", required: ["repo", "sha"], properties: { repo: repoArg, sha: str("The commit's sha, or its start") } },
  returns: {
    type: "object",
    required: ["sha", "parents", "author", "email", "at", "message", "files"],
    properties: {
      sha: { type: "string" },
      parents: { type: "array", items: { type: "string" } },
      author: { type: "string" },
      email: { type: "string" },
      at: ms("When"),
      message: { type: "string" },
      files: { type: "array", description: "What it changed, in path order", items: changedFileSchema },
    },
  },
  async handler(args, env: Run) {
    const name = await named(env, args.repo);
    // A commit's own sha is read without the repo's refs, which nothing here else needs.
    const full = /^[0-9a-f]{40}$/i.test(args.sha);
    const { refs, repo } = full ? { refs: null, repo: (await bare(env, name)).repo } : await read(env, name);
    const commit = full ? await repo.readCommit(args.sha.toLowerCase()) : (await Artifacts.resolveCommit(repo, refs!, args.sha)).commit;
    if (!commit) throw new RefusedError(`${args.sha} isn't in this repo`);
    const files = await Artifacts.commitFiles(repo, commit);
    return {
      sha: commit.hash,
      parents: [...commit.parents],
      author: commit.author.name,
      email: commit.author.email,
      at: commit.committedAt * 1000,
      message: commit.message.trim(),
      files: files.map((file) => ({
        path: file.path,
        status: !file.oldHash ? "added" : !file.newHash ? "removed" : "changed",
        before: file.oldHash,
        after: file.newHash,
      })),
    };
  },
});

export const patches = query({
  description: "The patches of some of a commit's files, as `commit` lists them, and how many lines each added and removed: a few at once, so its page fills in as they come",
  args: {
    type: "object",
    required: ["repo", "files"],
    properties: { repo: repoArg, files: { type: "array", description: "Files of one commit, as `commit` lists them", items: changedFileArg } },
  },
  returns: {
    type: "object",
    required: ["patches"],
    properties: {
      patches: {
        type: "array",
        items: {
          type: "object",
          required: ["path", "patch", "ins", "del"],
          properties: {
            path: { type: "string" },
            patch: { type: "string" },
            ins: { type: "integer", description: "How many lines it added" },
            del: { type: "integer", description: "How many lines it removed" },
            binary: { type: "boolean", description: "True where it isn't text, or is too large to read" },
          },
        },
      },
    },
  },
  async handler(args, env: Run) {
    const { repo } = await bare(env, await named(env, args.repo));
    const read = await Promise.all(
      args.files.map(async (file) => {
        const patch = await Artifacts.patchOf(repo, { path: file.path, oldHash: file.before, newHash: file.after, oldMode: null, newMode: null });
        return { path: file.path, ...patch };
      }),
    );
    return { patches: read };
  },
});

// Synthesizes open PR metadata for any `refs/pull/<name>` pushed directly to Artifacts without transiting `git`.
async function discoveredPRs(repo: ReturnType<Env<"GIT">["GIT"]["get"]>, state: State, refs: Artifacts.RefList): Promise<Record<string, PullRequest>> {
  const merged: Record<string, PullRequest> = { ...state.pull_requests };
  const head = refs.headBranch ?? state.head;
  for (const [ref, sha] of Object.entries(refs.refs)) {
    if (!ref.startsWith("refs/pull/")) continue;
    const prName = ref.slice("refs/pull/".length);
    const existing = merged[prName];
    if (existing && existing.state === "open") continue;
    const commit = await repo.readCommit(sha);
    merged[prName] = {
      by: commit?.author.name ?? state.by,
      into: head,
      title: commit ? subjectOf(commit) : prName,
      at: commit ? commit.committedAt * 1000 : Date.now(),
      state: "open",
    };
  }
  return merged;
}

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
    const { state, refs, repo } = await read(env, await named(env, args.repo));
    const all = await discoveredPRs(repo, state, refs);
    const found = await Promise.all(
      Object.entries(all).map(async ([name, about]) => {
        const tip = about.commit ?? refs.refs[`refs/pull/${name}`];
        const into = about.state === "open" ? refs.refs[`refs/heads/${about.into}`] : about.from;
        const commits = tip ? (await Artifacts.commitsBetween(repo, into, tip)).map(summaryOf) : [];
        return { ...about, name, commits };
      }),
    );
    return { pull_requests: found.sort((a, b) => Number(a.state !== "open") - Number(b.state !== "open") || b.at - a.at) as never };
  },
});

async function validated(env: Env<"HOOKS">, name: string, who: string, updates: readonly JsonObject[], more: JsonObject) {
  if (updates.length === 0) return null;
  const answer = await env.HOOKS.validate("push", { repo: name, by: who, updates, pack: null, ...more });
  return answer.ok ? null : answer.reason;
}

const openPR = (all: Record<string, PullRequest>, name: string): PullRequest => {
  const about = all[name];
  if (!about) throw new RefusedError(`There's no pull request ${name}.\n\n\`repos pull_requests\` lists them.`);
  if (about.state !== "open") throw new RefusedError(`${name} was ${about.state} already.`);
  return about;
};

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
    const art = await reach(env, name, "editor");
    const who = by(ctx);
    const { people } = await env.APPS.call<{ people: { called?: string; email?: string }[] }>("sign-in", "people", { users: [who] });
    const { state } = await Artifacts.requireState(art);
    const repo = env.GIT.get(state.artifact);
    const refs = await Artifacts.listRefs(env, state);
    const all = await discoveredPRs(repo, state, refs);
    const about = openPR(all, args.pull_request);
    const prRef = `refs/pull/${args.pull_request}`;
    const tip = refs.refs[prRef];
    if (!tip) throw new RefusedError(`There's no pull request ${args.pull_request}.\n\n\`repos pull_requests\` lists them.`);
    const into = `refs/heads/${about.into}`;
    const base = refs.refs[into];
    const made =
      base === undefined || (await Artifacts.isAncestor(repo, base, tip))
        ? { merged: tip, pack: null as Uint8Array | null }
        : await Artifacts.createMergeCommit(repo, base, tip, `Take ${args.pull_request}: ${about.title}`, people[0] ?? {}, who);
    const updates = [
      { ref: into, old: base ?? ZERO, new: made.merged },
      { ref: prRef, old: tip, new: ZERO },
    ];
    const why = await validated(env, name, who, updates, { merge: args.pull_request });
    if (why) throw new RefusedError(why);
    const pushedRes = await Artifacts.pushToArtifacts(env, state, updates, made.pack);
    if (!pushedRes.ok) throw new RefusedError(`Couldn't merge ${args.pull_request}: ${pushedRes.reason}`);
    const merged: PullRequest = { ...about, state: "merged", commit: tip, from: base ?? null, by_then: who, then: Date.now() };
    const nextState = await Artifacts.updateState(art, (was) => ({
      ...was,
      pull_requests: { ...was.pull_requests, [args.pull_request]: merged },
    }));
    ctx.waitUntil(refreshIndex(env, name, nextState));
    return { pull_request: args.pull_request, into: about.into, sha: made.merged };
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
    const art = await writable(env, name);
    const who = by(ctx);
    const editor = await reaches(env, name, "editor");
    const { state } = await Artifacts.requireState(art);
    const repo = env.GIT.get(state.artifact);
    const refs = await Artifacts.listRefs(env, state);
    const all = await discoveredPRs(repo, state, refs);
    const about = openPR(all, args.pull_request);
    if (!editor && about.by !== who) throw new RefusedError(`Only whoever pushes to ${name}, or opened ${args.pull_request}, closes it.`);
    const prRef = `refs/pull/${args.pull_request}`;
    const tip = refs.refs[prRef];
    if (tip) {
      const updates = [{ ref: prRef, old: tip, new: ZERO }];
      const why = await validated(env, name, who, updates, {});
      if (why) throw new RefusedError(why);
      const pushedRes = await Artifacts.pushToArtifacts(env, state, updates, null);
      if (!pushedRes.ok) throw new RefusedError(`Couldn't close ${args.pull_request}: ${pushedRes.reason}`);
    }
    const closed: PullRequest = {
      ...about,
      state: "closed",
      commit: tip ?? about.commit ?? null,
      from: refs.refs[`refs/heads/${about.into}`] ?? null,
      by_then: who,
      then: Date.now(),
    };
    await Artifacts.updateState(art, (was) => ({
      ...was,
      pull_requests: { ...was.pull_requests, [args.pull_request]: closed },
    }));
    return { pull_request: args.pull_request };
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

// ---- Smart HTTP proxy to Cloudflare Artifacts (for viewer PR pushes, GitHub Sync validation, and legacy clients)

async function bodyOf(env: Env<"BLOBS">, args: { body?: string; upload?: string }): Promise<Uint8Array | null> {
  if (args.upload) {
    const blob = await env.BLOBS.get(args.upload);
    if (!blob) throw new RefusedError("What git sent isn't there any more.");
    const data = new Uint8Array(await blob.arrayBuffer());
    await env.BLOBS.delete(args.upload);
    return data;
  }
  if (args.body) return Uint8Array.fromBase64(args.body);
  return null;
}

async function receivePack(
  env: Run & Env<"HOOKS">,
  ctx: CallContext,
  name: string,
  art: Artifact,
  state: State,
  body: Uint8Array,
): Promise<Wire.Answer> {
  const editor = await reaches(env, name, "editor");
  const who = by(ctx);
  const { commands, caps, pack } = Wire.commands(body);
  const refs = await Artifacts.listRefs(env, state);
  const head = refs.headBranch ?? state.head;
  const accepted: Wire.Command[] = [];
  const results: (readonly [string, Wire.Result])[] = [];

  for (const command of commands) {
    const { old, new: next, ref } = command;
    const now = refs.refs[ref] ?? ZERO;
    const valid = ref.startsWith("refs/pull/") ? /^[a-z0-9][a-z0-9_-]*$/.test(ref.slice("refs/pull/".length)) : validRefName(ref);
    if (!valid) {
      results.push([ref, { no: "a repo keeps branches, tags and pull_requests (refs/pull/<name>)" }]);
      continue;
    }
    if (now === next) {
      results.push([ref, "ok"]);
      continue;
    }
    if (ref.startsWith("refs/pull/")) {
      const prName = ref.slice("refs/pull/".length);
      const was = state.pull_requests[prName];
      if (next === ZERO) {
        results.push([ref, { no: "a pull request is closed with `repos close`, not deleted" }]);
        continue;
      }
      if (was && was.state === "open" && was.by !== who && !editor) {
        results.push([ref, { no: `${prName} is someone else's pull_request: pick another name` }]);
        continue;
      }
      if (now !== old) {
        results.push([ref, { no: "fetch first: it moved since you fetched" }]);
        continue;
      }
      accepted.push(command);
      results.push([ref, "ok"]);
      continue;
    }
    if (!editor) {
      results.push([ref, { no: "you may read this repo but not push to it: open a pull request with git push origin HEAD:refs/pull/<name>" }]);
      continue;
    }
    if (now !== old) {
      results.push([ref, { no: "fetch first: it moved since you fetched" }]);
      continue;
    }
    accepted.push(command);
    results.push([ref, "ok"]);
  }

  if (accepted.length > 0) {
    const updates = accepted.map((c) => ({ ref: c.ref, old: refs.refs[c.ref] ?? ZERO, new: c.new }));
    const why = await validated(env, name, who, updates, { pack: pack.length ? pack.toBase64() : null });
    if (why) {
      const said = why.replace(/\s*[\x00-\x1f\x7f]+\s*/g, " ");
      return Wire.report(
        results.map(([ref, r]) => [ref, r === "ok" ? { no: said } : r] as const),
        caps,
      );
    }
    const pushedRes = await Artifacts.pushToArtifacts(env, state, updates, pack);
    if (!pushedRes.ok) {
      const said = pushedRes.reason.replace(/\s*[\x00-\x1f\x7f]+\s*/g, " ");
      return Wire.report(
        results.map(([ref, r]) => [ref, r === "ok" ? { no: pushedRes.results[ref] ?? said } : r] as const),
        caps,
      );
    }
    // Record PR metadata for any `refs/pull/<name>` accepted.
    const prCommands = accepted.filter((c) => c.ref.startsWith("refs/pull/") && c.new !== ZERO);
    if (prCommands.length > 0) {
      const repo = env.GIT.get(state.artifact);
      const additions: Record<string, PullRequest> = {};
      for (const c of prCommands) {
        const prName = c.ref.slice("refs/pull/".length);
        const commit = await repo.readCommit(c.new);
        const was = state.pull_requests[prName];
        additions[prName] = {
          by: who,
          into: was?.state === "open" ? was.into : head,
          title: commit ? subjectOf(commit) : prName,
          at: Date.now(),
          state: "open",
        };
      }
      await Artifacts.updateState(art, (was) => ({ ...was, pull_requests: { ...was.pull_requests, ...additions } }));
    }
  }

  if (results.some(([, r]) => r === "ok")) ctx.waitUntil(refreshIndex(env, name, state));
  const moved = accepted
    .filter((c) => c.new !== ZERO && c.ref.startsWith("refs/heads/"))
    .map((c) => [c.ref.slice("refs/heads/".length), c.new] as const);
  const said = await deploy(env, name, state, head, moved);
  return Wire.report(results, caps, said);
}

async function deploy(
  env: Run,
  name: string,
  state: State,
  head: string,
  moved: readonly (readonly [string, string])[],
): Promise<string[]> {
  if (moved.length === 0) return [];
  const repo = env.GIT.get(state.artifact);
  const cache: Artifacts.TreeCache = new Map();
  const todo = new Map<string, { app: string; commit: string; from: NonNullable<Awaited<ReturnType<Names["APPS"]["deployed"]>>[number]["from"]> }>();
  for (const deployed of await env.APPS.deployed()) {
    const from = deployed.from;
    if (!from || !from.source.endsWith(`::${name}`)) continue;
    for (const [branch, commitSha] of moved) {
      if (![branch, `refs/heads/${branch}`].includes(from.ref ?? head)) continue;
      if (from.commit === commitSha) continue;
      const [oldCommit, newCommit] = await Promise.all([
        from.commit ? repo.readCommit(from.commit) : Promise.resolve(null),
        repo.readCommit(commitSha),
      ]);
      const [oldTree, newTree] = await Promise.all([
        Artifacts.hashAtPath(repo, oldCommit?.treeHash, from.path, cache),
        Artifacts.hashAtPath(repo, newCommit?.treeHash, from.path, cache),
      ]);
      if (oldTree !== null && oldTree === newTree) continue;
      const app = deployed.app.split("/").at(-1)!;
      todo.set(`${app}\0${from.path ?? ""}`, { app, commit: commitSha, from });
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

export const gitRequest = mutation({
  name: "git",
  idempotent: true,
  description:
    "Carries one request of git's smart HTTP protocol to a repo's Cloudflare Artifacts endpoint (for viewer pull requests, GitHub Sync pre-receive checks, or older clients)",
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
    const art = await reach(env, name);
    const { state } = await Artifacts.requireState(art);
    const body = await bodyOf(env, args);
    const [route, query = ""] = args.path.split("?", 2) as [string, string?];
    if (route === "info/refs" && query === "service=git-receive-pack") {
      const refs = await Artifacts.listRefs(env, state);
      const answer = Wire.advertise(refs.refs);
      return new Response(new Uint8Array(answer.body), { headers: { "content-type": answer.type } });
    }
    if (route === "git-receive-pack") {
      const answer = await receivePack(env, ctx, name, await writable(env, name), state, body ?? new Uint8Array());
      return new Response(new Uint8Array(answer.body), { headers: { "content-type": answer.type } });
    }
    if (route === "info/refs" || route === "git-upload-pack") {
      const tok = await env.GIT.get(state.artifact).createToken("read", 120);
      const headers: Record<string, string> = { authorization: `Bearer ${tok.plaintext}` };
      if (args.protocol) headers["git-protocol"] = args.protocol;
      if (args.encoding) headers["content-encoding"] = args.encoding;
      if (route === "git-upload-pack") headers["content-type"] = "application/x-git-upload-pack-request";
      const res = await env.FETCH(`${state.remote}/${args.path}`, {
        method: body ? "POST" : "GET",
        headers,
        body: body ? new Uint8Array(body) : undefined,
      });
      if (!res.ok) throw new Error(`Artifacts ${route} failed (${res.status}): ${await res.text()}`);
      return new Response(await res.arrayBuffer(), {
        headers: { "content-type": res.headers.get("content-type") ?? "application/octet-stream" },
      });
    }
    throw new RefusedError(`${args.path} isn't a request of git's smart HTTP protocol`);
  },
});

// ---- Hooks

const indexed = async (env: Env<"BLOBS" | "APPS" | "NETWORK" | "GIT">, name: string, to: string) => {
  await setEntry(env, name, (was) => {
    if (!was) return null;
    if (to === "deleted") return { ...was, removed: was.removed ?? Date.now() };
    if (to === "active") {
      const { removed: _removed, ...rest } = was;
      return rest;
    }
    return null;
  });
  if (to === "purged") {
    const was = await entry(env, name);
    if (was?.removed) {
      if (was.artifact) await env.GIT.delete(was.artifact).catch(() => {});
      await env.BLOBS.delete(`index/${name}`);
    }
  }
};

export const softDeleteMoved = onHook({
  hook: "soft-delete.moved",
  async handler(about: JsonObject, env: Env<"BLOBS" | "APPS" | "NETWORK" | "GIT">) {
    const { artifact, to } = about as { artifact: string; to: string };
    if (REPO.test(artifact)) await indexed(env, artifact, to);
  },
});

// A repo an app was deployed from: its Cloudflare Artifacts remote URL and a short-lived read token for the deploy builder.
export const source = onHook({
  hook: "source",
  async handler(about: JsonObject, env: Env<"BLOBS" | "APPS" | "NETWORK" | "GIT">) {
    const name = /^[a-z][a-z0-9+.-]*::(.+)$/.exec(about.source as string)?.[1];
    if (!name || !REPO.test(name)) return null;
    let art: Artifact;
    try {
      art = await reach(env, name);
    } catch {
      return null;
    }
    const found = await Artifacts.readState(art);
    if (!found) return null;
    const tok = await env.GIT.get(found.state.artifact).createToken("read", 300);
    return { remote: found.state.remote, token: tok.plaintext };
  },
});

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
