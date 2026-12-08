// An app's screens' page as the runtime builds it: `bun core/runtime/check/page.ts <app-dir> <source> <app>` writes into
// `<source>` the app's `client/` with a generated `app.tsx` (`<Router routes>` over a route table made from
// `client/routes/` as SolidStart's file routes are: a folder's layout route, `receipts.tsx` beside `receipts/`, draws its
// child) and `index.html`, and a `server/index.ts` whose exports call the app's tools (`ui`'s `call`), as what a screen
// imports of its server is. The runtime builds it with the UI library's builder (`core/ui/app.js`), and the screenshot
// tool does the same, so a screen is drawn as it's served.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";
import { routesOf } from "./routes.ts";

/** A file route without its extension: `receipts/[id]`, `receipts/index`. */
const stemOf = (file: string) => file.replace(/\.[^.]+$/, "");

/** Each exposed query and mutation of `server/index.ts`: its export and the name it's listed under. */
function toolsOf(app: string) {
  const file = join(app, "server", "index.ts");
  const { program } = parseSync(file, readFileSync(file, "utf8"));
  const tools: [string, string][] = [];
  for (const node of program.body) {
    const decl = node.type === "ExportNamedDeclaration" ? node.declaration : null;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations) {
      const call = d.init;
      if (call?.type !== "CallExpression" || !["query", "mutation"].includes(call.callee?.name)) continue;
      const field = (key: string) =>
        call.arguments[0]?.properties?.find((p: any) => (p.key?.name ?? p.key?.value) === key)?.value;
      if (field("internal")?.value === true) continue;
      tools.push([d.id.name, field("name")?.value ?? d.id.name]);
    }
  }
  return tools;
}

/** SolidStart's layouts: `receipts.tsx` beside a folder `receipts/` draws the routes in that folder, its children; a
 * route's layout is the longest such file its own is in the folder of. A folder with no file beside it is only a path,
 * and `index` files are screens, never layouts. The table of the routes under a layout (`under`, by its index), or at
 * the top, as source: `{ path, component, children }`. */
function table(stems: string[], under?: number): string {
  const layout = (i: number) => {
    const inside = stems.map((stem, j) => [stem, j] as const).filter(([stem, j]) => j !== i && stems[i]!.startsWith(`${stem}/`));
    return inside.sort((a, b) => b[0].length - a[0].length)[0]?.[1];
  };
  const rows = stems
    .map((stem, i) => [stem, i] as const)
    .filter(([, i]) => layout(i) === under)
    .map(([stem, i]) => {
      const path =
        under === undefined
          ? `/${stem.split("/").filter((part) => part !== "index").join("/")}`
          : stem.slice(stems[under]!.length + 1).split("/").filter((part) => part !== "index").join("/");
      const children = table(stems, i);
      return `{ path: ${JSON.stringify(path)}, component: R${i}${children === "[]" ? "" : `, children: ${children}`} }`;
    });
  return `[${rows.join(", ")}]`;
}

const [app, source, name] = process.argv.slice(2);
rmSync(source, { recursive: true, force: true });
mkdirSync(join(source, "server"), { recursive: true });
cpSync(join(app, "client"), join(source, "client"), { recursive: true });
// The app's own packages, which its screens import too.
if (existsSync(join(app, "node_modules"))) symlinkSync(join(app, "node_modules"), join(source, "node_modules"));
// The packages its screens import, which its client's package.json names, as a server installs them before it builds a page.
const manifest = join(source, "client/package.json");
if (existsSync(manifest) && Object.keys(JSON.parse(readFileSync(manifest, "utf8")).dependencies ?? {}).length) {
  const installed = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile", "--ignore-scripts"], { cwd: join(source, "client"), stderr: "inherit" });
  if (installed.exitCode !== 0) process.exit(1);
}
const stubs = toolsOf(app).map(
  ([id, tool]) =>
    `export const ${id} = async (args = {}) => { const text = await call(${JSON.stringify(`${name}_${tool}`)}, args); try { return JSON.parse(text) } catch { return text } }`,
);
writeFileSync(
  join(source, "server/index.ts"),
  `// Made by the runtime: a screen's call of its server is a call of its tool.\nimport { call } from "ui"\n${stubs.join("\n")}\n`,
);
const routes = routesOf(app);
// An app with no screens has no page of its own, only the modules its client/package.json exports.
if (routes.length === 0) process.exit(0);
const imports = routes.map((r, i) => `import R${i} from "./routes/${r.file}"`);
// Remix's `root.tsx`: a layout of every route, drawn once as the page goes from one to another.
const root = existsSync(join(app, "client/root.tsx"));
if (root) imports.push(`import Root from "./root.tsx"`);
const all = table(routes.map((r) => stemOf(r.file as string)));
writeFileSync(
  join(source, "client/app.tsx"),
  `// Made by the runtime from client/routes/.\nimport { render, Router } from "ui"\n${imports.join("\n")}\nconst routes = ${root ? `[{ path: "/", component: Root, children: ${all} }]` : all}\nrender(() => <Router routes={routes} />)\n`,
);
writeFileSync(join(source, "client/index.html"), '<!doctype html><script type="module" src="./app.tsx"></script>\n');
