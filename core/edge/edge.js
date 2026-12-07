// Runs a network's edge on this machine, with nothing deployed, builds it to be deployed, or deploys it to Cloudflare:
//
//     bun edge.js dev [--live] [what `wrangler dev` takes]
//     bun edge.js pages [--port <port>]
//     bun edge.js build <folder>
//     bun edge.js deploy https://<the network's address> [--allow-downgrade]
//
// `pages` builds again, in place, the pages a local network's edge (`dev`, on that port) is serving: the web client's files and
// page, and each app's edge function's own pages (`files/`), which `wrangler dev` serves as they change on disk. What
// isn't a page, a Worker's code or the renderer's WebAssembly, is built as `dev` starts, and so is the UI library.
//
// A build is the edge as `deployer/deploy.ts` deploys it, with nothing of the repo: each Worker bundled, as Wrangler bundles
// it, and the web client's files. `tooling/release` ships it in `server-code`, so each server has the edge of the
// build it runs, and the network's update has one deploy it once the servers are on that build
// (`updater/updater.ts`). `deploy` builds it and deploys it, as a network's first edge is deployed.
//
// Deployed with the network's address, the edge answers there: Cloudflare attaches that name to it, making its DNS
// record and certificate, as the name is on a zone of the account it's deployed to.
//
// That's the edge's Worker (`wrangler.jsonc`, `edge.ts`), with the web client's files (`clients/web`) as its assets,
// the network's Cloudflare server's (`server/`), and each part: an ordinary Worker in a folder of `core/edge` (`sign-in`, `software-update`, `notifications`,
// `telemetry`), or in the folder `edge` of an app (`apps/<name>/edge`), with a `wrangler.jsonc` and a `package.json` that names the first part of each path it
// answers (`"paths": ["mcp"]`). The edge's list of them is made here. A part is built in `target/edge-dev-<port>/<name>`
// or `target/edge-deploy/<name>`, a copy as deep in the repo as the folder it's of, so nothing that building leaves behind
// is among its app's files, and what it reaches in the repo by a path from itself it still reaches. A deploy never
// rewrites what a local network's edge runs from. It's given three bindings to the edge beside its own:
//
// - `OWN` writes and removes blobs of its app's own artifact for the network, where its app's servers read.
// - `NETWORK` says who the network's servers are, and whether a key is one of the network's own, passes a call to one
//   of them and gives its answer, tells them something, and says who's here.
//
// A part whose `package.json` names `"bindings": { "SANDBOXES": "Sandboxes" }` has the edge bound to the entrypoint
// each names, as `SANDBOXES`, for what only the edge's own Workers ask of it.
//
// A part whose `package.json` says `"who": true` is the one that signs people in: its Worker exports an entrypoint
// `Who`, which the network's MCP endpoint asks who a request is from (`mcp/mcp.ts`), as every other part may, bound
// as `WHO`, to answer only whoever's signed in to the network. One part at most says so.
//
// A part whose `package.json` says `"logpush": true` is where Cloudflare's Logpush says what the other Workers did: the
// edge and every other part are set to be logged, which `deployer/deploy.ts`'s job sends to it at its path, so it hears what each
// did. A Tail Worker did as well, billed as a request for each invocation of every Worker.
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { $, Glob } from "bun";
import { RELEASES } from "./updater/releases.ts";

