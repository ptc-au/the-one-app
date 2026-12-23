/// <reference path="../plugin-api.d.ts" />

// Git reads a name that starts with "-" as an option, so those are refused.
function checkRef(name: string): string {
  if (!name || name.startsWith("-") || /[\s~^:?*\[\\\x00-\x1f]|\.\.|@\{/.test(name)) throw new Error(`"${name}" isn't a valid branch name.`);
  return name;
}

// Reads `git status --porcelain=v2 --branch -z`.
function parseStatus(output: string) {
  const status = { branch: null as string | null, ahead: 0, behind: 0, files: [] as { path: string; state: string }[] };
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
      status.files.push({ path: entry.split(" ").slice(8).join(" "), state: entry.slice(2, 4) });
    } else if (entry.startsWith("2 ")) {
      status.files.push({ path: entry.split(" ").slice(9).join(" "), state: entry.slice(2, 4) });
      index++; // The next entry is the old name.
    } else if (entry.startsWith("u ")) {
      status.files.push({ path: entry.split(" ").slice(10).join(" "), state: "conflict" });
    }
  }
  return status;
}

export default {
  id: "repo",
  setup(ctx) {
    async function git(repo: Thing, args: string[], options: { cwd?: string; stdin?: string } = {}): Promise<string> {
      const result = await ctx.device.process.run(repo.config.device, {
        command: "git", args, cwd: options.cwd ?? repo.config.path, stdin: options.stdin, timeout_ms: 120_000,
      });
      if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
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
      const found = (await worktrees(repo)).find((candidate) => candidate.path === worktree);
      if (!found) throw new Error(`${repo.title} has no worktree at ${worktree}.`);
      return found.path;
    }

    async function createWorktree(repo: Thing, branch: string, base: string) {
      const path = `${repo.config.worktrees ?? `${repo.config.path}.worktrees`}/${checkRef(branch).replaceAll("/", "-")}`;
      await git(repo, ["worktree", "add", "-b", branch, path, base]);
      return { path, branch };
    }

    // The repo a session works in: one it's connected to, or the only one in its workspace.
    async function repoFor(session_id: string, device: string): Promise<Thing | null> {
      const onDevice = (thing: Thing) => thing.type_id === "repo" && thing.config.device === device;
      const connected = (await ctx.thing.connections(session_id)).find(onDevice);
      if (connected) return connected;
      const session = await ctx.thing.get(session_id);
      const nearby = (await ctx.thing.list({ type_id: "repo", parent_id: session!.parent_id! })).filter(onDevice);
      return nearby.length === 1 ? nearby[0] : null;
    }

    const branchFor = (session_id: string) => `one/${session_id.replaceAll(/[^A-Za-z0-9]/g, "").slice(-12)}`;

    ctx.transform("session.prepare", async (value) => {
      if (value.cwd) return value;
      const repo = await repoFor(value.session_id, value.device);
      if (!repo) return value;
      const worktree = await createWorktree(repo, branchFor(value.session_id), repo.config.base ? checkRef(repo.config.base) : "HEAD");
      return { ...value, cwd: worktree.path };
    });

    // Moves a session's work to a checkout of the same repo on another device. It arrives as uncommitted changes.
    ctx.transform("session.carry", async (value) => {
      const from = await repoFor(value.session_id, value.from_device);
      if (!from || !value.cwd) return value;
      if (!(await worktrees(from)).some((worktree) => worktree.path === value.cwd)) return value;
      const to = await repoFor(value.session_id, value.to_device);
      if (!to) throw new Error(`${from.title} isn't checked out on that device.`);

      const [from_url, to_url] = await Promise.all([from, to].map((repo) => git(repo, ["remote", "get-url", "origin"])));
      if (from_url.trim() !== to_url.trim()) throw new Error(`${to.title} on that device is a different repo.`);

      // Start from the last commit both devices can get from the remote.
      const base = (await git(from, ["merge-base", "HEAD", from.config.base ? checkRef(from.config.base) : "origin/HEAD"], { cwd: value.cwd })).trim();
      await git(from, ["add", "--all"], { cwd: value.cwd });
      const patch = await git(from, ["diff", "--cached", "--binary", base], { cwd: value.cwd });
      await git(to, ["fetch", "origin"]);
      const worktree = await createWorktree(to, branchFor(value.session_id), base);
      if (patch) await git(to, ["apply", "--binary", "-"], { cwd: worktree.path, stdin: patch });
      return { ...value, cwd: worktree.path };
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
          description: "Show changes as a patch. Without base, it shows uncommitted changes. With base, everything since that branch.",
          permission: "read",
          input_schema: { type: "object", properties: { ...WORKTREE, base: { type: "string" } } },
          async handler({ worktree, base }, { call: { thing } }) {
            const cwd = await folderOf(thing, worktree);
            const against = base ? ["--merge-base", checkRef(base)] : ["HEAD"];
            const [patch, untracked] = await Promise.all([
              git(thing, ["diff", "--no-ext-diff", ...against], { cwd }),
              git(thing, ["ls-files", "--others", "--exclude-standard", "-z"], { cwd }),
            ]);
            return { patch, new_files: untracked.split("\0").filter(Boolean) };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
