// Deploys a built edge (`bun edge.js build <folder>`, which copies this in beside it) to a network's address, checks
// Cloudflare says it's live as that build, and rolls each Worker back to the version it ran before if it doesn't:
//
//     bun install --frozen-lockfile && bun deploy.js https://<the network's address> [--allow-downgrade] [--until <ms>]
//
// with the network's Cloudflare token in CLOUDFLARE_API_TOKEN. It needs nothing of the
// repo: each Worker is bundled already (`workers/<name>/`), as Wrangler bundles it, and is deployed as it is, with the
// web client's files (`web/`). The core's release of each build has its edge (`server-code`'s `edge/`), which the
// network's deployer deploys as the network's update asks (`deployer/`, `updater/rules.ts`), no server of the network.
//
// It never replaces a newer build with an older one, as a server refuses to go back: it reads the build the edge says
// it is first, and where that's newer than this build it says both and deploys nothing. `--allow-downgrade` goes back
// on purpose.
//
// A network's edge deploys itself one deploy at a time, as the network's update says, which gives it when it may start
// the next (`--until`, in ms since 1970, `updater/rules.ts`): this stops whatever it's doing a minute before, Wrangler
// and all, rolled back or not, so no two deploys ever run at once, as a rollback to what was live as one began undid
// the other's (3 Dec).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseEnv } from "node:util";
import { $, Glob } from "bun";
import { create, extract } from "tar";
import { Registry } from "./registry.js";

const here = import.meta.dir;
const [address, ...flags] = process.argv.slice(2);
const at = new URL(address ?? "");
const usage = "bun deploy.js https://<address> [--allow-downgrade] [--until <ms since 1970>]";
if (at.protocol !== "https:" || at.pathname !== "/") throw new Error(`${usage}: a network's address, with no path`);
/** What of a release the fallback server's image holds. */
const PUT = ["server-code", "server-runtime", "one-cli"];

