// An app's deploy check on the V8 runtime: `bun core/runtime/check/check.ts <app-dir> [--untrusted]`.
// Strict tsgo checks what the types say (descriptions, no Node or Deno APIs); the rules here
// are what types can't say.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";

export interface Finding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

interface ParsedFile {
  readonly abs: string;
  readonly rel: string;
  readonly code: string;
  readonly program: any;
}

const TOOLS = ["query", "mutation"];
/** The bindings only a device gives, where a function runs by its bindings (`DeviceBinding` in `one.d.ts`). */
const DEVICE_BINDINGS = ["INSPECTOR", "CHROME", "DESKTOP", "ACCESSIBILITY", "SHELL", "FILES", "MCP", "DEVICE"];
const FUNCTIONS = [...TOOLS, "schedule", "onEvent", "onHook", "webhook"];

function lineAt(code: string, offset: number): number {
  return code.slice(0, offset).split("\n").length;
}

function walk(node: any, visit: (node: any) => void): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) walk(item, visit);
    else if (value && typeof value === "object") walk(value, visit);
  }
}

function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true })
    .map(String)
    .filter((rel) => /\.tsx?$/.test(rel) && !rel.endsWith(".d.ts") && !rel.split(sep).includes("node_modules"))
    .map((rel) => join(root, rel))
    .sort();
}

function prop(obj: any, name: string): any {
  return obj?.type === "ObjectExpression"
    ? obj.properties?.find((p: any) => p.type === "Property" && (p.key?.name ?? p.key?.value) === name)?.value
    : undefined;
}

function str(node: any): string | null {
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : null;
}

function callee(node: any): string | null {
  return node?.type === "CallExpression" && node.callee?.type === "Identifier" ? node.callee.name : null;
}

/** `permissions` covers `needed`: exactly, `app:<app>` for any of its tools, or `fetch:*`. */
function covers(permissions: readonly string[], needed: string): boolean {
  return (
    permissions.includes(needed) ||
    (needed.startsWith("app:") && permissions.includes(needed.split(":").slice(0, 2).join(":"))) ||
    (needed.startsWith("fetch:") && permissions.includes("fetch:*"))
  );
}

