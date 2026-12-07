// What a deploy runs in a sandbox, with Bun (`bun job.ts <fetch|core|build> <folder>`), as the edge's `Deploy` asks
// (`../deploy.ts`): it reads and writes the files of `<folder>`, whose `job.json` says what to do, and ends with a
// `done.json`: `{ error }` for something wrong with the app, or what it made. The tools it builds with are beside it
// (`/workspace/tools`, assembled by `edge.js`: this file is `job/job.ts` in it): the bundler (`v8/bundle`), the route lister (`v8/check`) and the UI
// library's builder (`ui/build`), as a server build ships them.
//
// - `fetch` clones the repo `job.from.source` names (an Artifacts `remote` + `token` for a repo of the network's Git Repos),
//   reads the commit and the app's folder at it as `source.zip`, and says what it's from (`from.json`).
// - `core` clones the core's repo and reads each app of it at `job.short` that's behind it, as `apps/<name>.zip`.
// - `build` builds the app unpacked from `source.zip` (and the apps it imports from beside it, `siblings/<name>.zip`)
//   as a server does, into `build.zip`: `build.json`, its server code under `server/` and its page under `client/`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { unzipSync, zipSync } from "fflate";

const TOOLS = join(import.meta.dir, "..");
/** The repo the core's apps are deployed from. */
const CORE = "https://github.com/ptc-au/the-one-app";
/** Git's own, as a deploy reads a repo: a file is its committed bytes whatever machine reads it. */
const BYTES = ["-c", "core.autocrlf=false", "-c", "core.eol=lf"];
/** How git is run for an untrusted app: over https alone, signed in as nobody. */
const UNTRUSTED = ["-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "credential.helper="];

/** Something wrong with the app or the repo, which the person is told. */
class Refusal extends Error {}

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

type From = { source?: string; ref?: string | null; commit?: string | null; path?: string | null; root?: string | null; fork?: string };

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

type FetchJob = { name: string; from: From; trusted: boolean; remote?: string | null; token?: string | null; others: { artifact: string; from: From }[] };

/** Clones the repo, reads the commit and the app's folder at it as a zip. */
function fetch(folder: string) {
  const job: FetchJob = JSON.parse(readFileSync(join(folder, "job.json"), "utf8"));
  const { name, from, trusted } = job;
  const source = from.source ?? "";
  const copy = join(folder, "clone");
  const url = job.remote ?? (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(source) ? `https://github.com/${source}.git` : source);
  const limit = trusted || job.remote ? [] : UNTRUSTED;
  const auth = job.token ? ["-c", `http.extraHeader=Authorization: Bearer ${job.token}`] : [];
  // Git 2.43 ignores `--filter` on local clones (`uploadpack.allowFilter` is off by default), yet still marks origin as a
  // promisor remote; cloning a local shallow repo then loops spawning `promisor-remote` fetches until the machine runs out of
  // memory or tasks.
  const local = url.startsWith("file://") || existsSync(url);
  const cloned = git(folder, [...limit, ...auth], ["clone", "--quiet", "--bare", ...(local || job.remote ? [] : ["--filter=blob:none"]), "--", url, copy]);
  if (cloned.code !== 0) throw new Refusal(`git clone said: ${cloned.err}`);
  const wanted = from.commit ?? from.ref ?? "HEAD";
  const commit = rev(copy, `${wanted}^{commit}`);
  if (!commit) throw new Refusal(`git rev-parse said: ${git(copy, [], ["rev-parse", "--verify", "--quiet", "--end-of-options", `${wanted}^{commit}`]).err}`);
  const path = from.path ?? (rev(copy, `${commit}:SKILL.md`) ? "" : `apps/${name}`);
  const tree = path === "" ? commit : `${commit}:${path}`;
  const zip = git(copy, [], ["archive", "--format=zip", "--end-of-options", tree]);
  if (zip.code !== 0) throw new Refusal(`${source} has no app at ${path === "" ? "its root" : path} in ${wanted}`);
  const roots = out(git(copy, [], ["rev-list", "--max-parents=0", "--reverse", "--end-of-options", commit]));
  // A ref that's the commit itself, as a deploy that goes back to one names it, is no branch to update along.
  const kept: From = { ...from };
  if (kept.ref === commit) delete kept.ref;
  Object.assign(kept, { commit, path, root: roots.split("\n")[0] || null });
  const forked = fork(copy, roots.split("\n"), kept, path, job.others);
  if (forked) kept.fork = forked;
  writeFileSync(join(folder, "source.zip"), zip.out);
  writeFileSync(join(folder, "from.json"), JSON.stringify({ from: kept, commit }));
}

type Listed = { kind: "absent" | "nocommit" | "other" } | { kind: "core"; commit: string };
type CoreJob = { short: string; listed: Record<string, Listed> };

/** The core's apps at `job.short` that are behind it, each as `apps/<name>.zip` and what it's from. */
function core(folder: string) {
  const job: CoreJob = JSON.parse(readFileSync(join(folder, "job.json"), "utf8"));
  const copy = join(folder, "clone");
  const cloned = git(folder, [], ["clone", "--quiet", "--bare", "--filter=blob:none", "--", CORE, copy]);
  if (cloned.code !== 0) throw new Refusal(`The core's apps weren't taken to ${job.short}: ${cloned.err}`);
  const commit = rev(copy, `${job.short}^{commit}`);
  if (!commit) throw new Refusal(`The core's apps weren't taken to ${job.short}: ${CORE} has no such commit`);
  const names = out(git(copy, [], ["ls-tree", "-d", "--name-only", "--end-of-options", commit, "apps/"]))
    .split("\n")
    .flatMap((line) => (line.startsWith("apps/") ? [line.slice("apps/".length)] : []));
  mkdirSync(join(folder, "apps"), { recursive: true });
  const behind: Record<string, From> = {};
  for (const name of names) {
    const listed = job.listed[name] ?? { kind: "absent" };
    const path = `apps/${name}`;
    // Not behind: the listed one isn't the core's, or it's the commit, or it's from a newer commit, or its folder is the same.
    if (listed.kind === "other") continue;
    if (listed.kind === "core") {
      if (listed.commit === commit) continue;
      const newer = git(copy, [], ["merge-base", "--is-ancestor", commit, listed.commit]).code === 0;
      const tree = (at: string) => rev(copy, `${at}:${path}`);
      if (newer || tree(listed.commit) === tree(commit)) continue;
    }
    const zip = git(copy, [], ["archive", "--format=zip", "--end-of-options", `${commit}:${path}`]);
    if (zip.code !== 0) continue;
    const root = out(git(copy, [], ["rev-list", "--max-parents=0", "--reverse", "--end-of-options", commit])).split("\n")[0] || null;
    writeFileSync(join(folder, "apps", `${name}.zip`), zip.out);
    behind[name] = { source: CORE, ref: null, commit, path, root };
  }
  writeFileSync(join(folder, "behind.json"), JSON.stringify({ commit, behind }));
}

/**
 * Unpacks the zip `bytes` as the folder `into`. An entry that would land outside it (`../x`, an absolute path) refuses the
 * whole zip. A symlink entry is written as a plain file holding its target, since the zip library doesn't make links, so
 * nothing written here can point out of `into`.
 */
function unpack(bytes: Uint8Array, into: string) {
  const root = resolve(into);
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    const target = resolve(root, path);
    const inside = relative(root, target);
    if (isAbsolute(path) || inside === "" || inside.startsWith("..") || isAbsolute(inside)) throw new Refusal(`its zip has "${path}", which is outside the app's folder.`);
    if (path.endsWith("/")) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

/** Every file under `folder`, by its path from it. */
function files(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1))
    .sort();
}