const allowDowngrade = flags.includes("--allow-downgrade");
const untilAt = flags.indexOf("--until");
const until = untilAt < 0 ? Infinity : Number(flags[untilAt + 1]);
const unknown = flags.filter((flag, at) => flag !== "--allow-downgrade" && (untilAt < 0 || (at !== untilAt && at !== untilAt + 1)));
if (unknown.length || Number.isNaN(until)) throw new Error(`${usage}: not ${flags.join(" ")}`);
/** How long before `until` it stops, by its own clock: what its stopping takes, which the deployer stops it after anyway (`container-destroyed` in `checks/assumptions.ts`). */
const MARGIN = 60_000;
if (until !== Infinity) {
  const left = until - MARGIN - Date.now();
  if (left <= 0) throw new Error(`No time left to deploy before ${new Date(until).toISOString()}, so nothing was deployed`);
  // Its whole process group, Wrangler's own children too, which a kill of this process alone would leave running.
  setTimeout(() => {
    console.error(`The deploy ran out of time (${new Date(until).toISOString()}), so it stopped where it was, rolled back or not: the next deploy makes the edge whole`);
    process.kill(0, "SIGKILL");
  }, left).unref();
}
if (!process.env.CLOUDFLARE_API_TOKEN) throw new Error("No Cloudflare token: CLOUDFLARE_API_TOKEN isn't set");
// Wrangler deploys to the account of the zone the address is on, as Cloudflare says to the token, and nothing is
// deployed where the token can't see the zone: a token taken for another network's, as Andre's was the only one read,
// once deployed one network's Workers in place of another's (20 Nov).
const labels = at.hostname.split(".");
let zone;
for (let from = 0; !zone && from < labels.length - 1; from++) {
  const asked = await fetch(`https://api.cloudflare.com/client/v4/zones?name=${labels.slice(from).join(".")}`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
  zone = asked.ok ? (await asked.json()).result?.[0] : undefined;
}
if (!zone) throw new Error(`The Cloudflare token for ${at.hostname} reaches no zone it's on, so nothing was deployed: it's another network's token, or it can't read the zone`);
process.env.CLOUDFLARE_ACCOUNT_ID = zone.account.id;
console.log(`Deploying to ${zone.account.name}, the account of ${zone.name}`);

/**
 * The Workers, in the order they're deployed, as `edge.js` built them: a Worker after the ones it's bound to, so the
 * parts, then the edge.
 * `releases` is where the core's release is (`updater/core.ts`), whose latest the fallback server's image holds.
 * @type {{version: string, releases: string, workers: {name: string, kind: "logpush" | "part" | "edge" | "fallback", tag: string, d1: string[], image?: string}[]}}
 */
const built = await Bun.file(`${here}/workers.json`).json();
/** The build the edge says it is, from the window page's update (`update.signed.json`, `edge.js` writes it), or `null` where nothing answers. */
// A network whose edge isn't answering (a first deploy, one that's down) has none yet, which is what a deploy finds out.
const said = () => fetch(new URL("/page/update.signed.json", at), { cache: "no-store" }).then((answer) => (answer.ok ? answer.json().then(({ update }) => JSON.parse(update)) : null), () => null).catch(() => null);
/** Whether `a` is a newer build than `b`: the count of commits in its `+<count>.`, as the network update reads them. */
const newer = (a, b) => Number(/\+(\d+)/.exec(a)?.[1] ?? 0) > Number(/\+(\d+)/.exec(b)?.[1] ?? 0);
// Two deploys at once, from checkouts on builds apart, left a network's web clients on an older renderer: the newer
// build's deploy was replaced a minute later by the older one's (22 Nov). A deploy reads the build the edge says it is
// before it deploys anything, and one older than it deploys nothing.
const liveEdge = await said();
if (!allowDowngrade && liveEdge?.version && newer(liveEdge.version, built.version))
  throw new Error(`The edge at ${at.host} is ${liveEdge.version}, newer than this build, ${built.version}: nothing was deployed. Deploy that or a newer build, or \`--allow-downgrade\` to go back on purpose`);
// Wrangler replaces every Custom Domain of the edge with the one it's deployed to, so a deploy to a network's old
// address takes its name off the edge where it moved (PTC's, from v2.ptcau.app to ptcau.app, 22 Nov): one to an address
// the edge doesn't answer at, where it answers at another, deploys nothing. A network moves by removing its old name
// from the edge first.
const edgeName = built.workers.find(({ kind }) => kind === "edge").name;
const domains = await fetch(`https://api.cloudflare.com/client/v4/accounts/${zone.account.id}/workers/domains?service=${edgeName}`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
if (!domains.ok) throw new Error(`Cloudflare didn't say where the edge answers (${domains.status}), so nothing was deployed`);
const elsewhere = (await domains.json()).result.map((/** @type {{hostname: string}} */ domain) => domain.hostname).filter((hostname) => hostname !== at.hostname);
if (elsewhere.length)
  throw new Error(`The edge answers at ${elsewhere.join(", ")}, not ${at.hostname}: nothing was deployed. Deploy to https://${elsewhere[0]}, or remove that name from the edge first to move the network`);
// Bun is run by its own path, as a server runs this where Bun is installed for it and isn't on its PATH.
const wrangler = (/** @type {string[]} */ ...args) => Bun.spawn([process.execPath, "x", "wrangler", ...args], { cwd: here, env: process.env, stdio: ["inherit", "inherit", "inherit"] }).exited;
const config = (/** @type {string} */ name, file = "wrangler.jsonc") => `workers/${name}/${file}`;

/**
 * What Cloudflare says is live of `name`, its active deployment's version (`percentage`, of the traffic it takes) with
 * the tag and `VERSION` it was deployed with, or `null` where Cloudflare says there's no such Worker (code 10007). A
 * request that failed any other way (a rate limit, a timeout) says nothing of it, so it ends the deploy: taken for "no
 * edge yet" it deployed the edge without its bindings to a live one, and every call that needed the relay threw
 * (PTC, 30 Nov 23:55, ~190 errors). Asked of the API, as Wrangler's `deployments status` and `versions view` are those
 * two calls, each a process that took 1.6 s of the deployer's one CPU (5 Dec: ~50 of them in a deploy).
 */
async function live(/** @type {string} */ name) {
  const scripts = `/accounts/${zone.account.id}/workers/scripts/${name}`;
  try {
    const active = (await cloudflare(`${scripts}/deployments`)).deployments?.[0]?.versions?.[0];
    if (!active) return null;
    const viewed = await cloudflare(`${scripts}/versions/${active.version_id}`);
    const bound = viewed.resources?.bindings?.find((/** @type {{name: string}} */ binding) => binding.name === "VERSION");
    return { version: active.version_id, percentage: active.percentage, tag: viewed.annotations?.["workers/tag"], build: bound?.text };
  } catch (error) {
    if (error.message.includes('"code":10007')) return null;
    throw error;
  }
}

/** Asks Cloudflare's API at `path`, as `init` says, with the network's token, and gives its `result`, or throws why not. */
async function cloudflare(/** @type {string} */ path, /** @type {RequestInit} */ init = {}) {
  // On a connection of its own, as Cloudflare has closed the one Bun kept from before Wrangler's minutes (3 Dec).
  const answer = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, keepalive: false, headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" } });
  const said = await answer.json().catch(() => ({}));
  if (!answer.ok || !said.success) throw new Error(`Cloudflare refused ${init.method ?? "GET"} ${path} (${answer.status}): ${JSON.stringify(said.errors ?? said)}, so nothing was deployed`);
  return said.result;
}

/**
 * One of the network's Cloudflare Tunnels, `kind` (`network`, which every network server runs a replica of, or
 * `relay`, which the one running the network's relay does: `OneCore.Tunnel`), made where there's none, and its
 * hostname, a name of its own beside the address (`<kind>.<zone>` for a network at its zone's apex, else `<its first
 * label>-<kind>.<zone>`), under one label so the zone's certificate covers it. Gives the hostname and the token a
 * connector runs with, which each network server has in its env file.
 */
async function tunnel(/** @type {string} */ kind) {
  const account = `/accounts/${zone.account.id}/cfd_tunnel`;
  const name = `${kind}-${at.hostname}`;
  const secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
  const made = (await cloudflare(`${account}?name=${name}&is_deleted=false`))[0] ?? (await cloudflare(account, { method: "POST", body: JSON.stringify({ name, config_src: "local", tunnel_secret: secret }) }));
  const host = at.hostname === zone.name ? `${kind}.${zone.name}` : `${at.hostname.split(".")[0]}-${kind}.${zone.name}`;
  const record = { type: "CNAME", name: host, content: `${made.id}.cfargotunnel.com`, proxied: true };
  const [kept] = await cloudflare(`/zones/${zone.id}/dns_records?name=${host}`);
  if (!kept) await cloudflare(`/zones/${zone.id}/dns_records`, { method: "POST", body: JSON.stringify(record) });
  else if (kept.content !== record.content || !kept.proxied) await cloudflare(`/zones/${zone.id}/dns_records/${kept.id}`, { method: "PUT", body: JSON.stringify(record) });
  return { host, token: await cloudflare(`${account}/${made.id}/token`) };
}
// A token made before the network's servers ran its tunnels can't make one: what it needs is said, as only its owner
// can give it that (PTC's, 2 Dec).
const [network, relay] = await Promise.all([tunnel("servers"), tunnel("relay")]).catch((/** @type {Error} */ error) => {
  throw new Error(`${error.message}. The network's Cloudflare token needs Account › Cloudflare Tunnel › Edit and Zone › DNS › Edit`);
});
/** What Logpush's job shows to say a request is its own: from the tunnel's token, as the origin secret is (`origin.ts`), which only the edge and the network's servers have. */
const logpush = new Bun.CryptoHasher("sha256").update(`one-logpush\n${network.token}`).digest("hex");

// The edge answers at the network's address, which Cloudflare attaches to it, making its DNS record and certificate,
// and reaches the network's servers at its tunnel's (`origin.ts`).
const edge = built.workers.find(({ kind }) => kind === "edge");
const edgeConfig = await Bun.file(`${here}/${config(edge.name)}`).json();
// And its update reaches the network's deployer (`deployer/`), which it deploys itself from: deployed first where it
// isn't there yet (a deploy by hand), as Cloudflare refuses a binding to it before, and otherwise last (below).
const deployerWorker = built.workers.find(({ kind }) => kind === "deployer");
const deployer = deployerWorker ? [{ name: "DEPLOYER", class_name: "EdgeDeploy", script_name: deployerWorker.name }] : [];
// And tells the network's fallback server's Durable Object when a server comes or goes or a call finds none, so it looks
// then and not every 2 s (`relay/presence.ts`), once its Worker is there, as Cloudflare refuses a binding to one that
// isn't: the edge is deployed again below where this deploy made it.
const fallbackWorker = built.workers.find(({ kind }) => kind === "fallback");
const fallbackBefore = fallbackWorker ? await live(fallbackWorker.name) : null;
const writeEdge = (/** @type {object[]} */ ...bindings) =>
  Bun.write(
    `${here}/${config(edge.name, "deployed.jsonc")}`,
    JSON.stringify(
      {
        ...edgeConfig,
        vars: { ...edgeConfig.vars, ORIGIN: `https://${network.host}`, RELAY_ORIGIN: `https://${relay.host}` },
        routes: [{ pattern: at.hostname, custom_domain: true }],
        durable_objects: { ...edgeConfig.durable_objects, bindings: [...edgeConfig.durable_objects.bindings, ...deployer, ...bindings] },
      },
      null,
      2,
    ),
  );
const fallbackBinding = { name: "FALLBACK", class_name: "Fallback", script_name: fallbackWorker?.name };
await writeEdge(...(fallbackBefore ? [fallbackBinding] : []));

// A browser fetches the large files a tool answers with a link to, and sends one it's given, by R2's presigned links
// from the network's address (`clients/web/host.js`), which R2 allows only where the bucket says so (CORS). A network's
// bucket is made by hand with its secrets, which its first deploy is given (`secrets`), so its first deploy says it.
const secrets = `${here}/workers/${built.workers.find(({ kind }) => kind === "edge").name}/secrets`;
if (existsSync(secrets)) {
  const bucket = new URL(/^BUCKET=(.+)$/m.exec(await Bun.file(secrets).text())?.[1] ?? "").pathname.slice(1);
  const rules = `${here}/cors.json`;
  await Bun.write(rules, JSON.stringify({ rules: [{ allowed: { origins: [at.origin], methods: ["GET", "PUT"], headers: ["*"] }, maxAgeSeconds: 3600 }] }));
  if (await wrangler("r2", "bucket", "cors", "set", bucket, "--file", rules, "--force")) throw new Error(`The bucket ${bucket} didn't take its CORS rules, so nothing was deployed`);
}
const before = Object.fromEntries(await Promise.all(built.workers.map(async ({ name }) => [name, await live(name)])));
/** The Workers deployed here, which are rolled back if the edge doesn't answer as its build. */
const deployed = [];
/**
 * What didn't finish after the edge was live, each as why: the fallback server (the edge's spare), the Logpush job and the
 * deployer. None of them takes the edge back, but the deploy ends failing once they've all been tried, as a deploy that
 * ended well said the edge is whole when it wasn't (5 Dec: the Logpush job, for a token that couldn't make it), so the
 * network's update shows it and tries it again (`updater/rules.ts`).
 */
const unfinished = [];
const unfinishing = (/** @type {string} */ step) => (/** @type {Error} */ error) => void unfinished.push(`${step}: ${error.message}`);
const deploy = async (/** @type {string} */ name, /** @type {string} */ file, /** @type {string[]} */ ...more) => {
  // A Worker's secrets are kept between deploys; a network's first deploy is given them by a file `secrets` beside it,
  // and the edge and the fallback server, which hands them to its container as its environment, are given the
  // tunnels' tokens each time, which are the same until a tunnel's made again. As JSON, which Wrangler reads too, as a
  // value may be more than a line (a service account's key).
  const kept = `${here}/workers/${name}/secrets`;
  const given = `${here}/workers/${name}/deploying.secrets`;
  const { kind } = built.workers.find((worker) => worker.name === name);
  const secrets = {
    ...(existsSync(kept) ? parseEnv(await Bun.file(kept).text()) : {}),
    ...(["edge", "fallback"].includes(kind) ? { TUNNEL_TOKEN: network.token, RELAY_TOKEN: relay.token } : {}),
    // What Logpush's job shows to say a request is its own, which only the network's tunnel's token makes (below).
    ...(kind === "logpush" ? { LOGPUSH_SECRET: logpush } : {}),
    // The deployer deploys with the token this deploy has, which it's given each time it's deployed: a new token, kept
    // where the network's releases are made, reaches it by `wrangler secret put` on its own.
    ...(kind === "deployer" ? { CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN } : {}),
  };
  const any = Object.keys(secrets).length > 0;
  if (any) await Bun.write(given, JSON.stringify(secrets), { mode: 0o600 });
  const failed = await wrangler("deploy", "-c", config(name, file), ...(any ? ["--secrets-file", given] : []), ...more);
  rmSync(given, { force: true });
  // The fallback server is the edge's spare: one that doesn't deploy leaves the rest deployed (`fallback`, which says
  // why), where it rolled back the whole edge (personal network, 4 Dec: Cloudflare refused its apps' containers).
  if (failed && (kind === "fallback" || kind === "deployer")) throw new Error(`${name} didn't deploy`);
  if (failed) await back(`${name} didn't deploy`);
  deployed.push(name);
};

// The edge and the parts are bound to each other, and Cloudflare refuses a binding to a Worker that isn't
// there yet, so on an account that has no edge yet it's deployed first without its bindings to the others or its address.
if (!before[edge.name]) await deploy(edge.name, "bare.jsonc");
if (deployerWorker && !before[deployerWorker.name]) await deployDeployer();
for (const worker of built.workers) {
  const { name, kind, tag, d1 } = worker;
  if (kind === "edge") await deploy(name, "deployed.jsonc");
  else if (kind === "deployer") continue;
  else if (kind === "fallback") await fallback(worker).catch(unfinishing("The fallback server isn't deployed"));
  // A part that's live as this build's tag, all of it, is as deployed: Wrangler would upload the same again.
  else if (before[name]?.tag === tag && before[name].percentage === 100) console.log(`${name} is as deployed (${tag})`);
  else await deploy(name, "wrangler.jsonc", "--tag", tag);
  // A part's D1 databases are made what they should be by their migrations, as Wrangler applies them, just after it's
  // deployed, since Wrangler makes a database a part names on its first deploy, and refuses migrations for one that
  // isn't there yet.
  for (const binding of d1) if (await wrangler("d1", "migrations", "apply", binding, "-c", config(name), "--remote")) await back(`${name}'s ${binding} didn't migrate`);
}

/**
 * Deploys the network's fallback server (`fallback/worker.ts`) where it or its image changed. Its image is the one its
 * Dockerfile makes, `network-fallback:<image>`, built here and pushed to the account's registry where it isn't there
 * yet, with the core's latest release added in layers (`released`), and named by its digest, as Cloudflare's
 * `durable_object` scheduling policy takes an image, so a deploy needs no Docker where the Dockerfile's image is there.
 * Not where the account's token can't use Cloudflare Containers, or its image is to be built where there's no Docker
 * or Podman to: the rest of the edge is deployed all the same, saying so.
 */
async function fallback(/** @type {{name: string, tag: string, image: string}} */ worker) {
  const { name, image } = worker;
  const account = zone.account.id;
  // On a connection of its own, as Cloudflare has closed the one kept from before the deploys (below, 3 Dec).
  const reach = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/containers/applications`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` }, keepalive: false });
  if (!reach.ok) return console.log(`The network has no fallback server: its Cloudflare token can't use Containers (${reach.status}), which it's given as "Containers Edit" on the account ${zone.account.name}`);
  const applications = await reach.json();
  const listed = await fetch(`${built.releases}/linux-x86_64.json`);
  if (!listed.ok) return console.log(`The fallback server isn't deployed: the core's latest release didn't read (${listed.status})`);
  const release = await listed.json();
  const tag = `${image}-${new Bun.CryptoHasher("sha256").update(JSON.stringify(PUT.map((what) => release[what].sha256))).digest("hex").slice(0, 16)}`;
  const { username, password } = JSON.parse((await $`${process.execPath} x wrangler containers registries credentials registry.cloudflare.com --pull --push --json`.cwd(here).quiet()).text());
  const registry = new Registry(`https://registry.cloudflare.com/v2/${account}/${name}`, `Basic ${btoa(`${username}:${password}`)}`);
  // A token that may not read R2 (PTC's, 4 Dec) has no app's container on Cloudflare, and the fallback all the same:
  // it stopped every deploy's fallback, which then ran an old build. Another refusal may be passing, and stops it.
  const apps = await appImages(new Registry(`https://registry.cloudflare.com/v2/${account}/${name}-apps`, registry.authorization)).catch((/** @type {Error & {status?: number}} */ error) => {
    if (error.status !== 401 && error.status !== 403) throw error;
    console.log(`No app's container is on Cloudflare, as the network's Cloudflare token can't read R2 ("Workers R2 Storage Read" on the account ${zone.account.name}): ${error.message}`);
    return {};
  });
  // A new release is a new image, as is an app's, and the Worker is deployed again to start it.
  worker.tag = new Bun.CryptoHasher("sha256").update(`${worker.tag} ${tag} ${JSON.stringify(apps)}`).digest("hex").slice(0, 24);
  if (before[name]?.tag === worker.tag) return console.log(`The fallback server is as deployed (${worker.tag})`);
  let digest;
  try {
    digest = await registry.has(tag);
    if (!digest) {
      if (!(await registry.has(image))) {
        // Built here and pushed with Wrangler, which builds with `--provenance`, a flag Podman doesn't take.
        const docker = Bun.which("docker") ?? Bun.which("podman");
        if (!docker) return console.log(`The fallback server isn't deployed: its image, ${name}:${image}, isn't in the account's registry yet, and there's no Docker or Podman here to build it`);
        if (await Bun.spawn([docker, "build", "--platform", "linux/amd64", "-t", `${name}:${image}`, config(name, "image")], { cwd: here, stdio: ["inherit", "inherit", "inherit"] }).exited) await back(`${name}'s image didn't build`);
        if (await wrangler("containers", "push", `${name}:${image}`, "--path-to-docker", docker)) await back(`${name}'s image didn't push`);
      }
      digest = await released(registry, image, tag, release);
      console.log(`The fallback server's image is ${name}:${tag}, with the core's ${release["server-code"].build}`);
    }
  } catch (error) {
    return console.log(`The fallback server isn't deployed: its image with the core's ${release["server-code"].build} wasn't made: ${error.message}`);
  }
  const shipped = await Bun.file(`${here}/${config(name)}`).json();
  const containers = shipped.containers.map((/** @type {object} */ container) => ({ ...container, images: { server: { image: `registry.cloudflare.com/${account}/${name}@${digest}` } } }));
  // The apps' containers (`fallback/apps.ts`) once there's an image for them: Cloudflare takes no container without one.
  const exports = { ...shipped.exports };
  if (Object.keys(apps).length) {
    containers.push({ name: "apps", scheduling_policy: "durable_object", images: apps });
    exports.AppContainer = { ...exports.AppContainer, container: "apps" };
    console.log(`The apps' containers on Cloudflare are ${Object.keys(apps).join(", ")}`);
  }
  await Bun.write(`${here}/${config(name, "deployed.jsonc")}`, JSON.stringify({ ...shipped, containers, exports, vars: { ...shipped.vars, ADDRESS: at.origin } }, null, 2));
  await orphans(applications, containers.map((/** @type {{name: string}} */ container) => container.name));
  await deploy(name, "deployed.jsonc", "--tag", worker.tag);
}

