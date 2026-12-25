/// <reference path="../plugin-api.d.ts" />

// Git reads a name that starts with "-" as an option, so those are refused.
function checkRef(name: string): string {
  if (!name || name === "." || /^[-\/]/.test(name) || /[\s~^:?*\[\\\x00-\x1f]|\.\.|@\{/.test(name)) throw new Error(`"${name}" isn't a valid branch name.`);
  return name;
}

// The same folder can be written with or without a "/" at its end.
const trimPath = (path: string) => path.replace(/\/+$/, "") || "/";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const STATES: Record<string, string> = {
  A: "added", C: "copied", D: "deleted", M: "modified", R: "renamed", T: "type changed", U: "conflict",
};

interface ChangedFile {
  path: string;
  state: string;
  /** The old path of a renamed file. */
  from?: string;
}

// Git gives two letters, one for what's staged and one for what isn't. The one that isn't a dot says what happened.
function stateOf(letters: string): string {
  const [staged, unstaged] = letters;
  return STATES[staged === "." ? unstaged : staged] ?? "modified";
}

// Reads `git status --porcelain=v2 --branch -z`.
function parseStatus(output: string) {
  const status = { branch: null as string | null, ahead: 0, behind: 0, files: [] as ChangedFile[] };
  const entries = output.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.startsWith("# branch.head ")) {
      const head = entry.slice("# branch.head ".length);
      status.branch = head === "(detached)" ? null : head;
    } else if (entry.startsWith("# branch.ab ")) {
      const [ahead, behind] = entry.slice("# branch.ab ".length).split(" ").map(Number);
      status.ahead = ahead;
      status.behind = Math.abs(behind);
    } else if (entry.startsWith("? ")) {
      status.files.push({ path: entry.slice(2), state: "new" });
    } else if (entry.startsWith("1 ")) {
      status.files.push({ path: entry.split(" ").slice(8).join(" "), state: stateOf(entry.slice(2, 4)) });
    } else if (entry.startsWith("2 ")) {
      status.files.push({ path: entry.split(" ").slice(9).join(" "), state: stateOf(entry.slice(2, 4)), from: entries[++index] });
    } else if (entry.startsWith("u ")) {
      status.files.push({ path: entry.split(" ").slice(10).join(" "), state: "conflict" });
    }
  }
  return status;
}

// Reads `git diff -z --raw --numstat --patch`: the changed files, then their line counts in the same order, then the patch.
function parseDiff(output: string) {
  const files: (ChangedFile & { added: number | null; removed: number | null })[] = [];
  let at = 0;
  const next = () => {
    const end = output.indexOf("\0", at);
    const entry = output.slice(at, end);
    at = end + 1;
    return entry;
  };
  while (output[at] === ":") {
    const letter = next().split(" ")[4][0];
    const from = letter === "R" || letter === "C" ? next() : undefined;
    files.push({ path: next(), state: STATES[letter] ?? "modified", ...(from === undefined ? {} : { from }), added: null, removed: null });
  }
  for (const file of files) {
    const [added, removed] = next().split("\t");
    // A renamed file's two names are entries of their own.
    if (file.from !== undefined) at = output.indexOf("\0", output.indexOf("\0", at) + 1) + 1;
    // A binary file has "-" for its counts.
    if (added !== "-") Object.assign(file, { added: Number(added), removed: Number(removed) });
  }
  return { patch: output.slice(at).replace(/^\0/, ""), files };
}

