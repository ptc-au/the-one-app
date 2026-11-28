// Runs a network's edge on this machine, with nothing deployed, builds it to be deployed, or deploys it to Cloudflare:
//
//     bun edge.js dev [--live] [what `wrangler dev` takes]
//     bun edge.js pages [--port <port>]
//     bun edge.js build <folder>
//     bun edge.js deploy https://<the network's address> [--allow-downgrade]
//
// `pages` builds again, in place, the pages a local network's edge (`dev`, on that port) is serving: the web client's files and
// page, and each app's edge function's own pages (`files/`), which `wrangler dev` serves as they change on disk. What
// isn't a page, a Worker's code or the renderer's WebAssembly, is built as `dev` starts, and so is the UI library, which
// a local network's code reloader builds again (`tooling/code_reloader.exs`).
//
// A build is the edge as `deploy.js` deploys it, with nothing of the repo: each Worker bundled, as Wrangler bundles
// it, and the web client's files. `tooling/release` ships it in `server-code`, so each server has the edge of the
// build it runs, and the network's update has one deploy it once the servers are on that build
// (`updater/updater.ts`). `deploy` builds it and deploys it, as a network's first edge is deployed.
//
// Deployed with the network's address, the edge answers there: Cloudflare attaches that name to it, making its DNS
// record and certificate, as the name is on a zone of the account it's deployed to.
//
// That's the edge's Worker (`wrangler.jsonc`, `edge.ts`), with the web client's files (`clients/web`) as its assets,
// the relay's (`relay/wrangler.jsonc`, `relay/worker.ts`), and each app's edge function: an app that has one holds an
// ordinary Worker in the folder `edge` of its own (`apps/<name>/edge`), with a `wrangler.jsonc` and a `package.json` that names the first part of each path it
// answers (`"paths": ["mcp"]`). The edge's list of them is made here. A part is built in `target/edge-dev-<port>/<name>`
// or `target/edge-deploy/<name>`, a copy as deep in the repo as the folder it's of, so nothing that building leaves behind
// is among its app's files, and what it reaches in the repo by a path from itself it still reaches. A deploy never
// rewrites what a local network's edge runs from. It's given three bindings to the edge beside its own:
//
// - `OWN` writes and removes blobs of its app's own artifact for the network, where its app's servers read.
// - `NETWORK` says who the network's servers are, and whether a key is one of the network's own.
// - `RELAY` passes a call to a server and gives its answer, or tells every server something.
//
// A part whose `package.json` says `"who": true` is the one that signs people in: its Worker exports an entrypoint
// `Who`, which the network's MCP endpoint asks who a request is from (`mcp/mcp.ts`), as every other part may, bound
// as `WHO`, to answer only whoever's signed in to the network. One part at most says so, and it alone is given
// `SERVERS`, which puts a server on the network's list once the network's owner approved it there.
//
// A part whose `package.json` says `"tail": true` is a Tail Worker: the edge and every other part are given it as a
// tail consumer, so it hears what each did.
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { $, Glob } from "bun";

