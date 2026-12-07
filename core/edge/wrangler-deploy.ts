// Deploys a built edge (`bun edge.js build <folder>`) to a network at `https://<host>` using `wrangler deploy`.
//
//     bun wrangler-deploy.ts https://<host> <built-folder> [--force] [--allow-downgrade] [--dry-run] [--edge-inputs <sha>]
//
// Requires CLOUDFLARE_API_TOKEN in the environment with access to the network's zone/account.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const here = import.meta.dir;
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const flagValue = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith("--") && (i === 0 || args[i - 1] !== "--edge-inputs"));
const [address, builtArg] = positional;
if (!address || !builtArg) {
  throw new Error("Usage: bun wrangler-deploy.ts https://<host> <built-folder> [--force] [--allow-downgrade] [--dry-run] [--edge-inputs <sha>]");
}

const at = new URL(address);
if (at.protocol !== "https:" || at.pathname !== "/") {
  throw new Error(`Network address must be https://<host> with no path, got ${address}`);
}
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");

const force = flags.has("--force");
const allowDowngrade = flags.has("--allow-downgrade");
const dryRun = flags.has("--dry-run");
const edgeInputs = flagValue("--edge-inputs");
const builtDir = resolve(builtArg);

interface BuiltWorker {
  name: string;
  kind: "logpush" | "part" | "edge" | "deployer";
  tag: string;
  d1: string[];
  containers: boolean;
}

interface LiveWorker {
  version: string;
  percentage: number;
  tag?: string;
  build?: string;
  bindings?: Array<{ name: string; type: string; bucket_name?: string; text?: string; json?: Record<string, unknown>; stream?: string; pipeline?: string }>;
  containers?: Array<{ name: string; class_name: string; images?: Record<string, string> }>;
}

const count = (build: string | undefined) => Number(/\+(\d+)/.exec(build ?? "")?.[1] ?? 0);