export default {
  id: "repo",
  setup(ctx) {
    async function git(repo: Thing, args: string[], options: { cwd?: string } = {}): Promise<string> {
      if (!repo.config.device || !repo.config.path) throw new Error(`${repo.title} isn't set up yet. It needs a device and the folder of its checkout there.`);
      const result = await ctx.device.process.run(repo.config.device, {
        command: "git", args, cwd: options.cwd ?? repo.config.path, timeout_ms: 60_000,
      });
      if (result.code !== 0) {
        // Git's own errors start like this. The lines around them are hints for a terminal.
        const reason = result.stderr.match(/^(?:fatal|error): (.*)/m)?.[1] ?? result.stderr.trim();
        throw new Error(`git ${args[0]} failed in ${repo.title}: ${reason || `it stopped with code ${result.code}`}`);
      }
      return result.stdout;
    }

    async function worktrees(repo: Thing) {
      const output = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
      return output.split("\0\0").filter(Boolean).map((block) => {
        const lines = block.split("\0");
        const value = (key: string) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
        return { path: value("worktree")!, branch: value("branch")?.replace("refs/heads/", "") ?? null };
      });
    }

    // Only this repo's own folders can be used, never any path on the device.
    async function folderOf(repo: Thing, worktree?: string): Promise<string> {
      if (!worktree) return repo.config.path;
      const found = (await worktrees(repo)).find((candidate) => trimPath(candidate.path) === trimPath(worktree));
      if (!found) throw new Error(`${repo.title} has no worktree at ${worktree}.`);
      return found.path;
    }

    // The worktree that `cwd` is in, and the folder in it, or null when `cwd` isn't in any of this repo's folders.
    async function placeOf(repo: Thing, cwd: string): Promise<{ root: string; folder: string } | null> {
      const path = trimPath(cwd);
      if (path.split("/").includes("..")) throw new Error(`${path} has ".." in it, so its repo can't be found. Give the session the full path of its folder.`);
      // One worktree can be inside another, so the longest path that fits is the right one.
      const [root] = (await worktrees(repo)).map((worktree) => trimPath(worktree.path))
        .filter((root) => path === root || path.startsWith(root === "/" ? root : `${root}/`)).sort((a, b) => b.length - a.length);
      if (!root) return null;
      if (path === root) return { root, folder: "" };
      // A folder in there can also belong to another repo, like a submodule or a clone.
      const top = (await git(repo, ["rev-parse", "--show-toplevel"], { cwd: path })).replace(/\r?\n$/, "");
      if (trimPath(top) !== root) throw new Error(`${path} is in another git repo inside ${repo.title}. Add that one as a repo too, so its work can move.`);
      return { root, folder: path.slice(root.length).replace(/^\//, "") };
    }

    // A branch name can't have "~" in it, so `feat/foo` and `feat-foo` never get the same folder.
    const pathFor = (repo: Thing, branch: string) =>
      `${repo.config.worktrees ?? `${repo.config.path}.worktrees`}/${checkRef(branch).replaceAll("/", "~")}`;

    async function createWorktree(repo: Thing, branch: string, base: string) {
      const path = pathFor(repo, branch);
      await git(repo, ["worktree", "add", "-b", branch, path, base]);
      return { path, branch };
    }

    // Opens a branch at `commit`. A session that comes back to a device finds the branch it left there, which only moves
    // forward: if it has commits of its own, git refuses and nothing is lost.
    async function resumeWorktree(repo: Thing, branch: string, commit: string): Promise<string> {
      if (!(await git(repo, ["for-each-ref", `refs/heads/${branch}`])).trim()) return (await createWorktree(repo, branch, commit)).path;
      let path = (await worktrees(repo)).find((worktree) => worktree.branch === branch)?.path;
      if (!path) {
        path = pathFor(repo, branch);
        await git(repo, ["worktree", "add", path, branch]);
      }
      await git(repo, ["merge", "--ff-only", commit], { cwd: path });
      return path;
    }

    // The repos a session can work in on a device: those it's connected to, then the others in its workspace.
    async function reposFor(session_id: string, device: string): Promise<Thing[]> {
      const session = await ctx.thing.get(session_id);
      const connected = await ctx.thing.connections(session_id);
      const nearby = await ctx.thing.list({ type_id: "repo", parent_id: session!.parent_id! });
      const repos = [...connected, ...nearby].filter((thing) => thing.type_id === "repo" && thing.config.device === device);
      return [...new Map(repos.map((repo) => [repo.id, repo])).values()];
    }

    // The first thing `look` finds. A repo that can't be read is skipped, but if no other one fits, its error is
    // thrown: it may have been the right one.
    async function search<T>(repos: Thing[], look: (repo: Thing) => Promise<T | null>): Promise<T | null> {
      const errors: unknown[] = [];
      for (const repo of repos) {
        try {
          const found = await look(repo);
          if (found) return found;
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
      return null;
    }

    const originOf = async (repo: Thing) => (await git(repo, ["remote", "get-url", "origin"])).trim();

    const branchFor = (session_id: string) => `one/${session_id.replaceAll(/[^A-Za-z0-9]/g, "").slice(-12)}`;

    // Moves a session's work to a checkout of the same repo on another device. Devices only share what's on the remote,
    // so the work has to be there first. This never commits or pushes by itself.
    ctx.transform("session.carry", async (value) => {
      if (!value.cwd) return value;
      const source = await search(await reposFor(value.session_id, value.from_device), async (repo) => {
        const place = await placeOf(repo, value.cwd);
        return place && { from: repo, place };
      });
      if (!source) return value;
      const { from, place } = source;
      const cwd = place.root;

      const origin = await originOf(from);
      const to = await search(await reposFor(value.session_id, value.to_device), async (repo) => ((await originOf(repo)) === origin ? repo : null));
      if (!to) throw new Error(`${from.title} isn't checked out on that device. Add a repo there with the same origin, then move this session.`);

      const { files } = parseStatus(await git(from, ["status", "--porcelain=v2", "--branch", "-z"], { cwd }));
      if (files.length) throw new Error(`This session has ${files.length} uncommitted file${files.length === 1 ? "" : "s"}. Commit and push first, then move it.`);
      const unpushed = Number(await git(from, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin"], { cwd }));
      if (unpushed) throw new Error(`This session has ${unpushed} commit${unpushed === 1 ? "" : "s"} that ${unpushed === 1 ? "isn't" : "aren't"} pushed. Push first, then move it.`);
      const head = (await git(from, ["rev-parse", "HEAD"], { cwd })).trim();
      await git(to, ["fetch", "origin"]);
      // An empty or ignored folder isn't in git, so it won't be there. Then the session starts at the top.
      const is_there = place.folder && (await git(from, ["ls-tree", "-d", head, "--", place.folder], { cwd })).includes(" tree ");
      const root = await resumeWorktree(to, branchFor(value.session_id), head);
      return { ...value, cwd: is_there ? `${trimPath(root)}/${place.folder}` : root, carried: true };
    });

    const WORKTREE = { worktree: { type: "string", description: "A worktree's path. Leave out for the main checkout." } };

    ctx.thing.register({
      type_id: "repo",
      title: "Repo",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "See branches and changes", role: "viewer" },
        { permission: "write", title: "Add and remove worktrees", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          device: { type: "string" },
          path: { type: "string", description: "The checkout's full path on the device." },
          base: { type: "string", description: "The branch new work starts from, like origin/main." },
          worktrees: { type: "string", description: "Where worktrees go. Leave out to put them next to the checkout." },
        },
        required: ["device", "path"],
      },
      tools: [
        {
          name: "repo_status",
          description: "Show the branch, how far it is from its remote, and the changed files.",
          permission: "read",
          input_schema: { type: "object", properties: WORKTREE },
          handler: async ({ worktree }, { call: { thing } }) =>
            parseStatus(await git(thing, ["status", "--porcelain=v2", "--branch", "-z"], { cwd: await folderOf(thing, worktree) })),
        },
        {
          name: "repo_branches",
          description: "List local branches, newest first, and the worktree each one is open in.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const format = "%(refname:short)%09%(objectname:short)%09%(committerdate:iso-strict)%09%(worktreepath)";
            const output = await git(thing, ["for-each-ref", "--sort=-committerdate", `--format=${format}`, "refs/heads"]);
            return output.split("\n").filter(Boolean).map((line) => {
              const [name, commit, committed_at, worktree] = line.split("\t");
              return { name, commit, committed_at, worktree: worktree || null };
            });
          },
        },
        {
          name: "worktree_create",
          description: "Make a new branch in its own worktree.",
          permission: "write",
          input_schema: {
            type: "object",
            properties: { branch: { type: "string" }, base: { type: "string" } },
            required: ["branch"],
          },
          handler: ({ branch, base }, { call: { thing } }) => createWorktree(thing, branch, checkRef(base ?? thing.config.base ?? "HEAD")),
        },
        {
          name: "worktree_remove",
          description: "Remove a worktree. Its branch stays. Fails if it has uncommitted changes, unless discard is true.",
          permission: "write",
          input_schema: {
            type: "object",
            properties: { worktree: { type: "string" }, discard: { type: "boolean" } },
            required: ["worktree"],
          },
          async handler({ worktree, discard }, { call: { thing } }) {
            const path = await folderOf(thing, worktree);
            await git(thing, ["worktree", "remove", ...(discard === true ? ["--force"] : []), path]);
            return { removed: path };
          },
        },
        {
          name: "repo_diff",
          description: "Show changes as a patch, with each changed file and its line counts. Without base, it shows uncommitted changes. With base, everything since that branch. Files that git doesn't track yet are only named, in new_files.",
          permission: "read",
          input_schema: { type: "object", properties: { ...WORKTREE, base: { type: "string" } } },
          async handler({ worktree, base }, { call: { thing } }) {
            const cwd = await folderOf(thing, worktree);
            const status = await git(thing, ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"], { cwd });
            // Before the first commit there's no HEAD.
            const head = status.includes("# branch.oid (initial)") ? EMPTY_TREE : "HEAD";
            const against = base ? ["--merge-base", checkRef(base)] : [head];
            const diff = await git(thing, ["diff", "-z", "--raw", "--numstat", "--patch", ...against], { cwd });
            const new_files = parseStatus(status).files.filter((file) => file.state === "new").map((file) => file.path);
            return { ...parseDiff(diff), new_files };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
