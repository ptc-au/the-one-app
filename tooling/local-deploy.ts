// Builds apps from a checkout on the host (no Cloudflare build sandbox) and uploads source.zip, build.zip, and
// network/deployed/network/<name> directly to a local network's S3 bucket so Deploy DO indexes them immediately.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AwsClient } from "../core/edge/node_modules/aws4fetch";
import { zipSync } from "../core/edge/node_modules/fflate";

const root = resolve(process.argv[2] ?? join(import.meta.dir, ".."));
const only = process.argv.slice(3);
const bucket = process.env.BUCKET!;
const aws = new AwsClient({
  accessKeyId: process.env.ACCESS_KEY_ID!,
  secretAccessKey: process.env.SECRET_ACCESS_KEY!,
  service: "s3",
  region: "auto",
});

const bun = process.execPath;
const esbuild = join(root, "core/runtime/bundle/node_modules/.bin/esbuild");
const checkDir = join(root, "core/runtime/check");
const uiBuilder = join(root, "core/ui/dist/build/app.js");

function run(cmd: string, args: string[], cwd?: string) {
  const res = spawnSync(cmd, args, { cwd, maxBuffer: 1 << 28 });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed: ${res.stderr?.toString().trim()} ${res.stdout?.toString().trim()}`);
  }
  return res.stdout;
}

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "target" || entry.name === "native") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(full.slice(base.length + 1));
  }
  return out.sort();
}

async function put(key: string, body: Uint8Array | string) {
  const res = await aws.fetch(`${bucket.replace(/\/$/, "")}/${key}`, { method: "PUT", body });
  if (!res.ok) throw new Error(`PUT ${key} failed (${res.status}): ${await res.text()}`);
}

async function getJson(key: string): Promise<any | null> {
  const res = await aws.fetch(`${bucket.replace(/\/$/, "")}/${key}`);
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

const commit = run("git", ["-C", root, "rev-parse", "HEAD"]).toString().trim();
const appsDir = join(root, "apps");
const allApps = (only.length ? only : readdirSync(appsDir)).filter((name) => existsSync(join(appsDir, name, "server/index.ts"))).sort();
const work = mkdtempSync(join(tmpdir(), "one-local-deploy-"));

async function deployApp(name: string) {
  const appDir = join(appsDir, name);
  const code = `${commit}.1`;
  const listingKey = `network/deployed/network/${name}`;
  const existing = await getJson(listingKey);
  if (existing?.code === code) return { name, skipped: true };

  const serverDir = join(appDir, "server");
  const manifest = existsSync(join(appDir, "package.json")) ? JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")) : {};
  if (Object.keys(manifest.dependencies ?? {}).length && !existsSync(join(appDir, "node_modules"))) {
    run(bun, ["install", "--production", "--ignore-scripts"], appDir);
  }

  const entries = ["index.ts"];
  const wasm: string[] = [];
  for (const file of readdirSync(serverDir)) {
    if (file.endsWith(".worker.ts")) entries.push(file);
    else if (file.endsWith(".wasm")) wasm.push(file);
  }

  const bundled = join(work, `${name}-server`);
  run(esbuild, [
    ...entries.map((e) => join(serverDir, e)),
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

  const routes = JSON.parse(run(bun, [join(checkDir, "routes.ts"), appDir]).toString());
  const bindings = JSON.parse(run(bun, [join(checkDir, "bindings.ts"), appDir]).toString());
  const buildFiles: Record<string, Uint8Array> = {
    "build.json": new TextEncoder().encode(JSON.stringify({ entry: "server/index.ts", routes, bindings })),
  };
  for (const entry of entries) buildFiles[`server/${entry}`] = readFileSync(join(bundled, entry.replace(".ts", ".js")));
  for (const file of wasm) buildFiles[`server/${file}`] = readFileSync(join(serverDir, file));

  const clientManifest = existsSync(join(appDir, "client/package.json")) ? JSON.parse(readFileSync(join(appDir, "client/package.json"), "utf8")) : {};
  if (routes.length > 0 || Object.keys(clientManifest.exports ?? {}).length > 0) {
    const pageDir = join(work, `${name}-page`);
    const clientDir = join(work, `${name}-client`);
    run(bun, [join(checkDir, "page.ts"), appDir, pageDir, name]);
    run(bun, [uiBuilder, join(pageDir, "client"), clientDir, `apps/${name}/client`]);
    for (const rel of listFiles(clientDir)) buildFiles[`client/${rel}`] = readFileSync(join(clientDir, rel));
  }

  const sourceFiles: Record<string, Uint8Array> = {};
  for (const rel of listFiles(appDir)) {
    if (rel.startsWith("edge/")) continue;
    sourceFiles[rel] = readFileSync(join(appDir, rel));
  }

  const prefix = `network/apps/${name}/commits/${commit}/1/`;
  await Promise.all([
    put(`${prefix}source.zip`, zipSync(sourceFiles)),
    put(`${prefix}build.zip`, zipSync(buildFiles)),
  ]);
  await put(
    listingKey,
    JSON.stringify({
      generation: 1,
      code,
      trusted: true,
      from: { source: "https://github.com/ptc-au/the-one-app", commit, path: `apps/${name}` },
    }),
  );
  return { name, skipped: false };
}

try {
  const queue = [...allApps];
  const failed: string[] = [];
  let built = 0;
  let skipped = 0;
  const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
    while (queue.length) {
      const name = queue.shift()!;
      try {
        const res = await deployApp(name);
        if (res.skipped) skipped++;
        else built++;
      } catch (err) {
        failed.push(`${name}: ${(err as Error).message}`);
      }
    }
  });
  await Promise.all(workers);
  console.log(`local-deploy: ${built} built, ${skipped} up to date, ${failed.length} failed`);
  for (const line of failed) console.error(`FAILED ${line}`);
  if (failed.length) process.exit(1);
} finally {
  rmSync(work, { recursive: true, force: true });
}