async function cf<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  if (typeof init.body === "string") headers.set("content-type", "application/json");
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers });
  const body = (await res.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: unknown };
  if (!res.ok || !body.success) {
    throw new Error(`Cloudflare API ${init.method ?? "GET"} ${path.split("?")[0]} failed (${res.status}): ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.result as T;
}

async function resolveZone(url: URL): Promise<{ id: string; name: string; account: { id: string; name: string } }> {
  const labels = url.hostname.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const zones = await cf<Array<{ id: string; name: string; account: { id: string; name: string } }>>(`/zones?name=${labels.slice(i).join(".")}`).catch(() => []);
    if (zones[0]) return zones[0];
  }
  throw new Error(`CLOUDFLARE_API_TOKEN cannot see a zone for ${url.hostname}`);
}

async function liveWorker(account: string, name: string): Promise<LiveWorker | null> {
  try {
    const deps = await cf<{ deployments?: Array<{ versions?: Array<{ version_id: string; percentage: number }> }> }>(`/accounts/${account}/workers/scripts/${name}/deployments`);
    const active = deps.deployments?.[0]?.versions?.[0];
    if (!active) return null;
    const ver = await cf<{
      annotations?: Record<string, string>;
      resources?: {
        bindings?: LiveWorker["bindings"];
        script_runtime?: { containers?: LiveWorker["containers"] };
      };
    }>(`/accounts/${account}/workers/scripts/${name}/versions/${active.version_id}`);
    const build = ver.resources?.bindings?.find((b) => b.name === "VERSION")?.text;
    return {
      version: active.version_id,
      percentage: active.percentage,
      tag: ver.annotations?.["workers/tag"],
      build,
      bindings: ver.resources?.bindings,
      containers: ver.resources?.script_runtime?.containers,
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes('"code":10007')) return null;
    throw error;
  }
}

async function runWrangler(wranglerArgs: string[], accountId: string): Promise<void> {
  const proc = Bun.spawn(["bun", "x", "wrangler", ...wranglerArgs], {
    cwd: here,
    env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId },
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`wrangler ${wranglerArgs.slice(0, 3).join(" ")} exited with code ${code}`);
}

const manifest = JSON.parse(readFileSync(`${builtDir}/workers.json`, "utf8")) as {
  version: string;
  workers: BuiltWorker[];
};
const workers = manifest.workers.filter((w) => w.kind !== "deployer");

const zone = await resolveZone(at);
const account = zone.account.id;
console.log(`Target ${at.origin} (account ${account}, zone ${zone.name}, build ${manifest.version})`);

// Skip if a concurrent release already deployed a newer build (unless explicitly allowing downgrade).
if (!allowDowngrade && !dryRun) {
  const livePage = await fetch(new URL("/page/update.signed.json", at), { cache: "no-store" })
    .then(async (r) => (r.ok ? (JSON.parse(((await r.json()) as { update: string }).update) as { version?: string }) : null))
    .catch(() => null);
  if (livePage?.version && count(livePage.version) > count(manifest.version)) {
    console.log(`Skipping ${at.host}: already on newer build ${livePage.version} (covers ${manifest.version})`);
    process.exit(0);
  }
}

// Refuse deploying network-edge to a domain when it already answers on a different domain.
const edgeWorker = workers.find((w) => w.kind === "edge")!;
const domains = await cf<Array<{ hostname: string }>>(`/accounts/${account}/workers/domains?service=${edgeWorker.name}`);
const elsewhere = domains.map((d) => d.hostname).filter((h) => h !== at.hostname);
if (elsewhere.length) {
  throw new Error(`${edgeWorker.name} already answers at ${elsewhere.join(", ")}, not ${at.hostname}`);
}

const live = Object.fromEntries(await Promise.all(workers.map(async (w) => [w.name, await liveWorker(account, w.name)] as const)));

// Discover the network's R2 bucket name from the live edge's R2 binding or env override.
const bucket =
  live[edgeWorker.name]?.bindings?.find((b) => b.type === "r2_bucket" && b.name === "R2")?.bucket_name ??
  process.env.CLOUDFLARE_R2_BUCKET;
if (!bucket) {
  throw new Error(`Could not determine R2 bucket for ${at.host}; set CLOUDFLARE_R2_BUCKET for initial bootstrap`);
}

// Discover D1 databases and telemetry pipeline streams on this account once.
const d1List = await cf<Array<{ name: string; uuid: string }>>(`/accounts/${account}/d1/database`);
const streams = await cf<Array<{ name: string; id: string }>>(`/accounts/${account}/pipelines/v1/streams`).catch(() => []);

let deployedCount = 0;

for (const worker of workers) {
  const dir = `${builtDir}/workers/${worker.name}`;
  const configPath = `${dir}/wrangler.jsonc`;
  const config = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
  const existing = live[worker.name];

  config.account_id = account;

  if (Array.isArray(config.r2_buckets)) {
    config.r2_buckets = config.r2_buckets.map((b: Record<string, unknown>) => ({ ...b, bucket_name: bucket }));
  }

  if (worker.kind === "edge") {
    config.vars = { ...config.vars, ADDRESS: at.origin, ...(edgeInputs ? { INPUTS: edgeInputs } : {}) };
    config.routes = [{ pattern: at.hostname, custom_domain: true }];
  }

  if (Array.isArray(config.d1_databases)) {
    config.d1_databases = await Promise.all(
      config.d1_databases.map(async (db: { binding: string; database_name: string; database_id?: string; migrations_dir?: string }) => {
        const found = db.database_id ?? d1List.find((d) => d.name === db.database_name)?.uuid;
        if (found) return { ...db, database_id: found };
        const created = await cf<{ uuid: string }>(`/accounts/${account}/d1/database`, {
          method: "POST",
          body: JSON.stringify({ name: db.database_name }),
        });
        return { ...db, database_id: created.uuid };
      }),
    );
  }

  if (worker.kind === "logpush") {
    const wantedStreams = [
      { binding: "ONE_TRACES", name: "one_traces" },
      { binding: "ONE_LOGS", name: "one_logs" },
      { binding: "ONE_METRICS", name: "one_metrics" },
    ];
    const pipelines = wantedStreams
      .map(({ binding, name }) => {
        const s = streams.find((x) => x.name === name);
        return s ? { binding, stream: s.id } : null;
      })
      .filter((x): x is { binding: string; stream: string } => x !== null);
    if (pipelines.length) config.pipelines = pipelines;
    config.vars = { ...config.vars, ACCOUNT_ID: account, TELEMETRY_BUCKET: bucket };
  }

  if (worker.containers && Array.isArray(config.containers)) {
    const liveContainers = existing?.containers ?? [];
    const exportsMap: Record<string, Record<string, unknown>> = { ...(config.exports ?? {}) };
    config.containers = config.containers.map((c: { name: string; class_name: string; image: { hash: string } }) => {
      const liveMatch = liveContainers.find((lc) => lc.class_name === c.class_name)?.images?.[c.name];
      const liveImages = existing?.bindings?.find((b) => b.name === "IMAGES")?.json;
      const expectedTag = c.image.hash.slice(0, 16);
      const dockerfile = resolve(here, `../../apps/containers/edge/${c.name}/Dockerfile`);
      const sameImage = liveMatch && liveImages?.[c.class_name] === expectedTag;
      exportsMap[c.class_name] = { ...(exportsMap[c.class_name] ?? {}), container: c.name };
      return {
        name: c.name,
        class_name: c.class_name,
        scheduling_policy: "durable_object",
        images: {
          [c.name]: sameImage ? { image: liveMatch } : { dockerfile },
        },
      };
    });
    config.exports = exportsMap;
  }

  // Compute deterministic tag combining the bundled code hash and concrete network config.
  const tag = new Bun.CryptoHasher("sha256")
    .update(worker.tag)
    .update(JSON.stringify(config))
    .digest("hex")
    .slice(0, 24);

  const deployConfigPath = `${dir}/wrangler.deploy.json`;
  writeFileSync(deployConfigPath, JSON.stringify(config, null, 2));

  const unchanged =
    !force &&
    !dryRun &&
    existing?.tag === tag &&
    existing.percentage === 100 &&
    (worker.kind !== "edge" || existing.build === manifest.version);

  if (unchanged) {
    console.log(`Skipping ${worker.name} (unchanged, tag ${tag})`);
    continue;
  }

  console.log(`${dryRun ? "Dry-run" : "Deploying"} ${worker.name} (tag ${tag})`);
  const deployArgs = ["deploy", "-c", deployConfigPath];
  if (dryRun) {
    deployArgs.push("--dry-run");
  } else {
    deployArgs.push("--tag", tag, "--message", manifest.version);
    if (worker.containers) deployArgs.push("--containers-rollout", "immediate");
  }
  await runWrangler(deployArgs, account);
  deployedCount++;

  if (!dryRun && Array.isArray(config.d1_databases)) {
    for (const db of config.d1_databases) {
      if (!db.migrations_dir) continue;
      const migPath = resolve(dir, db.migrations_dir);
      if (!existsSync(migPath)) continue;
      console.log(`Applying D1 migrations for ${worker.name} (${db.binding})`);
      await runWrangler(["d1", "migrations", "apply", db.binding, "--remote", "-c", deployConfigPath], account);
    }
  }
}

if (dryRun) {
  console.log(`Dry-run succeeded for all ${workers.length} Workers on ${at.host}`);
  process.exit(0);
}

// Verify the edge serves the deployed build.
const deadline = Date.now() + 60_000;
let liveVersion: string | undefined;
while (Date.now() < deadline) {
  const res = await fetch(new URL(`/page/update.signed.json?${Date.now()}`, at), { cache: "no-store" }).catch(() => null);
  if (res?.ok) {
    const parsed = (await res.json()) as { update: string };
    liveVersion = (JSON.parse(parsed.update) as { version?: string }).version;
    if (liveVersion === manifest.version) break;
  }
  await Bun.sleep(2000);
}
if (liveVersion !== manifest.version) {
  throw new Error(`${at.host} reports ${liveVersion ?? "nothing"}, expected ${manifest.version}`);
}
console.log(`Live on ${at.host}: ${liveVersion} (${deployedCount} Worker(s) deployed)`);