export function lintApp(appDir: string, options: { readonly untrusted?: boolean } = {}): Finding[] {
  const root = resolve(appDir);
  const serverDir = join(root, "server");
  const routesDir = join(root, "client", "routes");
  const findings: Finding[] = [];
  const parse = (abs: string): ParsedFile => {
    const code = readFileSync(abs, "utf8");
    const rel = relative(root, abs);
    const result = parseSync(abs, code);
    for (const err of result.errors) findings.push({ file: rel, line: 1, rule: "parse", message: err.message });
    return { abs, rel, code, program: result.program };
  };
  const server = files(serverDir).map(parse);
  const client = files(join(root, "client")).map(parse);

  // module-state: a module's top level is shared by every call an isolate runs, which replay can't see.
  const exposed = new Map<string, Set<string>>();
  const tools = new Set<string>();
  for (const file of server) {
    const names = new Set<string>();
    exposed.set(file.abs, names);
    for (const stmt of file.program.body) {
      const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
      if (decl?.type !== "VariableDeclaration") continue;
      for (const d of decl.declarations) {
        const at = { file: file.rel, line: lineAt(file.code, d.start), rule: "module-state" };
        if (decl.kind !== "const") findings.push({ ...at, message: `top-level \`${decl.kind}\` is state every call shares: keep it in env.DB` });
        const kind = callee(d.init);
        if (stmt.type === "ExportNamedDeclaration" && kind && TOOLS.includes(kind) && prop(d.init.arguments[0], "internal")?.value !== true) {
          names.add(d.id.name);
          tools.add(str(prop(d.init.arguments[0], "name")) ?? d.id.name);
          // tool-returns: an exposed tool says what it answers, its MCP outputSchema, which its answers are checked against.
          if (!prop(d.init.arguments[0], "returns")) {
            findings.push({ file: file.rel, line: lineAt(file.code, d.start), rule: "tool-returns", message: `\`${d.id.name}\` is an MCP tool: say what it answers with \`returns\`` });
          }
        }
      }
    }
    if (options.untrusted) untrusted(file, findings);
  }

  for (const file of client) {
    // route-description: every route is an MCP Apps tool.
    if (file.abs.startsWith(routesDir + sep) && !/export const description = ["'`]./.test(file.code)) {
      findings.push({ file: file.rel, line: 1, rule: "route-description", message: "a route is an MCP Apps tool: `export const description = \"...\"`" });
    }
    // route-tool: the tool a route is the screen of is one of the app's own.
    const shows = /export const tool = ["']([^"']+)["']/.exec(file.code)?.[1];
    if (file.abs.startsWith(routesDir + sep) && shows && !tools.has(shows)) {
      findings.push({ file: file.rel, line: lineAt(file.code, file.code.indexOf("export const tool")), rule: "route-tool", message: `\`${shows}\` isn't an exposed query or mutation of this app` });
    }
    // screen-calls-exposed: what a screen calls, an agent can call too.
    for (const stmt of file.program.body) {
      if (stmt.type !== "ImportDeclaration" || stmt.importKind === "type" || !stmt.source.value.startsWith(".")) continue;
      const target = resolve(dirname(file.abs), stmt.source.value);
      if (!target.startsWith(serverDir + sep)) continue;
      for (const spec of stmt.specifiers) {
        if (spec.type !== "ImportSpecifier" || spec.importKind === "type") continue;
        const name = spec.imported.name ?? spec.imported.value;
        if (!exposed.get(target)?.has(name)) {
          findings.push({ file: file.rel, line: lineAt(file.code, spec.start), rule: "screen-calls-exposed", message: `\`${name}\` isn't an exposed query or mutation: what a screen calls must be one` });
        }
      }
    }
  }
  return findings;
}

/** untrusted-permissions: an untrusted app runs on servers only and reaches only what its `permissions` declare. */
function untrusted(file: ParsedFile, findings: Finding[]): void {
  walk(file.program, (node) => {
    const kind = callee(node);
    if (!kind || !FUNCTIONS.includes(kind)) return;
    const def = node.arguments[0];
    const permissions: string[] = (prop(def, "permissions")?.elements ?? []).map(str).filter(Boolean);
    const handler = prop(def, "handler");
    const env = handler?.params?.[kind === "schedule" ? 0 : 1]?.name;
    const refuse = (at: any, message: string) =>
      findings.push({ file: file.rel, line: lineAt(file.code, at.start), rule: "untrusted-permissions", message });
    if (!env || !handler.body) return;
    walk(handler.body, (inner) => {
      if (inner.type === "MemberExpression" && inner.object?.name === env) {
        const binding = inner.property?.name;
        if (binding === "PROGRAM" || binding === "DEVICES") refuse(inner, `an untrusted app can't use \`env.${binding}\``);
        if (DEVICE_BINDINGS.includes(binding)) refuse(inner, `an untrusted app runs on servers only, and \`env.${binding}\` is a device's`);
        if (binding === "AI" && !covers(permissions, "ai")) refuse(inner, 'uses `env.AI` without `"ai"` in `permissions`');
        if (binding === "NOTIFY" && !covers(permissions, "notify")) refuse(inner, 'uses `env.NOTIFY` without `"notify"` in `permissions`');
      }
      if (inner.type !== "CallExpression") return;
      const c = inner.callee;
      if (c?.type === "MemberExpression" && c.property?.name === "call" && c.object?.property?.name === "APPS" && c.object.object?.name === env) {
        const [app, tool] = inner.arguments.map(str);
        const needed = tool ? `app:${app}:${tool}` : `app:${app}`;
        if (!app || !covers(permissions, needed)) refuse(inner, `calls \`${app ?? "?"}_${tool ?? "?"}\` without \`"${needed}"\` in \`permissions\``);
      }
      if (c?.type === "MemberExpression" && c.property?.name === "FETCH" && c.object?.name === env) {
        const vault = str(prop(inner.arguments[1], "vault"));
        let needed = "fetch:*";
        try {
          needed = vault ? `vault:${vault}` : `fetch:${new URL(str(inner.arguments[0]) ?? "").host}`;
        } catch {}
        if (!covers(permissions, needed)) refuse(inner, `fetches without \`"${needed}"\` in \`permissions\``);
      }
    });
  });
}

/** strict-tsgo: the app's server and screens against `one` and the UI library's page types. */
export function typecheckApp(appDir: string): string[] {
  const here = dirname(import.meta.path);
  const ui = resolve(here, "../../ui");
  const tsgo = join(here, "node_modules", ".bin", "tsc");
  if (!existsSync(tsgo)) return [`no tsgo at ${tsgo}: run \`bun install\` in core/runtime/check`];
  if (!existsSync(join(ui, "node_modules", "solid-js"))) return [`no solid-js in ${ui}: run \`bun install\` in core/ui`];
  const root = resolve(appDir);
  const base = JSON.parse(readFileSync(join(here, "tsconfig.app.json"), "utf8"));
  const work = mkdtempSync(join(tmpdir(), "one-check-"));
  const tsconfig = join(work, "tsconfig.json");
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        ...base.compilerOptions,
        paths: {
          one: [resolve(here, "../types/one.d.ts")],
          // Images is a library app: other apps import its raster code (apps/images/SKILL.md).
          images: [resolve(here, "../../../apps/images/server/index.ts")],
          ui: [join(ui, "src/types/ui.d.ts")],
          "ui/jsx-runtime": [join(ui, "src/types/jsx-runtime.d.ts")],
          "solid-js": [join(ui, "node_modules/solid-js")],
          "@solidjs/web": [join(ui, "src/types/web.d.ts")],
        },
      },
      files: [join(ui, "src/types/solid.d.ts"), resolve(here, "../types/wasm.d.ts"), resolve(here, "../types/inline.d.ts"), ...files(join(root, "server")), ...files(join(root, "client"))],
    }),
  );
  try {
    const run = Bun.spawnSync([tsgo, "-p", tsconfig, "--pretty", "false"]);
    return `${run.stdout}${run.stderr}`.split("\n").filter((line) => line.trim());
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const appDir = args.find((a) => !a.startsWith("--"));
  if (!appDir) {
    console.error("Usage: bun core/runtime/check/check.ts <app-dir> [--untrusted]");
    process.exit(2);
  }
  const findings = lintApp(appDir, { untrusted: args.includes("--untrusted") });
  for (const f of findings) console.error(`${f.file}:${f.line}: error [${f.rule}]: ${f.message}`);
  const typeErrors = typecheckApp(appDir);
  for (const line of typeErrors) console.error(line);
  if (findings.length > 0 || typeErrors.length > 0) process.exit(1);
  console.log(`ok: ${appDir}`);
}
