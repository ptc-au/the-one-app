// Deploys a built edge (`bun edge.js build <folder>`, which copies this in beside it) to a network's address, checks
// Cloudflare says it's live as that build, and rolls each Worker back to the version it ran before if it doesn't:
//
//     bun install --frozen-lockfile && bun deploy.js https://<the network's address> [--allow-downgrade] [--until <ms>]
//
// with the network's Cloudflare token in CLOUDFLARE_API_TOKEN. It needs nothing of the repo: each Worker is bundled
// already (`workers/<name>/`), as Wrangler bundles it, and is deployed as it is, with the web client's files
// (`web/`). A network's servers each have the edge of the build they run (`server-code`'s `edge/`), and one deploys
// it as the network's update asks (`core/edge/updater/updater.ts`).
//
// It never replaces a newer build with an older one, as a server refuses to go back: it reads the build the edge says
// it is first, and where that's newer than this build it says both and deploys nothing. `--allow-downgrade` goes back
// on purpose.
//
// A network's servers deploy it one at a time, as the network's update tells one, which gives it when it may start
// the next (`--until`, in ms since 1970, `updater/rules.ts`): this stops whatever it's doing a minute before, Wrangler
// and all, rolled back or not, so no two deploys ever run at once, as a rollback to what was live as one began undid
// the other's (3 Dec). Its server may restart meanwhile, which leaves it running, so it's this that stops it.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { $, Glob } from "bun";
import { create, extract } from "tar";

const here = import.meta.dir;
const [address, ...flags] = process.argv.slice(2);
const at = new URL(address ?? "");
const usage = "bun deploy.js https://<address> [--allow-downgrade] [--until <ms since 1970>]";
if (at.protocol !== "https:" || at.pathname !== "/") throw new Error(`${usage}: a network's address, with no path`);
/** What of a release the fallback server's image holds. */
const PUT = ["server-code", "server-runtime", "one-cli"];
const MANIFESTS = "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";

const allowDowngrade = flags.includes("--allow-downgrade");
const untilAt = flags.indexOf("--until");
const until = untilAt < 0 ? Infinity : Number(flags[untilAt + 1]);
const unknown = flags.filter((flag, at) => flag !== "--allow-downgrade" && (untilAt < 0 || (at !== untilAt && at !== untilAt + 1)));
if (unknown.length || Number.isNaN(until)) throw new Error(`${usage}: not ${flags.join(" ")}`);
/** How long before `until` it stops: the most a server's clock and the edge's are apart (`checks/assumptions.ts`), and its stopping takes. */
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
 * tail parts first, which the rest name as their tail consumers, then the other parts and the edge.
 * `releases` is where the core's release is (`updater/core.ts`), whose latest the fallback server's image holds.
 * @type {{version: string, releases: string, workers: {name: string, kind: "tail" | "part" | "edge" | "fallback", tag: string, d1: string[], image?: string}[]}}
 */
const built = await Bun.file(`${here}/workers.json`).json();
/** The build the edge says it is, from the window page's `update.json` (`edge.js` writes it), or `null` where nothing answers. */
// A network whose edge isn't answering (a first deploy, one that's down) has none yet, which is what a deploy finds out.
const said = () => fetch(new URL("/page/update.json", at), { cache: "no-store" }).then((answer) => (answer.ok ? answer.json() : null), () => null).catch(() => null);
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
 * (PTC, 30 Nov 23:55, ~190 errors).
 */
