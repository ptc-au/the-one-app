// What builds an app, with Bun (`bun job.ts <fetch|build> <folder>`). It runs on the machine of whoever deploys (the CLI,
// `clients/cli/src/local.rs`), in the release's run that builds the core's apps (`edge.js`), and in the edge's build sandbox
// (`../build.ts`) for an app built where nobody has Bun. It reads and writes the files of `<folder>`, whose `job.json` says
// what to do, and ends with a `done.json`: `{ error }` for something wrong with the app, or `{}`. The tools it builds with are
// beside it (`tools/`, assembled by `edge.js` and served as `/deploy-tools.tgz`: this file is `job/job.ts` in it): the bundler
// (`v8/bundle`), the deploy check and route lister (`v8/check`, with the types it checks against, `v8/types` and `ui/src`) and
// the UI library's builder (`ui/build`).
//
// - `fetch` reads the commit and the app's folder at it as `source.zip`, and says what it's from (`from.json`): from the
//   repo `job.local` is the folder of, with `from.dirty` the files on disk as they are, or else from a clone of the repo
//   `job.from.source` names (an Artifacts `remote` + `token` for a repo of the network's Git Repos). The apps it imports
//   from beside it (`../../containers/server/machines.ts`), which are folders of the same repo, come as `siblings/<name>.zip`.
// - `build` builds the app unpacked from `source.zip` (and its siblings) as a server does, into `build.zip`: `build.json`,
//   its server code under `server/` and its page under `client/`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { unzipSync, zipSync } from "fflate";
import { Refusal, unpack } from "./unpack.ts";

const TOOLS = join(import.meta.dir, "..");
/** Git's own, as a deploy reads a repo: a file is its committed bytes whatever machine reads it. */
const BYTES = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
/** How git is run for an untrusted app: over https alone, signed in as nobody. */
const UNTRUSTED = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "credential.helper="];

type Run = { code: number; out: Buffer; err: string };
function run(command: string, args: string[], options: { cwd?: string; env?: Record<string, string> } = {}): Run {
  const done = spawnSync(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, maxBuffer: 1 << 30 });
  return { code: done.status ?? -1, out: done.stdout, err: (done.stderr ?? "").toString().trim() };
}

/** What `command` printed, or why it failed, as a server says it: the program, then its stderr and its stdout. */
function must(what: string, command: string, args: string[], options: { cwd?: string } = {}): Buffer {
  const done = run(command, args, options);
  if (done.code !== 0) throw new Error(`${what}: ${done.err}${done.out.toString()}`);
  return done.out;
}

const git = (folder: string, extra: string[], args: string[]) => run("git", ["-C", folder, ...BYTES, ...extra, ...args]);
const out = (done: Run) => done.out.toString().trim();
/** An object's name, or nothing where git has none. */
const rev = (folder: string, name: string) => {
  const done = git(folder, [], ["rev-parse", "--verify", "--quiet", "--end-of-options", name]);
  return done.code === 0 ? out(done) : null;
};

/** The git repo a deploy's `from` names, written one way however it was given: `owner/repo` for GitHub's, as `one deploy` takes it. */
function repoOf(from: { source?: string } | null): string | null {
  const source = from?.source?.toLowerCase().replace(/\/+$/, "").replace(/\.git$/, "");
  return source === undefined ? null : source.replace(/^(https?:\/\/|ssh:\/\/git@|git@)github\.com[/:]/, "");
}

/** An app's folder in a repo at `commit`: the repo itself where it has a `SKILL.md`, `apps/<name>` otherwise. */
const folderOf = (copy: string, commit: string, name: string) => (rev(copy, `${commit}:SKILL.md`) ? "" : `apps/${name}`);

type From = { source?: string; ref?: string | null; commit?: string | null; path?: string | null; root?: string | null; fork?: string; dirty?: boolean; tree?: string | null; at?: number };

/**
 * The app that the app deployed from `from` at `path` is a fork of, as GitHub has a fork: an app of another repo, itself
 * no fork, at the same folder of a repo whose history this one's shares, by their first commit, or for one deployed before
 * that was kept, by its commit being in this one's history, which git is asked of all at once. Its artifact, or none.
 */
function fork(copy: string, roots: string[], from: From, path: string, others: { artifact: string; from: From }[]): string | null {
  const repo = repoOf(from);
  const apps = others.filter(({ from: theirs }) => {
    const shared = theirs.path == null || theirs.path === path;
    return typeof theirs.commit === "string" && theirs.fork == null && repoOf(theirs) !== null && repoOf(theirs) !== repo && shared;
  });
  const commits = apps.filter(({ from: f }) => f.root == null).map(({ from: f }) => f.commit as string);
  // Which of `commits` the copy has in its history, in one run of git: a run for each takes 0.3 s where it hasn't the
  // commit, and one a blob-less clone hasn't it fetches from the remote first, which has none of it either.
  const present = new Set<string>();
  if (commits.length) {
    const checked = spawnSync("git", ["-C", copy, ...BYTES, "cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      input: commits.map((c) => `${c}\n`).join(""),
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    });
    for (const line of checked.stdout.toString().split("\n")) if (line.endsWith(" commit")) present.add(line.slice(0, -" commit".length));
  }
  for (const { artifact, from: theirs } of apps) {
    const shares = theirs.root != null ? roots.includes(theirs.root) : present.has(theirs.commit as string);
    const name = artifact.split("/").pop()!;
    const folder = theirs.path != null ? theirs.path : folderOf(copy, theirs.commit as string, name);
    if (shares && folder === path) return artifact;
  }
  return null;
}