const bun = process.execPath;

type BuildJob = { name: string; code: string; siblings: string[] };

/** Builds the app as a server does: its packages installed, its server bundled, its screens listed and their page built. */
function build(folder: string) {
  const { name, code, siblings }: BuildJob = JSON.parse(readFileSync(join(folder, "job.json"), "utf8"));
  const apps = join(folder, "apps");
  const root = join(apps, name);
  // Every app it imports from is one folder of the same `apps/` (`../../google-account/server/google.ts`).
  unpack(readFileSync(join(folder, "source.zip")), root);
  for (const sibling of siblings) unpack(readFileSync(join(folder, "siblings", `${sibling}.zip`)), join(apps, sibling));
  const server = join(root, "server");
  if (!existsSync(join(server, "index.ts"))) throw new Refusal("it has no server/index.ts, which is what this server runs.");
  const manifest = existsSync(join(root, "package.json")) ? JSON.parse(readFileSync(join(root, "package.json"), "utf8")) : {};
  if (Object.keys(manifest.dependencies ?? {}).length && !existsSync(join(root, "node_modules")))
    must(`${name}'s packages`, bun, ["install", "--production", "--ignore-scripts"], { cwd: root });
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
  ({ fetch, core, build })[what as "fetch" | "core" | "build"]!(folder!);
  writeFileSync(join(folder!, "done.json"), JSON.stringify({}));
} catch (error) {
  writeFileSync(join(folder!, "done.json"), JSON.stringify({ error: (error as Error).message, refused: error instanceof Refusal }));
}
