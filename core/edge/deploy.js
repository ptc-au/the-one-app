// Deploys a built edge (`bun edge.js build <folder>`, which copies this in beside it) to a network's address, checks
// Cloudflare says it's live as that build, and rolls each Worker back to the version it ran before if it doesn't:
//
//     bun install --frozen-lockfile && bun deploy.js https://<the network's address> [--allow-downgrade]
//
// with the network's Cloudflare token in CLOUDFLARE_API_TOKEN. It needs nothing of the repo: each Worker is bundled
// already (`workers/<name>/`), as Wrangler bundles it, and is deployed as it is, with the web client's files
// (`web/`). A network's servers each have the edge of the build they run (`server-code`'s `edge/`), and one deploys
// it as the network's update asks (`core/edge/updater/updater.ts`).
//
// It never replaces a newer build with an older one, as a server refuses to go back: it reads the build the edge says
// it is first, and where that's newer than this build it says both and deploys nothing. `--allow-downgrade` goes back
// on purpose.
import { existsSync, rmSync } from "node:fs";
import { $ } from "bun";

const here = import.meta.dir;
const [address, ...flags] = process.argv.slice(2);
const at = new URL(address ?? "");
if (at.protocol !== "https:" || at.pathname !== "/") throw new Error("bun deploy.js https://<address> [--allow-downgrade]: a network's address, with no path");
const allowDowngrade = flags.includes("--allow-downgrade");
const unknown = flags.filter((flag) => flag !== "--allow-downgrade");
if (unknown.length) throw new Error(`bun deploy.js https://<address> [--allow-downgrade]: not ${unknown.join(" ")}`);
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
 * @type {{version: string, workers: {name: string, kind: "tail" | "part" | "edge" | "fallback", tag: string, d1: string[]}[]}}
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
 * connector runs with, which the edge hands the network's servers (`/presigner/tunnel`).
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
  const tunnels = ["edge", "fallback"].includes(built.workers.find((worker) => worker.name === name).kind);
  const secrets = (existsSync(kept) ? await Bun.file(kept).text() : "") + (tunnels ? `\nTUNNEL_TOKEN=${network.token}\nRELAY_TOKEN=${relay.token}\n` : "");
  if (secrets.trim()) await Bun.write(given, secrets, { mode: 0o600 });
  const failed = await wrangler("deploy", "-c", config(name, file), ...(secrets.trim() ? ["--secrets-file", given] : []), ...more);
  rmSync(given, { force: true });
  if (failed) await back(`${name} didn't deploy`);
  deployed.push(name);
};

// The edge and the parts are bound to each other, and Cloudflare refuses a binding to a Worker that isn't
// there yet, so on an account that has no edge yet it's deployed first without its bindings to the others or its address.
if (!before[edge.name]) await deploy(edge.name, "bare.jsonc");
for (const { name, kind, tag, d1, image } of built.workers) {
  if (kind === "edge") await deploy(name, "deployed.jsonc");
  else if (kind === "fallback") await fallback(name, tag, image);
  else await deploy(name, "wrangler.jsonc", "--tag", tag);
  // A part's D1 databases are made what they should be by their migrations, as Wrangler applies them, just after it's
  // deployed, since Wrangler makes a database a part names on its first deploy, and refuses migrations for one that
  // isn't there yet.
  for (const binding of d1) if (await wrangler("d1", "migrations", "apply", binding, "-c", config(name), "--remote")) await back(`${name}'s ${binding} didn't migrate`);
}

/**
 * Deploys the network's fallback server (`fallback/worker.ts`) where it changed, with its image, `network-fallback:<image>`,
 * pushed to the account's registry first where it isn't there yet, and named by its digest, as Cloudflare's
 * `durable_object` scheduling policy takes an image, so a deploy needs no Docker where it's there. Not where the
 * account's token can't use Cloudflare Containers, or its image is to be built where there's no Docker or Podman to:
 * the rest of the edge is deployed all the same, saying so.
 */
async function fallback(/** @type {string} */ name, /** @type {string} */ tag, /** @type {string} */ image) {
  if (before[name]?.tag === tag) return console.log(`The fallback server is as deployed (${tag})`);
  const account = zone.account.id;
  const reach = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/containers/applications`, { headers: { authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}` } });
  if (!reach.ok) return console.log(`The network has no fallback server: its Cloudflare token can't use Containers (${reach.status}), which it's given as "Containers Edit" on the account ${zone.account.name}`);
  const pushed = async () => {
    const { username, password } = JSON.parse((await $`${process.execPath} x wrangler containers registries credentials registry.cloudflare.com --pull --json`.cwd(here).quiet()).text());
    const manifest = await fetch(`https://registry.cloudflare.com/v2/${account}/${name}/manifests/${image}`, {
      method: "HEAD",
      headers: { authorization: `Basic ${btoa(`${username}:${password}`)}`, accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json" },
    });
    return manifest.ok ? manifest.headers.get("docker-content-digest") : null;
  };
  let digest = await pushed();
  if (!digest) {
    // Built here and pushed with Wrangler, which builds with `--provenance`, a flag Podman doesn't take.
    const docker = Bun.which("docker") ?? Bun.which("podman");
    if (!docker) return console.log(`The fallback server isn't deployed: its image, ${name}:${image}, isn't in the account's registry yet, and there's no Docker or Podman here to build it`);
    if (await Bun.spawn([docker, "build", "--platform", "linux/amd64", "-t", `${name}:${image}`, config(name, "image")], { cwd: here, stdio: ["inherit", "inherit", "inherit"] }).exited) await back(`${name}'s image didn't build`);
    if (await wrangler("containers", "push", `${name}:${image}`, "--path-to-docker", docker)) await back(`${name}'s image didn't push`);
    digest = await pushed();
  }
  const shipped = await Bun.file(`${here}/${config(name)}`).json();
  const containers = shipped.containers.map((/** @type {object} */ container) => ({ ...container, images: { server: { image: `registry.cloudflare.com/${account}/${name}@${digest}` } } }));
  await Bun.write(`${here}/${config(name, "deployed.jsonc")}`, JSON.stringify({ ...shipped, containers, vars: { ...shipped.vars, ADDRESS: at.origin } }, null, 2));
  await deploy(name, "deployed.jsonc", "--tag", tag);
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