const here = import.meta.dir;
const root = resolve(here, "../..");
const [what, ...rest] = process.argv.slice(2);
if (!["dev", "pages", "build", "deploy"].includes(what)) throw new Error("bun edge.js dev, bun edge.js pages, bun edge.js build <folder>, or bun edge.js deploy https://<address>");
if (what === "build" && !rest[0]) throw new Error("bun edge.js build <folder>: a build is made in a folder");
if (what === "deploy" && !rest[0]) throw new Error("bun edge.js deploy https://<address>: a deploy is to a network, by its address");
const at = what === "deploy" ? new URL(rest[0]) : null;
if (at && (at.protocol !== "https:" || at.pathname !== "/")) throw new Error("A network's address is https://<name>, with no path");
/** This machine's repo of the network at `at`: a checkout in the home folder (a worktree's `.git` is a file) whose main says its address, or `null`. */
async function networkRepo(/** @type {URL} */ at) {
  for (const entry of readdirSync(homedir(), { withFileTypes: true })) {
    const repo = join(homedir(), entry.name);
    if (!entry.isDirectory() || !statSync(join(repo, ".git"), { throwIfNoEntry: false })?.isDirectory()) continue;
    if ((await $`git -C ${repo} show origin/main:app/address`.quiet().nothrow()).text().trim() === at.origin) return repo;
  }
  return null;
}
const repo = at && (await networkRepo(at));
// A network's edge deploys itself, one deploy at a time, as its update says after each server release
// (`updater/rules.ts`, `deployer/`): one by hand beside its own rolled one back over the other (both networks, 3 Dec).
// So a deploy by hand, as a network's first is, is refused while the edge's own is under way, which this machine's client of it says (`one builds`).
if (repo) {
  // This machine's client of it: a folder in ~/.local/share, or a `client` folder in a home folder, whose `network` file has its address.
  const home = [".local/share/*/network", "*/client/network"]
    .flatMap((pattern) => [...new Glob(pattern).scanSync({ cwd: homedir(), dot: true })])
    .map((file) => join(homedir(), dirname(file)))
    .find((folder) => JSON.parse(readFileSync(join(folder, "network"), "utf8")).address === at.origin);
  const builds = home ? await $`one builds`.env({ ...process.env, ONE_HOME: home }).quiet().nothrow() : null;
  const deploying = builds?.exitCode === 0 ? JSON.parse(builds.text()).edge_update : null;
  if (deploying?.status === "deploying")
    throw new Error(`${at.host}'s edge is deploying ${deploying.build} itself until ${new Date(deploying.until).toISOString()}, so nothing was deployed: deploy once it's ended`);
}
// Each network's edge is in its own Cloudflare account, which only its own token reaches: `CLOUDFLARE_API_TOKEN`
// resolved from that network's repo `.env.schema` via `varlock`, or set in the environment.
if (at && !process.env.CLOUDFLARE_API_TOKEN) {
  if (!repo) throw new Error(`No Cloudflare token for ${at.hostname}: set CLOUDFLARE_API_TOKEN, or keep that network's repo with a .env.schema`);
  let schemaPath = `${repo}/.env.schema`;
  let tmpSchema = null;
  if (!existsSync(schemaPath)) {
    const fromGit = await $`git -C ${repo} show origin/main:.env.schema`.quiet().nothrow();
    if (fromGit.exitCode !== 0) throw new Error(`No Cloudflare token for ${at.hostname}: no .env.schema in ${repo} or origin/main`);
    tmpSchema = `${tmpdir()}/edge-schema-${process.pid}.env.schema`;
    await Bun.write(tmpSchema, fromGit.text());
    schemaPath = tmpSchema;
  }
  try {
    const res = await $`varlock printenv --path ${schemaPath} CLOUDFLARE_API_TOKEN`.quiet().nothrow();
    if (res.exitCode !== 0) throw new Error(`No Cloudflare token for ${at.hostname}: \`varlock printenv --path ${schemaPath} CLOUDFLARE_API_TOKEN\` failed (${res.stderr.toString().trim()})`);
    process.env.CLOUDFLARE_API_TOKEN = res.text().trim();
  } finally {
    if (tmpSchema) rmSync(tmpSchema, { force: true });
  }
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
// answers with the network's own (`core/edge/sign-in/worker.ts`), and XState's UMD build sets its global as a classic script does, which the page's modules read (`XState`), rather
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
// Code mode's interpreter, bundled as the module `mcp/codemode.ts` loads as a Dynamic Worker, built here so a deploy never ships whatever was left on disk.
if (what !== "pages") await $`bun install --frozen-lockfile && bun run build`.cwd(`${here}/codemode`).quiet();
// Built here, so a deploy never ships whatever build of the UI library was left on disk.
if (what !== "pages") {
  await $`bun install --frozen-lockfile && bun build.js`.cwd(`${root}/core/ui`).quiet();
  if (what === "dev") symlinkSync(`${root}/core/ui/dist/client`, `${web}/ui/client`);
  else cpSync(`${root}/core/ui/dist/client`, `${web}/ui/client`, { recursive: true });
  // The UI library's skills (`ui`, and Solid's and `design` beneath it), which the network's skills include (`deploy/deploy.ts`).
  const skills = {};
  for (const file of new Glob("{SKILL.md,skills/**/*}").scanSync({ cwd: `${root}/core/ui/dist`, onlyFiles: true })) skills[file] = await Bun.file(`${root}/core/ui/dist/${file}`).text();
  await Bun.write(`${web}/ui/skills.json`, JSON.stringify(skills));
  // The renderer's frame, with the renderer built for it as WebAssembly.
  await $`bun build.js ${web}/renderer ${web}/ui/client`.cwd(`${root}/clients/web/renderer`).quiet();
  // What an app is built with (`deploy/job/job.ts`): the bundler, the route lister and the UI library's builder, with the step that
  // runs them. `/deploy-tools.tgz` is what the CLI builds an app with on the machine of whoever deploys it, and the network's build
  // sandbox with where there's none; both install the packages of each folder that has a `package.json`.
  const tools = `${built}/tools`;
  rmSync(tools, { recursive: true, force: true });
  const beside = (/** @type {string} */ from, /** @type {string} */ to) => cpSync(`${root}/${from}`, `${tools}/${to}`, { recursive: true, filter: (file) => basename(file) !== "node_modules" });
  beside("core/runtime/bundle", "v8/bundle");
  beside("core/runtime/check", "v8/check");
  beside("core/ui/dist/build", "ui/build");
  beside("core/edge/deploy/job", "job");
  await $`tar -czf ${web}/deploy-tools.tgz -C ${tools} .`;
  // The core's apps at this commit, built here for the network to list when it takes this edge (`Deploy.alarm`): a release's run
  // is a machine with everything, which the network's sandbox is only the fallback for. A local network's edge has none.
  if (what !== "dev") {
    await Promise.all(["v8/bundle", "v8/check", "ui/build", "job"].map((dir) => $`bun install --frozen-lockfile --production`.cwd(`${tools}/${dir}`).quiet()));
    const commit = (await $`git -C ${root} rev-parse HEAD`.text()).trim();
    const work = `${built}/core-apps`;
    rmSync(work, { recursive: true, force: true });
    const names = readdirSync(`${root}/apps`, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    /** @type {Record<string, unknown>} */
    const apps = {};
    const step = async (/** @type {string} */ name, /** @type {string} */ kind, /** @type {unknown} */ job) => {
      const folder = `${work}/${name}`;
      await Bun.write(`${folder}/job.json`, JSON.stringify(job));
      await $`bun ${tools}/job/job.ts ${kind} ${folder}`.quiet();
      const done = await Bun.file(`${folder}/done.json`).json();
      if (done.error !== undefined) throw new Error(`${name} didn't ${kind}: ${done.error}`);
      return folder;
    };
    const build = async (/** @type {string} */ name) => {
      const from = { source: "https://github.com/ptc-au/the-one-app", ref: null, commit, path: `apps/${name}` };
      const folder = await step(name, "fetch", { name, from, trusted: true, local: root, others: [] });
      apps[name] = (await Bun.file(`${folder}/from.json`).json()).from;
      await step(name, "build", { name, code: commit });
      for (const file of ["source.zip", "build.zip"]) cpSync(`${folder}/${file}`, `${web}/core-apps/${name}/${file}`);
    };
    // A few at once: each is a bundle and a page's build.
    for (let at = 0; at < names.length; at += 4) await Promise.all(names.slice(at, at + 4).map(build));
    await Bun.write(`${web}/core-apps/index.json`, JSON.stringify({ commit, apps }));
  }
}
// The app's own page, as its window has it, at `/page/`, which the app keeps and loads from its next start if it's
// newer than its own and it runs on it (`clients/app/src/page.rs`), with what's said of it in `update.json`: its
// version, the lowest build of the app it runs on (`clients/app/page/update.json`), and each file's SHA-256; and the
// same of the UI library at `/ui/client/`, which the app's own pages draw with, kept with the page (`ui`, each file
// but its source maps and licence, by its path under `/ui/`), with the lowest runtime version its tables need
// (`runtime`, their `v`), so a change to it is this deploy's, not a new build of the app's. As
// Tauri's updater and Sparkle do, the app takes it only with the platform's Ed25519 signature of `update.json`, whose
// public half it has built in, so neither whoever runs the network's edge nor anything in front of it can give the app
// a page of their own (`update.signed.json` has both). PAGE_SIGNING_KEY is its private half, a PKCS#8 DER in base64 (resolved
// from `.env.schema` via `varlock` when unset); without a key a build or deploy refuses, as an unsigned page is one
// apps refuse. A local network's edge signs with a key made as it starts, whose public half no app has, so no app
// takes its page.
const version = (await $`sh ${root}/tooling/version`.text()).trim();
{
  const files = {};
  for (const file of pageFiles) {
    cpSync(`${app}/${file}`, `${web}/page/${basename(file)}`);
    files[basename(file)] = new Bun.CryptoHasher("sha256").update(await Bun.file(`${app}/${file}`).bytes()).digest("hex");
  }
  const ui = {};
  // Not the copies the renderer's frame loads, named by what's in them (`library.json`, clients/web/renderer/build.js).
  const copies = new Set((await Bun.file(`${web}/renderer/library.json`).json()).map((file) => file.slice("/ui/".length)));
  for (const file of new Glob("client/**/*").scanSync({ cwd: `${web}/ui`, followSymlinks: true })) {
    if (file.endsWith(".map") || file.endsWith(".txt") || copies.has(file)) continue;
    ui[file] = new Bun.CryptoHasher("sha256").update(await Bun.file(`${web}/ui/${file}`).bytes()).digest("hex");
  }
  const runtime = Math.max(...(await Promise.all(["tokens", "styles"].map((table) => Bun.file(`${web}/ui/client/${table}.json`).json()))).map((table) => table.v));
  const update = { version, ...(await Bun.file(`${app}/page/update.json`).json()), runtime, files, ui };
  const said = Buffer.from(JSON.stringify(update));
  const key = dev && !process.env.PAGE_SIGNING_KEY
    ? generateKeyPairSync("ed25519").privateKey
    : createPrivateKey({ key: Buffer.from(process.env.PAGE_SIGNING_KEY || (await $`varlock printenv --path ${root} PAGE_SIGNING_KEY`.text()).trim(), "base64"), format: "der", type: "pkcs8" });
  const signature = sign(null, said, key).toString("base64");
  // Both in one file, as one request gets one build's file whole (Workers static assets: https://developers.cloudflare.com/workers/static-assets/): the app
  // asking for the two as two files (`update.json` of the new build, its signature of the old) refused it.
  await Bun.write(`${web}/page/update.signed.json`, JSON.stringify({ update: said.toString(), signature }));
}

const edge = (await import(`${here}/wrangler.jsonc`)).default;
const paths = { ...PIECES };
const parts = {};
const workers = [];
let who = null;
/** What the edge is bound to beside each part: an entrypoint of a part, by the binding's name. */
const entrypoints = [];
// The platform's own parts are these folders of `core/edge` (the deployer, beside them, is deployed on its own), and an app's is its `edge` folder. Each is three levels below the repo's root, as its copy is.
const sources = [
  ...["sign-in", "software-update", "notifications", "telemetry"].map((app) => ({ app, from: `${here}/${app}` })),
  ...[...new Glob("*/edge/wrangler.jsonc").scanSync(`${root}/apps`)].map((config) => ({ app: dirname(dirname(config)), from: `${root}/apps/${dirname(config)}` })),
];
for (const { app, from } of sources) {
  const part = `${built}/${app}`;
  // A running edge has each part's config as it wrote it (`--live`), which `pages` leaves as it is.
  cpSync(from, part, { recursive: true, filter: (file) => what !== "pages" || basename(file) !== "wrangler.jsonc" });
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
  for (const [name, entrypoint] of Object.entries(about.bindings ?? {})) entrypoints.push({ binding: name, service: worker.name, entrypoint });
  if (about.who) {
    if (who) throw new Error(`${app} says who a request is from, which ${who.app} says already`);
    who = { app, binding: "WHO", service: worker.name, entrypoint: "Who" };
  }
  // A local network is one being built, which its parts know from this alone, never from what a server says: there a
  // server acts as whoever a client says, and signing in asks no passkey (`core/edge/sign-in/auth.ts`).
  if (what === "dev") worker.vars = { ...worker.vars, BUILDING: true };
  worker.services = [
    ...(worker.services ?? []),
    { binding: "OWN", service: edge.name, entrypoint: "Own", props: { app } },
    { binding: "NETWORK", service: edge.name, entrypoint: "Network" },
  ];
  workers.push({ app, binding, part, worker, logpush: about.logpush === true });
}
if (what === "pages") process.exit(0);
for (const { app, worker } of workers) {
  if (who && app !== who.app) worker.services.push({ binding: "WHO", service: who.service, entrypoint: who.entrypoint });
}
const logged = (worker) => (workers.some(({ logpush }) => logpush) ? { ...worker, logpush: true } : worker);
// The one that says who a request is from first, since the rest name it.
for (const { part, worker, logpush } of workers.sort((a, b) => (b.app === who?.app) - (a.app === who?.app))) {
  await Bun.write(`${part}/wrangler.jsonc`, JSON.stringify(logpush ? worker : logged(worker), null, 2));
}

// The edge, with the web client's files as its assets, which are sent without the Worker but for the paths it answers,
// the renderer's files, which it sends as they're kept compressed, and the client's pages, which it names as the
// network is (`web/web.ts`); its build, which it says to the servers it passes calls to (`origin.ts`); and which part
// answers which path, and the part that says who a request is from, bound.
const own = {
  ...edge,
  main: relative(built, `${here}/${edge.main}`),
  assets: { directory: "web", binding: "ASSETS", run_worker_first: [...Object.keys(paths).flatMap((path) => [`/${path}`, `/${path}/*`]), "/renderer/*", "/", "/unsupported"] },
  vars: { VERSION: version, PARTS: parts, ...(what === "dev" ? { BUILDING: true } : {}) },
};
const full = logged({
  ...own,
  services: [
    ...workers.map(({ binding, worker }) => ({ binding, service: worker.name })),
    ...(who ? [who] : []).map(({ binding, service, entrypoint }) => ({ binding, service, entrypoint })),
    ...entrypoints,
  ],
});
await Bun.write(`${built}/edge.jsonc`, JSON.stringify(full, null, 2));
const edgeConfig = relative(here, `${built}/edge.jsonc`);
const partConfigs = workers.map(({ part }) => relative(here, `${part}/wrangler.jsonc`));
// The network's deployer (`deployer/`), which the edge deploys itself from, only deployed.
const deployerWorker = (await import(`${here}/deployer/wrangler.jsonc`)).default;
const deployer = logged({ ...deployerWorker, main: relative(built, `${here}/deployer/${deployerWorker.main}`) });
await Bun.write(`${built}/deployer.jsonc`, JSON.stringify(deployer, null, 2));
const deployerConfig = relative(here, `${built}/deployer.jsonc`);

const wrangler = (...args) => Bun.spawn(["bun", "x", "wrangler", ...args], { cwd: here, env: process.env, stdio: ["inherit", "inherit", "inherit"] }).exited;
// Each Worker bundled as Wrangler bundles it as it deploys (`--dry-run --outdir`), in `<out>/workers/<its name>`, with a
// config that runs that bundle as it is, beside its assets.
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
  // Its sandboxes' images, which its package says by class and folder (`containers`) and `tooling/publish-images`
  // publishes: named as published, for the deploy to copy to the account's registry. A local network has none.
  const images = existsSync(`${from}/package.json`) ? (await Bun.file(`${from}/package.json`).json()).containers : undefined;
  if (images && what !== "dev") shipped.containers = await Promise.all(Object.entries(images).map(async ([class_name, folder]) => ({ name: folder, class_name, image: await Bun.file(`${from}/${folder}/published.json`).json() })));
  // What each image is, by its hash, as a variable: a sandbox a part names by its image starts anew when the image is another,
  // as Cloudflare replaces no running container's (`apps/containers/edge/worker.ts`).
  if (shipped.containers) shipped.vars = { ...shipped.vars, IMAGES: Object.fromEntries(shipped.containers.map(({ class_name, image }) => [class_name, image.hash.slice(0, 16)])) };
  await Bun.write(`${at}/wrangler.jsonc`, JSON.stringify(shipped, null, 2));
  return { at, shipped };
};
// Each Worker, with its config as written here, what it is, and the folder it's built from: the parts, then the edge,
// and the Cloudflare server, which is bound to the edge, when it's built to be deployed.
const each = workers.map(({ part, worker, logpush }, at) => [partConfigs[at], logpush ? worker : logged(worker), logpush ? "logpush" : "part", part]);
const all = [...each, [edgeConfig, full, "edge", built]];
// A local network's edge runs its Workers as they're deployed, bundled as it starts, which takes a second or two
// beside its migrations, where `wrangler dev` bundling them itself kept esbuild watching their source, about 110 MB
// more. `--live` runs them from their source instead, which `wrangler dev` builds again as it's saved, for working on
// the edge itself.
if (what === "dev") {
  const live = rest.includes("--live");
  const args = rest.filter((arg) => arg !== "--live");
  const configs = live
    ? [edgeConfig, ...partConfigs]
    : (await Promise.all(all.map((worker) => bundle(built, ...worker)))).map(({ at }) => `${at}/wrangler.jsonc`).reverse();
  process.exit(await wrangler("dev", ...configs.flatMap((config) => ["-c", config]), ...args));
}
// What's deployed is built from those, each tagged, and the order they're deployed in (`deployer/deploy.ts`): a Worker after
// the ones it's bound to.
const out = what === "build" ? resolve(rest[0]) : `${built}/edge`;
rmSync(out, { recursive: true, force: true });
mkdirSync(`${out}/workers`, { recursive: true });
cpSync(web, `${out}/web`, { recursive: true });
// Its deploy, bundled to run where it's unpacked (`edge.js deploy`).
const bundled = await Bun.build({ entrypoints: [`${here}/deploy.js`], target: "bun", outdir: out, naming: "deploy.js" });
if (!bundled.success) throw new AggregateError(bundled.logs, "The deploy didn't bundle");
const listed = [];
const ship = async (/** @type {string} */ config, /** @type {any} */ worker, /** @type {string} */ kind, /** @type {string} */ from) => {
  const { at, shipped } = await bundle(out, config, worker, kind, from);
  // It's tagged with a hash of its bundle and config, as the build Wrangler would upload, so a deploy leaves a Worker
  // it changes nothing of as it is.
  const hash = new Bun.CryptoHasher("sha256").update(JSON.stringify(shipped));
  for (const file of [...new Glob("**/*").scanSync(`${at}/bundle`)].sort()) hash.update(file).update(await Bun.file(`${at}/bundle/${file}`).bytes());
  listed.push({ name: worker.name, kind, tag: hash.digest("hex").slice(0, 24), containers: Boolean(shipped.containers) });
};
for (const worker of [...all, [deployerConfig, deployer, "deployer", built]]) await ship(...worker);
await Bun.write(`${out}/workers.json`, JSON.stringify({ version, releases: RELEASES, workers: listed }, null, 2));
if (what === "build") process.exit(0);

// Deployed from here, each Worker is given its secrets if it has any: a file `secrets` beside its `wrangler.jsonc`,
// which only it holds, such as the edge's keys to the bucket and an app's part's to an outside service, as a network's
// first deploy needs them. A build never has them.
if (existsSync(`${here}/secrets`)) cpSync(`${here}/secrets`, `${out}/workers/${edge.name}/secrets`);
for (const { app, worker } of workers) {
  const secrets = `${sources.find((source) => source.app === app).from}/secrets`;
  if (existsSync(secrets)) cpSync(secrets, `${out}/workers/${worker.name}/secrets`);
}
process.exit(await Bun.spawn(["bun", "deploy.js", at.href, ...rest.slice(1)], { cwd: out, env: process.env, stdio: ["inherit", "inherit", "inherit"] }).exited);