const here = import.meta.dir;
const root = resolve(here, "../..");
const [what, ...rest] = process.argv.slice(2);
if (!["dev", "pages", "build", "deploy"].includes(what)) throw new Error("bun edge.js dev, bun edge.js pages, bun edge.js build <folder>, or bun edge.js deploy https://<address>");
if (what === "build" && !rest[0]) throw new Error("bun edge.js build <folder>: a build is made in a folder");
if (what === "deploy" && !rest[0]) throw new Error("bun edge.js deploy https://<address>: a deploy is to a network, by its address");
const at = what === "deploy" ? new URL(rest[0]) : null;
if (at && (at.protocol !== "https:" || at.pathname !== "/")) throw new Error("A network's address is https://<name>, with no path");
// Each network's edge is in its own Cloudflare account, which only its own token reaches: the field `api_token` of the
// 1Password item "Cloudflare edge deploy" tagged `vault/<its host>`, which `tooling/vault-sync` puts in the network's
// Vault for Software Update, or CLOUDFLARE_API_TOKEN.
if (at && !process.env.CLOUDFLARE_API_TOKEN) {
  const about = `the 1Password item "Cloudflare edge deploy" tagged vault/${at.hostname}`;
  const items = await $`op item list --tags ${`vault/${at.hostname}`} --format json`.quiet().nothrow();
  if (items.exitCode !== 0) throw new Error(`No Cloudflare token: set CLOUDFLARE_API_TOKEN, or sign in to 1Password (\`op\`) to read ${about}`);
  const item = JSON.parse(items.text()).find((/** @type {{title: string}} */ item) => item.title === "Cloudflare edge deploy");
  if (!item) throw new Error(`No Cloudflare token for ${at.hostname}: there's no ${about}, and CLOUDFLARE_API_TOKEN isn't set`);
  process.env.CLOUDFLARE_API_TOKEN = (await $`op read ${`op://${item.vault.id}/${item.id}/api_token`}`.quiet()).text().trim();
}

/** The first part of each path a piece of the edge answers (`edge.ts`). The web client's files are the rest. */
const PIECES = await Bun.file(`${here}/paths.json`).json();

// A local network's edge is built in a folder of its own, by the port it listens on (`--port`, 8787 where `wrangler dev`
// takes none), so networks side by side in one checkout don't build over each other's.
const port = rest.includes("--port") ? rest[rest.indexOf("--port") + 1] : "8787";
const dev = what === "dev" || what === "pages";
const built = `${root}/target/edge-${dev ? `dev-${port}` : "deploy"}`;
if (what === "pages" && !existsSync(built)) throw new Error(`No local edge is built for port ${port}: start the network first`);
if (what !== "pages") rmSync(built, { recursive: true, force: true });
mkdirSync(built, { recursive: true });

// The web client is the app's own page, the files its window is given (`clients/app/tauri.conf.json`), with the
// web's files over them (`clients/web`), which answer what the page asks in a browser in place of the app's Rust half,
// and the UI library, which an app's page finds at `/ui/client/`. The edge serves them from `<built>/web`. A
// deploy's are copies, as a local network's are, so each serves the page the same way, built (below); but for the UI
// library, which a local network links to where its code reloader builds it, so it serves it as it last built it,
// through a rebase and a deploy alike.
const web = `${built}/web`;
const app = `${root}/clients/app`;
const pageFiles = (await Bun.file(`${app}/tauri.conf.json`).json()).build.frontendDist;
const place = (/** @type {string} */ from, /** @type {string} */ to) => cpSync(from, to, { recursive: true });
if (what !== "pages") mkdirSync(`${web}/ui`, { recursive: true });
for (const file of pageFiles) place(`${app}/${file}`, `${web}/${basename(file)}`);
for (const file of readdirSync(`${root}/clients/web`).filter((file) => !["dist", "node_modules", "renderer"].includes(file))) {
  rmSync(`${web}/${file}`, { force: true });
  place(`${root}/clients/web/${file}`, `${web}/${file}`);
}
// Its service worker, its host (the page's) and the router an assistant shows an app's page in (`mcp/mcp.ts`) are
// built, with what they import, over their source.
for (const file of ["sw.js", "host.js", "router.js"]) rmSync(`${web}/${file}`, { force: true });
await $`bun install --frozen-lockfile && bun build sw.js --format iife --minify --outfile ${web}/sw.js && bun build host.js --format esm --minify --outfile ${web}/host.js && bun build router.js --format iife --minify --outfile ${web}/router.js`.cwd(`${root}/clients/web`).quiet();
// A deploy's page is bundled, as a web app's build bundles it: its scripts in one file and its styles in another, each
// named by what's in it under `/assets/` (`_headers` keeps them for good), so a browser that opened it before asks for
// none of them again, and one opening it for the first time waits for one of each, not each module as the one before
// it imports it. A local network's is built the same, as it starts, so a bug of a minified page shows there as it does
// where it's deployed (a minifier writes `300ms` as `.3s`). The network's logo stays at `/Logo.png`, which Sign-In
// answers with the network's own (`apps/sign-in/edge/worker.ts`), and XState's UMD build sets its global as a classic script does, which the page's modules read (`XState`), rather
// than being taken for a CommonJS module, which sets none.
{
  const built = await Bun.build({
    entrypoints: [`${web}/index.html`],
    outdir: web,
    minify: true,
    sourcemap: "external",
    publicPath: "/",
    naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    plugins: [{
      name: "page",
      setup(build) {
        build.onResolve({ filter: /(^|\/)Logo\.png$/ }, () => ({ path: "/Logo.png", external: true }));
        build.onLoad({ filter: /xstate\.umd\.min\.js$/ }, async ({ path }) => ({ contents: `(function (exports, module, define) {${await Bun.file(path).text()}\n}).call(globalThis)`, loader: "js" }));
      },
    }],
  });
  if (!built.success) throw new AggregateError(built.logs, "The web client's page didn't build");
}
// Built here, so a deploy never ships whatever build of the UI library was left on disk.
if (what !== "pages") {
  await $`bun install --frozen-lockfile && bun build.js`.cwd(`${root}/core/ui`).quiet();
  if (what === "dev") symlinkSync(`${root}/core/ui/dist/client`, `${web}/ui/client`);
  else cpSync(`${root}/core/ui/dist/client`, `${web}/ui/client`, { recursive: true });
  // The renderer's frame, with the renderer built for it as WebAssembly, and its check page, built with the UI library.
  await $`bun build.js ${web}/renderer`.cwd(`${root}/clients/web/renderer`).quiet();
}
// The app's own page, as its window has it, at `/page/`, which the app keeps and loads from its next start if it's
// newer than its own and it runs on it (`clients/app/src/page.rs`), with what's said of it in `update.json`: its
// version, the lowest build of the app it runs on (`clients/app/page/update.json`), and each file's SHA-256. As
// Tauri's updater and Sparkle do, the app takes it only with `update.json.sig`, the platform's Ed25519 signature of
// `update.json`, whose public half it has built in, so neither whoever runs the network's edge nor anything in front
// of it can give the app a page of their own. PAGE_SIGNING_KEY is its private half, a PKCS#8 DER in base64 (in
// 1Password, "The One App page signing key"), read from there when the variable isn't set; without a key a build or
// deploy refuses, as an unsigned page is one apps refuse. A local network's edge signs with a key made as it starts,
// whose public half no app has, so no app takes its page, as reading the platform's from 1Password took 1.2 s of it.
const version = (await $`sh ${root}/tooling/version`.text()).trim();
{
  const files = {};
  for (const file of pageFiles) {
    cpSync(`${app}/${file}`, `${web}/page/${basename(file)}`);
    files[basename(file)] = new Bun.CryptoHasher("sha256").update(await Bun.file(`${app}/${file}`).bytes()).digest("hex");
  }
  const update = { version, ...(await Bun.file(`${app}/page/update.json`).json()), files };
  const said = Buffer.from(JSON.stringify(update));
  await Bun.write(`${web}/page/update.json`, said);
  const key = dev && !process.env.PAGE_SIGNING_KEY
    ? generateKeyPairSync("ed25519").privateKey
    : createPrivateKey({ key: Buffer.from(process.env.PAGE_SIGNING_KEY || (await $`op read ${"op://van-tonder-nosudo/The One App page signing key/credential"}`.text()).trim(), "base64"), format: "der", type: "pkcs8" });
  await Bun.write(`${web}/page/update.json.sig`, sign(null, said, key).toString("base64"));
}

const edge = (await import(`${here}/wrangler.jsonc`)).default;
const paths = { ...PIECES };
const parts = {};
const workers = [];
let who = null;
for (const config of new Glob("*/edge/wrangler.jsonc").scanSync(`${root}/apps`)) {
  const app = dirname(dirname(config));
  const part = `${built}/${app}`;
  // A running edge has each part's config as it wrote it (`--live`), which `pages` leaves as it is.
  cpSync(`${root}/apps/${dirname(config)}`, part, { recursive: true, filter: (from) => what !== "pages" || basename(from) !== "wrangler.jsonc" });
  const about = await Bun.file(`${part}/package.json`).json();
  await $`bun install --frozen-lockfile`.cwd(part).quiet();
  if (about.scripts?.build) await $`bun run build`.cwd(part).quiet();

  const worker = (await import(`${part}/wrangler.jsonc`)).default;
  // Its pages, which the Worker `wrangler dev` runs was bundled with a copy of (`bundle` below).
  if (what === "pages" && worker.assets) cpSync(`${part}/${worker.assets.directory}`, `${built}/workers/${worker.name}/assets`, { recursive: true });
  const binding = `PART_${app.toUpperCase().replace(/-/g, "_")}`;
  for (const path of about.paths ?? []) {
    if (paths[path]) throw new Error(`${app} answers /${path}, which ${paths[path]} answers already`);
    paths[path] = parts[path] = binding;
  }
  if (about.who) {
    if (who) throw new Error(`${app} says who a request is from, which ${who.app} says already`);
    who = { app, binding: "WHO", service: worker.name, entrypoint: "Who" };
  }
  worker.services = [
    ...(worker.services ?? []),
    { binding: "OWN", service: edge.name, entrypoint: "Own", props: { app } },
    { binding: "NETWORK", service: edge.name, entrypoint: "Network" },
    { binding: "RELAY", service: edge.name, entrypoint: "RelayEntrypoint" },
  ];
  workers.push({ app, binding, part, worker, tail: about.tail === true });
}
if (what === "pages") process.exit(0);
for (const { app, worker } of workers) {
  if (who && app !== who.app) worker.services.push({ binding: "WHO", service: who.service, entrypoint: who.entrypoint });
  if (app === who?.app) worker.services.push({ binding: "SERVERS", service: edge.name, entrypoint: "Servers" });
}
const tails = workers.filter(({ tail }) => tail).map(({ worker }) => ({ service: worker.name }));
const tailed = (worker) => (tails.length ? { ...worker, tail_consumers: tails } : worker);
// The tail parts go first, since the rest name them, and the one that says who a request is from next.
for (const { part, worker, tail } of workers.sort((a, b) => b.tail - a.tail || (b.app === who?.app) - (a.app === who?.app))) {
  await Bun.write(`${part}/wrangler.jsonc`, JSON.stringify(tail ? worker : tailed(worker), null, 2));
}

// The edge, with the web client's files as its assets, which are sent without the Worker but for the paths it answers,
// the renderer's files, which it sends as they're kept compressed, and the client's pages, which it names as the
// network is (`web/web.ts`); its build, by which the relay knows
// which servers talk with it (`relay/relay.ts`); and which part answers which path, and the part that says who a
// request is from, bound.
const own = {
  ...edge,
  main: relative(built, `${here}/${edge.main}`),
  assets: { directory: "web", binding: "ASSETS", run_worker_first: [...Object.keys(paths).flatMap((path) => [`/${path}`, `/${path}/*`]), "/renderer/*", "/", "/unsupported"] },
  vars: { VERSION: version, PARTS: parts },
};
const full = tailed({
  ...own,
  services: [...edge.services, ...workers.map(({ binding, worker }) => ({ binding, service: worker.name })), ...(who ? [who] : []).map(({ binding, service, entrypoint }) => ({ binding, service, entrypoint }))],
});
await Bun.write(`${built}/edge.jsonc`, JSON.stringify(full, null, 2));
const edgeConfig = relative(here, `${built}/edge.jsonc`);
const partConfigs = workers.map(({ part }) => relative(here, `${part}/wrangler.jsonc`));
// The relay, a Worker of its own (`relay/worker.ts`), which the edge passes its paths to.
const relayWorker = (await import(`${here}/relay/wrangler.jsonc`)).default;
const relayed = tailed({ ...relayWorker, main: relative(built, `${here}/relay/${relayWorker.main}`) });
await Bun.write(`${built}/relay.jsonc`, JSON.stringify(relayed, null, 2));
const relayConfig = relative(here, `${built}/relay.jsonc`);
// The network's fallback server, a Worker of its own (`fallback/worker.ts`) with the image of the Container it starts
// (`fallback/image/`), only deployed: a local network's servers are its developer's own.
const fallbackWorker = (await import(`${here}/fallback/wrangler.jsonc`)).default;
const fallback = tailed({
  ...fallbackWorker,
  main: relative(built, `${here}/fallback/${fallbackWorker.main}`),
  containers: fallbackWorker.containers.map((container) => ({ ...container, images: { server: { dockerfile: relative(built, `${here}/fallback/${container.images.server.dockerfile}`) } } })),
});
// It's bundled without its container, whose image a dry run would build too, needing Docker; it's shipped with it.
const { containers: _, ...bundled } = fallback;
const exports = Object.fromEntries(Object.entries(fallback.exports).map(([name, { container: __, ...rest }]) => [name, rest]));
await Bun.write(`${built}/fallback.jsonc`, JSON.stringify({ ...bundled, exports }, null, 2));
const fallbackConfig = relative(here, `${built}/fallback.jsonc`);

const wrangler = (...args) => Bun.spawn(["bun", "x", "wrangler", ...args], { cwd: here, env: process.env, stdio: ["inherit", "inherit", "inherit"] }).exited;
// A part's D1 databases are made what they should be by their migrations (`migrations_dir`), as Wrangler applies
// them, never as the part answers a request: the local ones before `dev` starts, where it keeps them, and Cloudflare's
// as it's deployed (`deploy.js`).
const migrate = async (/** @type {{worker: any}} */ { worker }, /** @type {string} */ deployed, /** @type {string[]} */ where) => {
  for (const { binding, migrations_dir } of worker.d1_databases ?? []) {
    const failed = migrations_dir && (await wrangler("d1", "migrations", "apply", binding, "-c", deployed, ...where));
    if (failed) process.exit(failed);
  }
};
// Each Worker bundled as Wrangler bundles it as it deploys (`--dry-run --outdir`), in `<out>/workers/<its name>`, with a
// config that runs that bundle as it is, beside its assets and its D1 migrations.
const bundle = async (/** @type {string} */ out, /** @type {string} */ config, /** @type {any} */ worker, /** @type {string} */ kind, /** @type {string} */ from) => {
  const at = `${out}/workers/${worker.name}`;
  await $`bun x wrangler deploy --dry-run --outdir ${at}/bundle -c ${config}`.cwd(here).quiet();
  // Its modules, not the source map or the README Wrangler writes beside them, which says when it was built.
  for (const file of readdirSync(`${at}/bundle`)) if (/(\.map|README\.md)$/.test(file)) rmSync(`${at}/bundle/${file}`);
  const { build: _, ...rest } = worker;
  const shipped = { ...rest, main: `bundle/${basename(worker.main).replace(/\.[^.]+$/, ".js")}`, base_dir: "bundle", no_bundle: true, find_additional_modules: true };
  if (worker.assets) {
    if (kind !== "edge") cpSync(resolve(from, worker.assets.directory), `${at}/assets`, { recursive: true });
    shipped.assets = { ...worker.assets, directory: kind === "edge" ? "../../web" : "assets" };
  }
  // Its containers' image, as its build context, which `deploy.js` pushes to the account's registry and names.
  if (worker.containers) {
    const [{ images }] = worker.containers;
    cpSync(dirname(resolve(from, images.server.dockerfile)), `${at}/image`, { recursive: true });
    shipped.containers = worker.containers.map((container) => ({ ...container, images: { server: { dockerfile: "image/Dockerfile" } } }));
    shipped.exports = worker.exports;
  }
  const d1 = [];
  shipped.d1_databases = worker.d1_databases?.map((database) => {
    if (!database.migrations_dir) return database;
    d1.push(database.binding);
    cpSync(resolve(from, database.migrations_dir), `${at}/migrations/${database.binding}`, { recursive: true });
    return { ...database, migrations_dir: `migrations/${database.binding}` };
  });
  await Bun.write(`${at}/wrangler.jsonc`, JSON.stringify(shipped, null, 2));
  return { at, shipped, d1 };
};
// Each Worker, with its config as written here, what it is, and the folder it's built from: the tail parts first, since
// the rest name them as their tail consumers, then the relay, the other parts and the edge, and the fallback server,
// which is bound to the edge and the relay, when it's built to be deployed.
const each = workers.map(({ part, worker, tail }, at) => [partConfigs[at], tail ? worker : tailed(worker), tail ? "tail" : "part", part]);
const all = [...each.filter(([, , kind]) => kind === "tail"), [relayConfig, relayed, "relay", built], ...each.filter(([, , kind]) => kind === "part"), [edgeConfig, full, "edge", built]];
// A local network's edge runs its Workers as they're deployed, bundled as it starts, which takes a second or two
// beside its migrations, where `wrangler dev` bundling them itself kept esbuild watching their source, about 110 MB
// more. `--live` runs them from their source instead, which `wrangler dev` builds again as it's saved, for working on
// the edge itself.
if (what === "dev") {
  const live = rest.includes("--live");
  const args = rest.filter((arg) => arg !== "--live");
  const kept = args.indexOf("--persist-to");
  const migrated = (async () => {
    for (const [at, part] of workers.entries()) await migrate(part, partConfigs[at], ["--local", ...(kept >= 0 ? args.slice(kept, kept + 2) : [])]);
  })();
  const configs = live
    ? [edgeConfig, relayConfig, ...partConfigs]
    : (await Promise.all(all.map((worker) => bundle(built, ...worker)))).map(({ at }) => `${at}/wrangler.jsonc`).reverse();
  await migrated;
  process.exit(await wrangler("dev", ...configs.flatMap((config) => ["-c", config]), ...args));
}
// What's deployed is built from those, each tagged, and the order they're deployed in (`deploy.js`): a Worker after
// the ones it's bound to.
const out = what === "build" ? resolve(rest[0]) : `${built}/edge`;
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/workers`, { recursive: true });
cpSync(web, `${out}/web`, { recursive: true });
for (const file of ["deploy.js", "package.json", "bun.lock"]) cpSync(`${here}/${file}`, `${out}/${file}`);
const listed = [];
const ship = async (/** @type {string} */ config, /** @type {any} */ worker, /** @type {string} */ kind, /** @type {string} */ from) => {
  const { at, shipped, d1 } = await bundle(out, config, worker, kind, from);
  // It's tagged with a hash of its bundle and config, as the build Wrangler would upload, so a deploy that changes
  // nothing of it is told (the relay's, which ends every connection it holds, is skipped then).
  const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(shipped));
  for (const file of [...new Glob("**/*").scanSync(`${at}/bundle`)].sort()) hash.update(file).update(await Bun.file(`${at}/bundle/${file}`).bytes());
  // Its image is tagged by what it's built from, so it's built and pushed again only where that changed.
  let image;
  if (shipped.containers) {
    const built = new Bun.CryptoHasher("sha256");
    for (const file of [...new Glob("**/*").scanSync(`${at}/image`)].sort()) built.update(file).update(await Bun.file(`${at}/image/${file}`).bytes());
    image = built.digest("hex").slice(0, 24);
    hash.update(image);
  }
  listed.push({ name: worker.name, kind, tag: hash.digest("hex").slice(0, 24), d1, ...(image && { image }) });
  if (kind === "edge") {
    // On an account that has no edge yet it's deployed first without its bindings to the others or its address.
    const bindings = shipped.durable_objects.bindings.filter(({ script_name }) => !script_name);
    const { tail_consumers: __, ...bare } = shipped;
    await Bun.write(`${at}/bare.jsonc`, JSON.stringify({ ...bare, services: [], durable_objects: { ...shipped.durable_objects, bindings } }, null, 2));
  }
};
for (const worker of [...all, [fallbackConfig, fallback, "fallback", built]]) await ship(...worker);
await Bun.write(`${out}/workers.json`, JSON.stringify({ version, workers: listed }, null, 2));
if (what === "build") process.exit(0);

// Deployed from here, each Worker is given its secrets if it has any: a file `secrets` beside its `wrangler.jsonc`,
// which only it holds, such as the edge's keys to the bucket and an app's part's to an outside service, as a network's
// first deploy needs them. A build never has them.
if (existsSync(`${here}/secrets`)) cpSync(`${here}/secrets`, `${out}/workers/${edge.name}/secrets`);
if (existsSync(`${here}/relay/secrets`)) cpSync(`${here}/relay/secrets`, `${out}/workers/${relayWorker.name}/secrets`);
for (const { app, worker } of workers) if (existsSync(`${root}/apps/${app}/edge/secrets`)) cpSync(`${root}/apps/${app}/edge/secrets`, `${out}/workers/${worker.name}/secrets`);
await $`bun install --frozen-lockfile`.cwd(out).quiet();
process.exit(await Bun.spawn(["bun", "deploy.js", at.href, ...rest.slice(1)], { cwd: out, env: process.env, stdio: ["inherit", "inherit", "inherit"] }).exited);