/**
 * Deletes the account's container applications named `names` whose Durable Object namespace is gone. Cloudflare keeps
 * one when its namespace goes, as a rollback to a version without its class takes it, and refuses to make another of
 * its name for the class's new namespace, so Wrangler's every deploy of the Worker after fails (personal network, 3
 * Dec: "An application with the name apps already exists", left by the rollbacks of 23:21–23:44).
 */
async function orphans(/** @type {{result: {id: string, name: string, durable_objects?: {namespace_id: string}}[]}} */ applications, /** @type {string[]} */ names) {
  const api = `https://api.cloudflare.com/client/v4/accounts/${zone.account.id}`;
  const headers = { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };
  const listed = await fetch(`${api}/workers/durable_objects/namespaces?per_page=1000`, { headers, keepalive: false });
  if (!listed.ok) throw new Error(`Cloudflare didn't list the account's Durable Object namespaces (${listed.status})`);
  const namespaces = new Set((await listed.json()).result.map((/** @type {{id: string}} */ namespace) => namespace.id));
  for (const { id, name, durable_objects } of applications.result) {
    if (!names.includes(name) || !durable_objects || namespaces.has(durable_objects.namespace_id)) continue;
    const deleted = await fetch(`${api}/containers/applications/${id}`, { method: "DELETE", headers, keepalive: false });
    console.log(`The container application ${name} (${id}), whose Durable Object namespace is gone, ${deleted.ok ? "is deleted" : `wasn't deleted (${deleted.status})`}`);
  }
}

/**
 * The fallback server's image for the core's release `release` (its list for linux-x86_64), tagged `tag`, in three
 * layers on `base`, each added only where its tag isn't in `registry` yet, so a deploy pushes only what changed since
 * the one before (a release's code, 18 MB, where it pushed the whole 380 MB):
 *
 * 1. the server runtime (`server-runtime`), 214 MB, which changes in few builds, at `/data/seed/build`;
 * 2. the programs the build runs beside it, its `one` and the cloudflared its code pins, both changing in few builds;
 * 3. the build's code (`server-code`), on the runtime in the same folder, where a layer's files and the layers before's
 *    are one tree, and the build's name where `one serve run` takes it (`here.rs`'s `take`: a build that's here is
 *    taken as it is), a link to that folder: the server starts with nothing to download or unpack.
 *
 * Each file is checked by its SHA-256. Gives the image's digest.
 */
async function released(/** @type {Registry} */ registry, /** @type {string} */ base, /** @type {string} */ tag, /** @type {Record<string, {build: string, sha256: string, link: {url: string}}>} */ release) {
  const fetched = async (/** @type {string} */ url, /** @type {string} */ sha256) => {
    const answer = await fetch(url);
    const bytes = new Uint8Array(await answer.arrayBuffer());
    if (!answer.ok || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`${url} isn't the file the release says (${answer.status})`);
    return bytes;
  };
  const named = (/** @type {string[]} */ ...parts) => new Bun.CryptoHasher("sha256").update(parts.join(" ")).digest("hex").slice(0, 16);
  /** Adds the layer of `folder` (its `data`) on `from`, as `to`, unless there's `to` already: its files are made by `make`, run only then. */
  const added = async (/** @type {string} */ from, /** @type {string} */ to, /** @type {string} */ folder, /** @type {() => Promise<void>} */ make) => {
    const there = await registry.has(to);
    if (there) return there;
    mkdirSync(folder, { recursive: true });
    await make();
    // Not `portable`, whose tar has no owners' numbers, which Cloudflare's runtime image build refuses (4 Dec): the files
    // are the deploying user's, which the container, run as root, reads as any.
    await create({ file: `${folder}.tar`, cwd: folder }, ["data"]);
    const tar = await Bun.file(`${folder}.tar`).bytes();
    const digest = await registry.layered(from, to, { gzipped: Bun.gzipSync(tar), diffId: `sha256:${new Bun.CryptoHasher("sha256").update(tar).digest("hex")}` });
    rmSync(`${folder}.tar`);
    rmSync(folder, { recursive: true, force: true });
    return digest;
  };
  const unpacked = async (/** @type {string} */ what, /** @type {string} */ folder, /** @type {string} */ into) => {
    const file = `${folder}.${what}.tar.gz`;
    await Bun.write(file, await fetched(release[what].link.url, release[what].sha256));
    mkdirSync(into, { recursive: true });
    await extract({ file, cwd: into });
    rmSync(file);
  };
  const root = mkdtempSync(`${tmpdir()}/fallback-`);
  try {
    const seed = "data/seed/build";
    // The code first, which says which cloudflared its build runs (`priv/cloudflared.json`), and is small.
    const code = `${root}/code`;
    await unpacked("server-code", root, `${code}/${seed}`);
    const [pin] = [...new Glob("lib/one_core-*/priv/cloudflared.json").scanSync(`${code}/${seed}`)];
    if (!pin) throw new Error(`${release["server-code"].build} doesn't say which cloudflared it runs`);
    const { version, builds } = await Bun.file(`${code}/${seed}/${pin}`).json();
    const { file, sha256 } = builds.x86_64;
    const runtimeTag = `${base}-runtime-${named(release["server-runtime"].sha256)}`;
    await added(base, runtimeTag, `${root}/runtime`, () => unpacked("server-runtime", root, `${root}/runtime/${seed}`));
    const programsTag = `${base}-programs-${named(release["server-runtime"].sha256, release["one-cli"].sha256, sha256)}`;
    await added(runtimeTag, programsTag, `${root}/programs`, async () => {
      mkdirSync(`${root}/programs/data/bin`, { recursive: true });
      await Bun.write(`${root}/programs/data/bin/one`, Bun.gunzipSync(await fetched(release["one-cli"].link.url, release["one-cli"].sha256)));
      mkdirSync(`${root}/programs/data/home/server/home/cloudflared`, { recursive: true });
      await Bun.write(`${root}/programs/data/home/server/home/cloudflared/${version}`, await fetched(`https://github.com/cloudflare/cloudflared/releases/download/${version}/${file}`, sha256));
      for (const program of [`${root}/programs/data/bin/one`, `${root}/programs/data/home/server/home/cloudflared/${version}`]) chmodSync(program, 0o755);
    });
    mkdirSync(`${code}/data/home/server/builds`, { recursive: true });
    symlinkSync(`/${seed}`, `${code}/data/home/server/builds/${release["server-code"].build}`);
    return await added(programsTag, tag, code, async () => {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The apps' container images, each by its name in the fallback's Worker (`app-<id>`, as `OneCore.Container.image/1`
 * names it) and its reference in `registry`, where it's pushed the first time. The network's servers built each as its
 * app was deployed and kept it in the network's bucket as an OCI archive, `containers/<id>.tar`
 * (`OneCore.Container.Image`): the bucket `BUCKET` names, as the server's environment has it, which the token reads by
 * Cloudflare's API. None where there's none.
 */
async function appImages(/** @type {Registry} */ registry) {
  const api = `https://api.cloudflare.com/client/v4/accounts/${zone.account.id}/r2/buckets`;
  const headers = { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };
  const asked = async (/** @type {string} */ path) => {
    const answer = await fetch(`${api}${path}`, { headers, keepalive: false });
    if (!answer.ok) throw Object.assign(new Error(`Cloudflare's R2 API refused ${path}: ${answer.status} ${await answer.text()}`), { status: answer.status });
    return answer;
  };
  // The network's bucket, as the deploying server's environment names it (`OneCore.Bucket.S3`): the account may have
  // others that let the network's address in (PTC's, 4 Dec: an older app's, listed first, so none was found).
  const bucket = process.env.BUCKET && new URL(process.env.BUCKET).pathname.slice(1);
  if (!bucket) return console.log(`No app's container is on Cloudflare, as there's no BUCKET in the environment to read them from`), {};
  /** @type {Record<string, {image: string}>} */
  const images = {};
  const kept = new Set();
  let cursor = "";
  do {
    const listed = await (await asked(`/${bucket}/objects?prefix=containers/&per_page=1000${cursor && `&cursor=${cursor}`}`)).json();
    for (const { key } of listed.result) {
      const id = /^containers\/([0-9a-f]{64})\.tar$/.exec(key)?.[1];
      if (!id) continue;
      const tag = id.slice(0, 16);
      kept.add(tag);
      const digest = (await registry.has(tag)) ?? (await push(registry, bucket, key, tag));
      images[`app-${tag}`] = { image: `${registry.at.replace("https://", "").replace("/v2/", "/")}@${digest}` };
    }
    cursor = listed.result_info?.cursor ?? "";
  } while (cursor);
  // An image the bucket no longer has, as no app uses it (`OneCore.Container.Image.prune/0`), goes from the registry. A
  // tag `sha256:<digest>` is the registry's own name for an image it keeps, which goes with the image's own tag.
  for (const tag of await registry.tags()) if (!kept.has(tag) && !tag.startsWith("sha256:")) console.log(`The app's image ${tag}, which no app uses, ${(await registry.remove(tag)) ? "is removed from" : "was gone already from"} the account's registry`);
  return images;
}

/**
 * Pushes the app's image `key` of `bucket` to `registry` as `tag`, and gives its digest, so the Worker this deploy makes
 * has it. It's bounded by the deploy's end of time (`--until`), which stops the process; the next deploy pushes it again,
 * the registry having kept the layers it took.
 */
async function push(/** @type {Registry} */ registry, /** @type {string} */ bucket, /** @type {string} */ key, /** @type {string} */ tag) {
  const answer = await fetch(`https://api.cloudflare.com/client/v4/accounts/${zone.account.id}/r2/buckets/${bucket}/objects/${key}`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` }, keepalive: false });
  if (!answer.ok) throw new Error(`Cloudflare's R2 API refused ${key}: ${answer.status}`);
  return registry.archived(tag, await answer.bytes());
}


// It's checked by what Cloudflare says: a Worker's deployment is all at once, taking all the traffic as it's made, so a
// deployment that's the version just deployed at 100% is live (its API states it, as `wrangler deployments status`
// reads it), where the edge's own page can answer with the old build for a while after, in a location Cloudflare hasn't
// reached or a CDN that hasn't the new page yet. The edge is of this build and answers at the network's address, which
// Cloudflare says of its Custom Domains.
let why = "";
for (const { name, kind, tag } of built.workers) {
  if (!deployed.includes(name)) continue;
  const now = await live(name);
  // A version that didn't change is the one before as it was this build already, as in a retry of what came after it.
  const same = kind === "edge" ? before[name]?.build === built.version : before[name]?.tag === tag;
  if ((now?.version === before[name]?.version && !same) || now?.percentage !== 100 || (kind === "edge" ? now.build !== built.version : now.tag !== tag)) {
    why = `Cloudflare says ${name} runs ${now ? `${now.version} at ${now.percentage}%` : "nothing"}, not the build deployed`;
    break;
  }
}
if (!why) {
  // On a connection of its own: the one Bun kept from before the deploys, a minute or more of Wrangler ago, Cloudflare
  // has closed, and Bun waited on it for its 5 minutes (personal network, 3 Dec).
  const attached = await fetch(`https://api.cloudflare.com/client/v4/accounts/${zone.account.id}/workers/domains?service=${edgeName}`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` }, keepalive: false });
  if (!attached.ok || !(await attached.json()).result.some((/** @type {{hostname: string}} */ domain) => domain.hostname === at.hostname)) why = `Cloudflare doesn't say the edge answers at ${at.hostname}`;
}
if (why) await back(`The edge at ${at.host} didn't deploy as ${built.version}: ${why}`);
console.log(`The edge at ${at.host} is ${built.version}`);

// What the network's Workers did is sent to the part that keeps it by Cloudflare's Logpush, a minute's worth at a time,
// to its path at the network's address (`apps/greptimedb/edge/worker.ts`): one job for the account, made, or made as it
// should be, now the part answers there. The Workers are set to be logged as they're deployed (`edge.js`).
if (built.workers.some(({ kind }) => kind === "logpush")) {
  const job = {
    destination_conf: `${at.origin}/telemetry?header_Authorization=Bearer%20${logpush}`,
    enabled: true,
    max_upload_interval_seconds: 60,
    output_options: { output_type: "ndjson", field_names: ["Event", "EventTimestampMs", "EventType", "Exceptions", "Logs", "Outcome", "ScriptName", "Entrypoint", "WallTimeMs"] },
  };
  const name = `${edgeName}-logpush`;
  const jobs = `/accounts/${zone.account.id}/logpush/jobs`;
  const made = (await cloudflare(jobs)).find((/** @type {{name: string}} */ one) => one.name === name);
  await (made
    ? cloudflare(`${jobs}/${made.id}`, { method: "PUT", body: JSON.stringify(job) })
    : cloudflare(jobs, { method: "POST", body: JSON.stringify({ ...job, name, dataset: "workers_trace_events" }) })
  ).catch((/** @type {Error} */ error) => unfinished.push(`The Logpush job isn't made: ${error.message}. The network's Cloudflare token needs Account › Logs › Edit`));
}

// The edge again, bound to the fallback server's Worker, where this deploy made it.
if (fallbackWorker && !fallbackBefore && (await live(fallbackWorker.name)))
  await writeEdge(fallbackBinding)
    .then(() => deploy(edge.name, "deployed.jsonc"))
    .catch(unfinishing("The edge isn't bound to the fallback server"));

// The network's deployer last, once the edge is live, where it changed: this deploy may be running in its Container,
// which a new version of it may stop, and then the edge says it's on its build all the same.
if (deployerWorker && before[deployerWorker.name] && before[deployerWorker.name].tag !== deployerWorker.tag)
  await deployDeployer().catch(unfinishing("The network's deployer isn't deployed"));
if (unfinished.length) {
  console.error(unfinished.join("; "));
  process.exit(1);
}

/** Deploys the network's deployer, with the network's address. */
async function deployDeployer() {
  const shipped = await Bun.file(`${here}/${config(deployerWorker.name)}`).json();
  await Bun.write(`${here}/${config(deployerWorker.name, "deployed.jsonc")}`, JSON.stringify({ ...shipped, vars: { ...shipped.vars, ADDRESS: at.origin } }, null, 2));
  await deploy(deployerWorker.name, "deployed.jsonc", "--tag", deployerWorker.tag);
}

/** Rolls each Worker deployed here back to the version it ran before, and ends saying `failed`. */
async function back(/** @type {string} */ failed) {
  console.error(failed);
  for (const name of deployed.reverse()) {
    if (!before[name]) continue;
    console.error(`Rolling ${name} back to ${before[name].version}`);
    await wrangler("rollback", before[name].version, "--name", name, "--message", failed.slice(0, 100), "--yes");
  }
  // Said last, as why it went back (`apps/software-update`).
  console.error(failed);
  process.exit(1);
}
