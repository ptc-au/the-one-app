// The demo's apps as a server builds them (`core/edge/deploy/job/job.ts`): `bun demo/build.ts <out>` writes, for each app
// the demo has (Home Screen and the examples in `core/runtime/examples`), `<out>/<app>/server/index.js` (its server,
// bundled), `build.json` (its screens), `icon.svg` and `client/` (its page, built), which `core/runtime/src/demo.rs` runs.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(process.argv[2]!);
const root = join(import.meta.dir, "../../..");
const ui = join(root, "core/ui");
const check = join(root, "core/runtime/check");
const bundle = join(root, "core/runtime/bundle");
const run = (command: string[], cwd: string, capture = false) => {
  const done = Bun.spawnSync(command, { cwd, stdout: capture ? "pipe" : "inherit", stderr: "inherit" });
  if (done.exitCode !== 0) process.exit(done.exitCode ?? 1);
  return capture ? done.stdout.toString() : "";
};

const apps: Record<string, string> = {
  "home-screen": join(root, "apps/home-screen"),
  visits: join(root, "core/runtime/examples/visits"),
  directory: join(root, "core/runtime/examples/directory"),
  photos: join(root, "core/runtime/examples/photos"),
  demo: join(root, "core/runtime/examples/demo"),
};

run([process.execPath, "install", "--frozen-lockfile"], bundle);
rmSync(out, { recursive: true, force: true });
for (const [name, app] of Object.entries(apps)) {
  if (existsSync(join(app, "package.json"))) run([process.execPath, "install", "--frozen-lockfile", "--production", "--ignore-scripts"], app);
  const built = join(out, name);
  mkdirSync(join(built, "server"), { recursive: true });
  run([join(bundle, "node_modules/.bin/esbuild"), join(app, "server/index.ts"), "--bundle", "--format=esm", "--platform=neutral", "--main-fields=module,main", "--external:one", "--log-level=warning", "--legal-comments=none", `--outfile=${join(built, "server/index.js")}`], root);
  const routes = JSON.parse(run([process.execPath, join(check, "routes.ts"), app], check, true));
  writeFileSync(join(built, "build.json"), JSON.stringify({ routes }));
  // Its icon, where its server's `defineApp` says: a literal.
  const icon = readFileSync(join(app, "server/index.ts"), "utf8").split("defineApp(")[1]!.match(/\bicon: "([^"]*)"/)![1]!;
  cpSync(join(app, icon), join(built, "icon.svg"));
  const made = join(out, "made", name);
  run([process.execPath, join(check, "page.ts"), app, made, name], check);
  run([process.execPath, "app.js", join(made, "client"), join(built, "client"), `${app.slice(root.length + 1)}/client`], ui);
}
rmSync(join(out, "made"), { recursive: true });
