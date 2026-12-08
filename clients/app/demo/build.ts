// The demo's example apps as a server would build them (`core/edge/deploy/job/job.ts`): `bun demo/build.ts <examples> <out>`
// writes, for each app in `core/runtime/examples` the demo has, its page and what it loads under `<out>/<app>/client/`, and
// `<out>/apps.json`, each app's name, title, subtitle, category and icon, which `src/demo.rs` lists them by.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [examples, out] = process.argv.slice(2).map((path) => resolve(path)) as [string, string];
const ui = join(import.meta.dir, "../../../core/ui");
const check = join(import.meta.dir, "../../../core/runtime/check");
const run = (args: string[], cwd: string) => {
  const done = Bun.spawnSync([process.execPath, ...args], { cwd, stdout: "inherit", stderr: "inherit" });
  if (done.exitCode !== 0) process.exit(done.exitCode ?? 1);
};

rmSync(out, { recursive: true, force: true });
const apps = [];
for (const name of ["demo", "tasks", "contacts", "photos"]) {
  const app = join(examples, name);
  const made = join(out, "made", name);
  run([join(check, "page.ts"), app, made, name], check);
  run(["app.js", join(made, "client"), join(out, name, "client"), `core/runtime/examples/${name}/client`], ui);
  // The fields of its `defineApp`, which are all literals, and its first screen's category.
  const defined = readFileSync(join(app, "server/index.ts"), "utf8").split("defineApp(")[1]!;
  const field = (key: string) => defined.match(new RegExp(`\\b${key}: "([^"]*)"`))?.[1];
  const icon = readFileSync(join(app, "client/icon.svg"));
  const first = JSON.parse(Bun.spawnSync([process.execPath, join(check, "routes.ts"), app], { cwd: check, stderr: "inherit" }).stdout.toString()).find((route: { file: string }) => route.file === "index.tsx");
  apps.push({ name, title: field("title"), subtitle: field("subtitle"), category: first.category, icon: `data:image/svg+xml;base64,${icon.toString("base64")}` });
}
rmSync(join(out, "made"), { recursive: true });
writeFileSync(join(out, "apps.json"), JSON.stringify(apps));