type FetchJob = { name: string; from: From; trusted: boolean; remote?: string | null; token?: string | null; local?: string | null; others: { artifact: string; from: From }[] };

/** The files of `path` in the repo `repo` as they are on disk, as a zip: what git tracks and what it doesn't ignore. */
function worktree(repo: string, path: string): Uint8Array | null {
  const listed = git(repo, [], ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", path === "" ? "." : path]);
  if (listed.code !== 0) return null;
  const prefix = path === "" ? "" : `${path}/`;
  const zip: Record<string, Uint8Array> = {};
  for (const file of listed.out.toString().split("\0")) {
    if (file !== "" && existsSync(join(repo, file))) zip[file.slice(prefix.length)] = readFileSync(join(repo, file));
  }
  return Object.keys(zip).length ? zipSync(zip) : null;
}

/** The folder `path` of the repo `copy` at `commit` as a zip: as committed, or with `dirty`, as it is on disk. `null` where there's none. */
function read(copy: string, commit: string, path: string, dirty: boolean): Uint8Array | null {
  if (dirty) return worktree(copy, path);
  const archived = git(copy, [], ["archive", "--format=zip", "--end-of-options", path === "" ? commit : `${commit}:${path}`]);
  return archived.code === 0 ? archived.out : null;
}

/** Reads the commit and the app's folder at it as a zip, from the repo on this machine or a clone. */
function fetch(folder: string) {
  const job: FetchJob = JSON.parse(readFileSync(join(folder, "job.json"), "utf8"));
  const { name, from, trusted } = job;
  const source = from.source ?? "";
  const copy = job.local ?? join(folder, "clone");
  if (!job.local) {
    const url = job.remote ?? (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source) ? `https://github.com/${source}.git` : source);
    const limit = trusted || job.remote ? [] : UNTRUSTED;
    const auth = job.token ? ["-c", `http.extraHeader=Authorization: Bearer ${job.token}`] : [];
    // Git 2.43 ignores `--filter` on local clones (`uploadpack.allowFilter` is off by default), yet still marks origin as a
    // promisor remote; cloning a local shallow repo then loops spawning `promisor-remote` fetches until the machine runs out of
    // memory or tasks.
    const local = url.startsWith("file://") || existsSync(url);
    const cloned = git(folder, [...limit, ...auth], ["clone", "--quiet", "--bare", ...(local || job.remote ? [] : ["--filter=blob:none"]), "--", url, copy]);
    if (cloned.code !== 0) throw new Refusal(`git clone said: ${cloned.err}`);
  }
  const wanted = from.commit ?? from.ref ?? "HEAD";
  const commit = rev(copy, `${wanted}^{commit}`);
  if (!commit) throw new Refusal(`git rev-parse said: ${git(copy, [], ["rev-parse", "--verify", "--quiet", "--end-of-options", `${wanted}^{commit}`]).err}`);
  const path = from.path ?? (rev(copy, `${commit}:SKILL.md`) ? "" : `apps/${name}`);
  const zip = read(copy, commit, path, from.dirty === true && job.local != null);
  if (!zip) throw new Refusal(`${source} has no app at ${path === "" ? "its root" : path} in ${wanted}`);
  const roots = out(git(copy, [], ["rev-list", "--max-parents=0", "--reverse", "--end-of-options", commit]));
  // A ref that's the commit itself, as a deploy that goes back to one names it, is no branch to update along.
  const kept: From = { ...from };
  if (kept.ref === commit) delete kept.ref;
  // `tree` and `at` tell an edge release whether the commit's app is the one already listed, or older than it.
  Object.assign(kept, {
    commit,
    path,
    root: roots.split("\n")[0] || null,
    tree: rev(copy, `${commit}:${path}`),
    at: Number(out(git(copy, [], ["show", "-s", "--format=%ct", "--end-of-options", commit]))),
  });
  const forked = fork(copy, roots.split("\n"), kept, path, job.others);
  if (forked) kept.fork = forked;
  writeFileSync(join(folder, "source.zip"), zip);
  // Each app it imports from beside it, found in each file of it and of those, as the folders of the repo beside its own.
  if (path !== "") {
    const beside = dirname(path);
    const found = new Set<string>([basename(path)]);
    const todo = [zip];
    while (todo.length) {
      const files = unzipSync(todo.pop()!, { filter: (f) => /\.(ts|tsx|js|jsx|mjs)$/.test(f.name) });
      for (const bytes of Object.values(files)) {
        for (const [, other] of new TextDecoder().decode(bytes).matchAll(/\.\.\/\.\.\/([a-z][a-z0-9-]*)\//g)) {
          if (found.has(other!)) continue;
          found.add(other!);
          const sibling = read(copy, commit, join(beside, other!), from.dirty === true && job.local != null);
          if (!sibling) continue;
          mkdirSync(join(folder, "siblings"), { recursive: true });
          writeFileSync(join(folder, "siblings", `${other}.zip`), sibling);
          todo.push(sibling);
        }
      }
    }
  }
  writeFileSync(join(folder, "from.json"), JSON.stringify({ from: kept, commit }));
}

/** Every file under `folder`, by its path from it. */
function files(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1))
    .sort();
}

