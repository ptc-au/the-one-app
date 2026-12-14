// Builds apps from a checkout on the host (no Cloudflare build sandbox) with the deploy's own job (`core/edge/deploy/job/job.ts`),
// and writes source.zip, build.zip, and network/deployed/network/<name> into the local R2 bucket a network's edge runs on
// (`PERSIST` is its `--persist-to` folder), so Deploy DO indexes them immediately. Run it before the edge starts.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
const only = process.argv.slice(3);
const persist = process.env.PERSIST!;

function run(cmd: string, args: string[], cwd?: string) {
  const res = spawnSync(cmd, args, { cwd, maxBuffer: 1 << 28 });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${res.stderr?.toString().trim()} ${res.stdout?.toString().trim()}`);
  }
  return res.stdout;
}

const appsDir = join(root, "apps");
const names = (only.length ? only : readdirSync(appsDir)).filter((name) => existsSync(join(appsDir, name, "server/index.ts"))).sort();
const work = mkdtempSync(join(tmpdir(), "one-local-deploy-"));

// The tools the job builds with, laid out as a deploy's are (`core/edge/edge.js`), linked to this checkout's folders, whose packages
// are installed. The job is copied, since it finds the tools beside itself.
const tools = join(work, "tools");
for (const [from, to] of [
  ["core/runtime/bundle", "v8/bundle"],
  ["core/runtime/check", "v8/check"],
  ["core/runtime/types", "v8/types"],
  ["core/ui/src", "ui/src"],
  ["core/ui/dist/build", "ui/build"],
]) {
  mkdirSync(dirname(join(tools, to)), { recursive: true });
  symlinkSync(join(root, from), join(tools, to));
}
cpSync(join(root, "core/edge/deploy/job"), join(tools, "job"), { recursive: true, filter: (file) => basename(file) !== "node_modules" });
symlinkSync(join(root, "core/edge/node_modules"), join(tools, "job/node_modules"));

const staged: { key: string; file: string }[] = [];
function put(key: string, body: Uint8Array | string) {
  const file = join(work, `staged-${staged.length}`);
  writeFileSync(file, body);
  staged.push({ key, file });
}

const commit = run("git", ["-C", root, "rev-parse", "HEAD"]).toString().trim();

/** Runs a step of the job on the app's folder, and throws what the job says was wrong with the app. */
function step(folder: string, what: "fetch" | "build", job: object) {
  writeFileSync(join(folder, "job.json"), JSON.stringify(job));
  run(process.execPath, [join(tools, "job/job.ts"), what, folder]);
  const done = JSON.parse(readFileSync(join(folder, "done.json"), "utf8"));
  if (done.error !== undefined) throw new Error(done.error);
}

function deploy(name: string) {
  const folder = join(work, name);
  mkdirSync(folder);
  // The files as they are on disk, as a developer's local network builds what they're working on.
  step(folder, "fetch", { name, from: { source: "https://github.com/ptc-au/the-one-app", commit, dirty: true }, trusted: true, local: root, others: [] });
  const { from } = JSON.parse(readFileSync(join(folder, "from.json"), "utf8"));
  step(folder, "build", { name, code: commit, trusted: true });
  const prefix = `network/apps/${name}/commits/${commit}/1/`;
  put(`${prefix}source.zip`, readFileSync(join(folder, "source.zip")));
  put(`${prefix}build.zip`, readFileSync(join(folder, "build.zip")));
  put(`network/deployed/network/${name}`, JSON.stringify({ generation: 1, code: `${commit}.1`, trusted: true, from }));
}

try {
  const failed: string[] = [];
  for (const name of names) {
    try {
      deploy(name);
    } catch (err) {
      failed.push(`${name}: ${(err as Error).message}`);
    }
  }
  for (const line of failed) console.error(`FAILED ${line}`);
  if (failed.length) process.exit(1);
  const list = join(work, "staged.json");
  writeFileSync(list, JSON.stringify(staged));
  run(join(root, "core/edge/node_modules/.bin/wrangler"), ["r2", "bulk", "put", "network", "--filename", list, "--local", "--persist-to", persist, "--force"], join(root, "core/edge"));
  console.log(`local-deploy: ${names.length} built, ${failed.length} failed`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