async function live(/** @type {string} */ name) {
  const status = await $`${process.execPath} x wrangler deployments status --name ${name} --json`.cwd(here).quiet().nothrow();
  if (status.exitCode !== 0) {
    if (status.stderr.toString().includes("[code: 10007]")) return null;
    throw new Error(`Cloudflare didn't say what ${name} runs, so nothing was deployed: ${status.stderr.toString().replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n")[0]}`);
  }
  const active = JSON.parse(status.text()).versions?.[0];
  if (!active) return null;
  const viewed = JSON.parse((await $`${process.execPath} x wrangler versions view ${active.version_id} --name ${name} --json`.cwd(here).quiet()).text());
  const bound = viewed.resources?.bindings?.find((/** @type {{name: string}} */ binding) => binding.name === "VERSION");
  return { version: active.version_id, percentage: active.percentage, tag: viewed.annotations?.["workers/tag"], build: bound?.text };
}

/** Asks Cloudflare's API at `path`, as `init` says, with the network's token, and gives its `result`, or throws why not. */
async function cloudflare(/** @type {string} */ path, /** @type {RequestInit} */ init = {}) {
  const answer = await fetch(`https://api.cloudflare.com/client/v4${path}`, { ...init, headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" } });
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

// The edge answers at the network's address, which Cloudflare attaches to it, making its DNS record and certificate,
// and reaches the network's servers at its tunnel's (`origin.ts`).
const edge = built.workers.find(({ kind }) => kind === "edge");
const edgeConfig = await Bun.file(`${here}/${config(edge.name)}`).json();
await Bun.write(
  `${here}/${config(edge.name, "deployed.jsonc")}`,
  JSON.stringify(
    { ...edgeConfig, vars: { ...edgeConfig.vars, ORIGIN: `https://${network.host}`, RELAY_ORIGIN: `https://${relay.host}` }, routes: [{ pattern: at.hostname, custom_domain: true }] },
    null,
    2,
  ),
);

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
const deploy = async (/** @type {string} */ name, /** @type {string} */ file, /** @type {string[]} */ ...more) => {
  // A Worker's secrets are kept between deploys; a network's first deploy is given them by a file `secrets` beside it,
  // and the edge and the fallback server, which hands them to its container as its environment, are given the
  // tunnels' tokens each time, which are the same until a tunnel's made again.
  const kept = `${here}/workers/${name}/secrets`;
  const given = `${here}/workers/${name}/deploying.secrets`;
  const { kind } = built.workers.find((worker) => worker.name === name);
  const tunnels = ["edge", "fallback"].includes(kind);
  const secrets = (existsSync(kept) ? await Bun.file(kept).text() : "") + (tunnels ? `\nTUNNEL_TOKEN=${network.token}\nRELAY_TOKEN=${relay.token}\n` : "");
  if (secrets.trim()) await Bun.write(given, secrets, { mode: 0o600 });
  const failed = await wrangler("deploy", "-c", config(name, file), ...(secrets.trim() ? ["--secrets-file", given] : []), ...more);
  rmSync(given, { force: true });
  // The fallback server is the edge's spare: one that doesn't deploy leaves the rest deployed (`fallback`, which says
  // why), where it rolled back the whole edge (personal network, 4 Dec: Cloudflare refused its apps' containers).
  if (failed && kind === "fallback") throw new Error(`${name} didn't deploy`);
  if (failed) await back(`${name} didn't deploy`);
  deployed.push(name);
};

// The edge and the parts are bound to each other, and Cloudflare refuses a binding to a Worker that isn't
// there yet, so on an account that has no edge yet it's deployed first without its bindings to the others or its address.
if (!before[edge.name]) await deploy(edge.name, "bare.jsonc");
for (const worker of built.workers) {
  const { name, kind, tag, d1 } = worker;
  if (kind === "edge") await deploy(name, "deployed.jsonc");
  else if (kind === "fallback") await fallback(worker).catch((error) => console.log(`The fallback server isn't deployed: ${error.message}`));
  else await deploy(name, "wrangler.jsonc", "--tag", tag);
  // A part's D1 databases are made what they should be by their migrations, as Wrangler applies them, just after it's
  // deployed, since Wrangler makes a database a part names on its first deploy, and refuses migrations for one that
  // isn't there yet.
  for (const binding of d1) if (await wrangler("d1", "migrations", "apply", binding, "-c", config(name), "--remote")) await back(`${name}'s ${binding} didn't migrate`);
}

/**
 * Deploys the network's fallback server (`fallback/worker.ts`) where it or its image changed. Its image is the one its
 * Dockerfile makes, `network-fallback:<image>`, built here and pushed to the account's registry where it isn't there
 * yet, with a layer added holding the core's latest release (`released`), and named by its digest, as Cloudflare's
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
      digest = await registry.layered(image, tag, await released(release));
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
 * The layer of the core's release `release` (its list for linux-x86_64) the fallback server starts from with nothing to
 * download: the server build where `one serve run` takes it (`here.rs`'s `take`: the runtime and the code unpacked into
 * `builds/<build>`), its `one`, and the cloudflared that build runs (its `priv/cloudflared.json`), each checked by its
 * SHA-256. A gzipped tar, with the SHA-256 of it unzipped, as an image's config names a layer.
 */
async function released(/** @type {Record<string, {build: string, sha256: string, link: {url: string}}>} */ release) {
  const fetched = async (/** @type {string} */ url, /** @type {string} */ sha256) => {
    const answer = await fetch(url);
    const bytes = new Uint8Array(await answer.arrayBuffer());
    if (!answer.ok || new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== sha256) throw new Error(`${url} isn't the file the release says (${answer.status})`);
    return bytes;
  };
  const root = mkdtempSync(`${tmpdir()}/fallback-`);
  try {
    const home = `${root}/data/home`;
    const build = `${home}/server/builds/${release["server-code"].build}`;
    mkdirSync(build, { recursive: true });
    for (const what of ["server-runtime", "server-code"]) {
      await Bun.write(`${root}/${what}.tar.gz`, await fetched(release[what].link.url, release[what].sha256));
      await extract({ file: `${root}/${what}.tar.gz`, cwd: build });
      rmSync(`${root}/${what}.tar.gz`);
    }
    mkdirSync(`${root}/data/bin`);
    await Bun.write(`${root}/data/bin/one`, Bun.gunzipSync(await fetched(release["one-cli"].link.url, release["one-cli"].sha256)));
    const [pin] = [...new Glob("lib/one_core-*/priv/cloudflared.json").scanSync(build)];
    if (!pin) throw new Error(`${release["server-code"].build} doesn't say which cloudflared it runs`);
    const { version, builds } = await Bun.file(`${build}/${pin}`).json();
    const { file, sha256 } = builds.x86_64;
    mkdirSync(`${home}/server/home/cloudflared`, { recursive: true });
    await Bun.write(`${home}/server/home/cloudflared/${version}`, await fetched(`https://github.com/cloudflare/cloudflared/releases/download/${version}/${file}`, sha256));
    for (const program of [`${root}/data/bin/one`, `${home}/server/home/cloudflared/${version}`]) chmodSync(program, 0o755);
    // Not `portable`, whose tar has no owners' numbers, which Cloudflare's runtime image build refuses (4 Dec): the files
    // are the deploying user's, which the container, run as root, reads as any.
    await create({ file: `${root}/layer.tar`, cwd: root }, ["data"]);
    const tar = await Bun.file(`${root}/layer.tar`).bytes();
    return { gzipped: Bun.gzipSync(tar), diffId: `sha256:${new Bun.CryptoHasher("sha256").update(tar).digest("hex")}` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The apps' container images, each by its name in the fallback's Worker (`app-<id>`, as `OneCore.Container.image/1`
 * names it) and its reference in `registry`, where it's pushed the first time. The network's servers built each as its
 * app was deployed and kept it in the network's bucket as an OCI archive, `containers/<id>.tar`
 * (`OneCore.Container.Image`): the bucket is the account's that lets the network's address in (its CORS rules, above),
 * which the token reads by Cloudflare's API. None where there's no such bucket.
 */
async function appImages(/** @type {Registry} */ registry) {
  const api = `https://api.cloudflare.com/client/v4/accounts/${zone.account.id}/r2/buckets`;
  const headers = { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` };
  const asked = async (/** @type {string} */ path) => {
    const answer = await fetch(`${api}${path}`, { headers, keepalive: false });
    if (!answer.ok) throw Object.assign(new Error(`Cloudflare's R2 API refused ${path}: ${answer.status} ${await answer.text()}`), { status: answer.status });
    return answer;
  };
  let bucket;
  for (const { name } of (await (await asked("")).json()).result.buckets) {
    const cors = await fetch(`${api}/${name}/cors`, { headers, keepalive: false });
    if (cors.ok && (await cors.json()).result?.rules?.some((/** @type {any} */ rule) => rule.allowed?.origins?.includes(at.origin))) bucket = name;
    if (bucket) break;
  }
  if (!bucket) return console.log(`No bucket of the account lets ${at.origin} in, so no app's container is on Cloudflare`), {};
  /** @type {Record<string, {image: string}>} */
  const images = {};
  let cursor = "";
  do {
    const listed = await (await asked(`/${bucket}/objects?prefix=containers/&per_page=1000${cursor && `&cursor=${cursor}`}`)).json();
    for (const { key } of listed.result) {
      const id = /^containers\/([0-9a-f]{64})\.tar$/.exec(key)?.[1];
      if (!id) continue;
      const tag = id.slice(0, 16);
      const digest = (await registry.has(tag)) ?? (await registry.archived(tag, await (await asked(`/${bucket}/objects/${key}`)).bytes()));
      images[`app-${tag}`] = { image: `${registry.at.replace("https://", "").replace("/v2/", "/")}@${digest}` };
    }
    cursor = listed.result_info?.cursor ?? "";
  } while (cursor);
  return images;
}

/** A repository of the account's container registry, by the OCI Distribution API (https://github.com/opencontainers/distribution-spec). */
class Registry {
  constructor(/** @type {string} */ at, /** @type {string} */ authorization) {
    this.at = at;
    this.authorization = authorization;
  }

  /** Asks the registry, saying what went wrong where it refuses. */
  async ask(/** @type {string} */ path, /** @type {RequestInit} */ init = {}) {
    const url = path.startsWith("http") ? path : path.startsWith("/") ? new URL(path, this.at).href : `${this.at}/${path}`;
    const answer = await fetch(url, { ...init, headers: { authorization: this.authorization, ...init.headers } });
    if (!answer.ok && answer.status !== 404) throw new Error(`the registry refused ${init.method ?? "GET"} ${path}: ${answer.status} ${await answer.text()}`);
    return answer;
  }

  /** The digest of the image tagged `tag`, or `null` where there's none. */
  async has(/** @type {string} */ tag) {
    const answer = await this.ask(`manifests/${tag}`, { method: "HEAD", headers: { accept: MANIFESTS } });
    return answer.ok ? answer.headers.get("docker-content-digest") : null;
  }

  /** The manifest of `reference`, and of its linux/amd64 image where it's an index of several. */
  async manifest(/** @type {string} */ reference) {
    const manifest = await (await this.ask(`manifests/${reference}`, { headers: { accept: MANIFESTS } })).json();
    if (!manifest.manifests) return manifest;
    const { digest } = manifest.manifests.find((/** @type {any} */ one) => one.platform?.os === "linux" && one.platform?.architecture === "amd64");
    return this.manifest(digest);
  }

  /** Uploads a blob, once. */
  async put(/** @type {Uint8Array} */ blob) {
    const digest = `sha256:${new Bun.CryptoHasher("sha256").update(blob).digest("hex")}`;
    if ((await this.ask(`blobs/${digest}`, { method: "HEAD" })).ok) return digest;
    const started = await this.ask("blobs/uploads/", { method: "POST" });
    const location = new URL(started.headers.get("location") ?? "", this.at);
    location.searchParams.set("digest", digest);
    if (!(await this.ask(location.href, { method: "PUT", body: blob, headers: { "content-type": "application/octet-stream" } })).ok) throw new Error(`the registry lost the upload of ${digest}`);
    return digest;
  }

  /**
   * Tags as `tag` the image in `archive`, an OCI archive as `podman save --format oci-archive` writes one, its layers
   * gzipped where they aren't. Gives its digest.
   */
  async archived(/** @type {string} */ tag, /** @type {Uint8Array} */ archive) {
    const root = mkdtempSync(`${tmpdir()}/app-image-`);
    try {
      await Bun.write(`${root}/image.tar`, archive);
      await extract({ file: `${root}/image.tar`, cwd: root });
      const blob = (/** @type {string} */ digest) => Bun.file(`${root}/blobs/${digest.replace(":", "/")}`).bytes();
      const [{ digest }] = (await Bun.file(`${root}/index.json`).json()).manifests;
      const manifest = JSON.parse(new TextDecoder().decode(await blob(digest)));
      const layers = [];
      for (const layer of manifest.layers) {
        const bytes = await blob(layer.digest);
        const gzipped = layer.mediaType === "application/vnd.oci.image.layer.v1.tar" ? Bun.gzipSync(bytes) : bytes;
        const mediaType = gzipped === bytes ? layer.mediaType : `${layer.mediaType}+gzip`;
        layers.push({ ...layer, mediaType, digest: await this.put(gzipped), size: gzipped.length });
      }
      await this.put(await blob(manifest.config.digest));
      const body = JSON.stringify({ ...manifest, layers });
      const answer = await this.ask(`manifests/${tag}`, { method: "PUT", body, headers: { "content-type": manifest.mediaType ?? "application/vnd.oci.image.manifest.v1+json" } });
      console.log(`Pushed the app's image ${tag} to the account's registry`);
      return answer.headers.get("docker-content-digest") ?? `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  /** Tags as `tag` the image `base` with `layer` on top. Gives its digest. */
  async layered(/** @type {string} */ base, /** @type {string} */ tag, /** @type {{gzipped: Uint8Array, diffId: string}} */ layer) {
    const manifest = await this.manifest(base);
    const config = await (await this.ask(`blobs/${manifest.config.digest}`)).json();
    const docker = manifest.mediaType === "application/vnd.docker.distribution.manifest.v2+json";
    const added = { mediaType: docker ? "application/vnd.docker.image.rootfs.diff.tar.gzip" : "application/vnd.oci.image.layer.v1.tar+gzip", digest: await this.put(layer.gzipped), size: layer.gzipped.length };
    const configured = new TextEncoder().encode(JSON.stringify({ ...config, rootfs: { ...config.rootfs, diff_ids: [...config.rootfs.diff_ids, layer.diffId] }, history: [...(config.history ?? []), { created: new Date().toISOString(), created_by: "deploy.js: the core's release" }] }));
    const body = JSON.stringify({ ...manifest, config: { ...manifest.config, digest: await this.put(configured), size: configured.length }, layers: [...manifest.layers, added] });
    const answer = await this.ask(`manifests/${tag}`, { method: "PUT", body, headers: { "content-type": manifest.mediaType ?? "application/vnd.oci.image.manifest.v1+json" } });
    return answer.headers.get("docker-content-digest") ?? `sha256:${new Bun.CryptoHasher("sha256").update(body).digest("hex")}`;
  }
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
  if (now?.version === before[name]?.version || now?.percentage !== 100 || (kind === "edge" ? now.build !== built.version : now.tag !== tag)) {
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
// The relay was a Worker of its own, `network-relay`, until the network's servers ran it (`relay/relay.ts`).
if (await live("network-relay")) await wrangler("delete", "--name", "network-relay", "--force");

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