const bun = process.execPath;

type BuildJob = { name: string; code: string; trusted?: boolean };

/** Builds the app as a server does: its packages installed, its server bundled, its screens listed and their page built. */
function build(folder: string) {
  const { name, code, trusted }: BuildJob = JSON.parse(readFileSync(join(folder, "job.json"), "utf8"));
  const apps = join(folder, "apps");
  const root = join(apps, name);
  unpack(readFileSync(join(folder, "source.zip")), root);
  // Every app it imports from is one folder of the same `apps/` (`../../containers/server/machines.ts`).
  const siblings = join(folder, "siblings");
  if (existsSync(siblings)) for (const file of readdirSync(siblings)) unpack(readFileSync(join(siblings, file)), join(apps, file.replace(/\.zip$/, "")));
  const server = join(root, "server");
  if (!existsSync(join(server, "index.ts"))) throw new Refusal("it has no server/index.ts, which is what this server runs.");
  const manifest = existsSync(join(root, "package.json")) ? JSON.parse(readFileSync(join(root, "package.json"), "utf8")) : {};
  if (Object.keys(manifest.dependencies ?? {}).length && !existsSync(join(root, "node_modules")))
    must(`${name}'s packages`, bun, ["install", "--production", "--ignore-scripts"], { cwd: root });
  // An app that doesn't pass the deploy check isn't built: it says what's wrong with it, as `check.ts` does. An untrusted
  // app is also held to what its `permissions` declare. A job that doesn't say is from a CLI built before it did, which
  // fetched with the same guess of trust it builds with.
  const checked = run(bun, [join(TOOLS, "v8/check/check.ts"), root, ...(trusted === false ? ["--untrusted"] : [])]);
  if (checked.code !== 0) throw new Refusal(`${name} didn't pass its deploy check:\n${checked.err}`);
  const work = join(folder, "work");
  const bundled = join(work, `${code}-${name}`);
  const entries = ["index.ts"];
  const wasm: string[] = [];
  for (const file of readdirSync(server)) {
    if (file.endsWith(".worker.ts")) entries.push(file);
    else if (file.endsWith(".wasm")) wasm.push(file);
  }
  must(`bundling ${name}`, join(TOOLS, "v8/bundle/node_modules/.bin/esbuild"), [
    ...entries.map((entry) => join(server, entry)),
    "--bundle",
    "--format=esm",
    "--platform=neutral",
    "--main-fields=module,main",
    "--external:one",
    "--external:*.wasm",
    "--log-level=warning",
    "--legal-comments=none",
    `--outdir=${bundled}`,
  ]);
  const routes = JSON.parse(must(`${name}'s screens`, bun, [join(TOOLS, "v8/check/routes.ts"), root]).toString());
  const bindings = JSON.parse(must(`${name}'s bindings`, bun, [join(TOOLS, "v8/check/bindings.ts"), root]).toString());
  const zip: Record<string, Uint8Array> = { "build.json": new TextEncoder().encode(JSON.stringify({ entry: "server/index.ts", routes, bindings })) };
  for (const entry of entries) zip[`server/${entry}`] = readFileSync(join(bundled, entry.replace(".ts", ".js")));
  for (const file of wasm) zip[`server/${file}`] = readFileSync(join(server, file));
  // Its screens' page: `client/index.html`, made by `check/page.ts` and built by the UI library's builder. An app with no
  // screens still builds the modules its `client/package.json` exports, for another app's page to import.
  const clientManifest = existsSync(join(root, "client/package.json")) ? JSON.parse(readFileSync(join(root, "client/package.json"), "utf8")) : {};
  if (routes.length > 0 || Object.keys(clientManifest.exports ?? {}).length > 0) {
    const page = join(work, `${code}-${name}-page`);
    const client = join(work, `${code}-${name}-client`);
    must("making the screens' page", bun, [join(TOOLS, "v8/check/page.ts"), root, page, name]);
    must(`building ${name}'s screens`, bun, [join(TOOLS, "ui/build/app.js"), join(page, "client"), client, `apps/${name}/client`]);
    for (const path of files(client)) zip[`client/${path}`] = readFileSync(join(client, path));
  }
  writeFileSync(join(folder, "build.zip"), zipSync(zip));
}

const [what, folder] = process.argv.slice(2);
try {
  ({ fetch, build })[what as "fetch" | "build"]!(folder!);
  writeFileSync(join(folder!, "done.json"), JSON.stringify({}));
} catch (error) {
  writeFileSync(join(folder!, "done.json"), JSON.stringify({ error: (error as Error).message, refused: error instanceof Refusal }));
}
