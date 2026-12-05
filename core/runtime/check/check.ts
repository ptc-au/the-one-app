// Deploy checker for the V8 runtime app model (`core/runtime`).
// Usage: bun core/runtime/check/check.ts <app-dir> [--untrusted] [--no-typecheck]
//
// Runs the AST lint rules on `server/` and `client/`, then strict `tsgo` (`typescript@7.0.2`).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { parseSync } from "oxc-parser";

const SERVER_ONLY = new Set([
  "AI",
  "NOTIFY",
  "EVENTS",
  "HOOKS",
  "TABLE",
  "PROGRAM",
  "CONTAINERS",
  "BUCKET",
  "SECRETS",
  "DEVICES",
  "WEBHOOKS",
  "TELEMETRY",
]);

const DEVICE_ONLY = new Set(["VISION", "DEVICE"]);

const UNTRUSTED_FORBIDDEN = new Set([
  "PROGRAM",
  "CONTAINERS",
  "BUCKET",
  "SECRETS",
  "DEVICES",
  "TABLE",
  "TELEMETRY",
]);

const FORBIDDEN_IMPORTS = new Set([
  "fs",
  "net",
  "child_process",
  "dgram",
  "cluster",
  "worker_threads",
  "http",
  "https",
  "os",
  "process",
]);

const FORBIDDEN_GLOBALS = new Set(["Deno", "process", "require"]);

const SQL_WRITE_RE = /^\s*(insert|update|delete|replace|create|drop|alter)\b/i;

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

interface ExportedTool {
  readonly name: string;
  readonly kind: "query" | "mutation";
  readonly internal: boolean;
  readonly file: string;
}

function lineAt(code: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code.charCodeAt(i) === 10) line++;
  }
  return line;
}

function walk(node: any, visit: (node: any, parent: any) => void, parent: any = null): void {
  if (!node || typeof node !== "object") return;
  if (typeof node.type === "string") visit(node, parent);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object") walk(item, visit, node);
      }
    } else if (value && typeof value === "object" && typeof (value as any).type === "string") {
      walk(value, visit, node);
    }
  }
}

function collectFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { recursive: true })) {
    const rel = String(entry);
    if (rel.split(sep).includes("node_modules")) continue;
    if (!/\.[jt]sx?$/.test(rel) || rel.endsWith(".d.ts")) continue;
    out.push(join(root, rel));
  }
  return out.sort();
}

function unwrapExpr(node: any): any {
  let cur = node;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function propValue(obj: any, name: string): any {
  if (!obj || obj.type !== "ObjectExpression") return undefined;
  for (const prop of obj.properties ?? []) {
    if (prop.type !== "Property") continue;
    const key = prop.key?.type === "Identifier" ? prop.key.name : prop.key?.type === "Literal" ? String(prop.key.value) : null;
    if (key === name) return prop.value;
  }
  return undefined;
}

function stringLiteral(node: any): string | null {
  const n = unwrapExpr(node);
  if (!n) return null;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis[0]?.value?.cooked ?? "";
  return null;
}

function boolLiteral(node: any): boolean | null {
  const n = unwrapExpr(node);
  if (n?.type === "Literal" && typeof n.value === "boolean") return n.value;
  return null;
}

function stringArray(node: any): string[] {
  const n = unwrapExpr(node);
  if (!n || n.type !== "ArrayExpression") return [];
  const out: string[] = [];
  for (const el of n.elements ?? []) {
    const s = stringLiteral(el);
    if (s !== null) out.push(s);
  }
  return out;
}

/** Extracts `Env<"DB" | "AI">` binding names from a TS type annotation node. */
function extractEnvBindings(typeNode: any): string[] {
  const names: string[] = [];
  if (!typeNode) return names;
  const unwrapped = typeNode.type === "TSTypeAnnotation" ? typeNode.typeAnnotation : typeNode;
  if (unwrapped?.type !== "TSTypeReference") return names;
  const typeName = unwrapped.typeName?.type === "Identifier" ? unwrapped.typeName.name : null;
  if (typeName !== "Env") return names;
  const params = unwrapped.typeArguments?.params ?? unwrapped.typeParameters?.params ?? [];
  const first = params[0];
  if (!first) return names;
  const collect = (t: any) => {
    if (!t) return;
    if (t.type === "TSLiteralType" && t.literal?.type === "Literal" && typeof t.literal.value === "string") {
      names.push(t.literal.value);
    } else if (t.type === "TSUnionType") {
      for (const member of t.types ?? []) collect(member);
    } else if (t.type === "TSParenthesizedType") {
      collect(t.typeAnnotation);
    }
  };
  collect(first);
  return names;
}

function mutableReason(node: any): string | null {
  const n = unwrapExpr(node);
  if (!n) return null;
  if (n.type === "ArrayExpression") return "array";
  if (n.type === "ObjectExpression") return "object";
  if (n.type === "NewExpression") return "object made with `new`";
  if (n.type === "Literal" && n.regex && (n.regex.flags.includes("g") || n.regex.flags.includes("y"))) {
    return "regular expression with a lastIndex (/g or /y)";
  }
  return null;
}

function isCallTo(node: any, name: string): boolean {
  return node?.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === name;
}

function hasProperty(obj: any, key: string): boolean {
  return propValue(unwrapExpr(obj), key) !== undefined;
}

function matchesPermission(permissions: readonly string[], needed: string): boolean {
  if (permissions.includes(needed)) return true;
  if (needed.startsWith("app:")) {
    const parts = needed.split(":");
    if (parts.length === 3 && permissions.includes(`app:${parts[1]}`)) return true;
  }
  if (needed.startsWith("fetch:")) {
    if (permissions.includes("fetch:*")) return true;
  }
  return false;
}

interface WriteSite {
  readonly store: string;
  readonly line: number;
  readonly idempotent: boolean;
}

/** Finds all database/store write sites inside a handler body. */
function findWriteSites(body: any, code: string): WriteSite[] {
  const writes: WriteSite[] = [];
  walk(body, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee;
    if (callee?.type !== "MemberExpression") return;

    // env.DB.idempotent(...) -> idempotent DB write
    if (
      callee.property?.name === "idempotent" &&
      callee.object?.type === "MemberExpression" &&
      callee.object.property?.name === "DB"
    ) {
      writes.push({ store: "DB", line: lineAt(code, node.start), idempotent: true });
      return;
    }

    // env.DB.transaction(...) -> DB write (unless it contains no SQL writes; conservatively check SQL inside)
    if (
      callee.property?.name === "transaction" &&
      callee.object?.type === "MemberExpression" &&
      callee.object.property?.name === "DB"
    ) {
      let hasSqlWrite = false;
      walk(node.arguments[0], (inner) => {
        if (inner.type === "CallExpression" && inner.callee?.property?.name === "exec") {
          const sql = stringLiteral(inner.arguments[0]);
          if (!sql || SQL_WRITE_RE.test(sql)) hasSqlWrite = true;
        }
      });
      if (hasSqlWrite) writes.push({ store: "DB", line: lineAt(code, node.start), idempotent: false });
      return;
    }

    // env.DB.sql.exec("INSERT ...") (outside transaction/idempotent)
    if (
      callee.property?.name === "exec" &&
      callee.object?.type === "MemberExpression" &&
      callee.object.property?.name === "sql" &&
      callee.object.object?.type === "MemberExpression" &&
      callee.object.object.property?.name === "DB"
    ) {
      const sql = stringLiteral(node.arguments[0]);
      if (!sql || SQL_WRITE_RE.test(sql)) {
        writes.push({ store: "DB", line: lineAt(code, node.start), idempotent: false });
      }
      return;
    }

    // env.APPS.call(app, fn, args, options?)
    if (
      callee.property?.name === "call" &&
      callee.object?.type === "MemberExpression" &&
      callee.object.property?.name === "APPS"
    ) {
      const app = stringLiteral(node.arguments[0]) ?? "*";
      const fn = stringLiteral(node.arguments[1]) ?? "*";
      const opts = node.arguments[3];
      const idempotent = hasProperty(opts, "idempotencyKey");
      // Heuristic: read-like calls (get/list/read/search/profile/labels/people/folders) don't write
      const readLike = /^(get|list|read|search|find|profile|labels|people|folders|status|check|thread|drafts|attachment)/i.test(fn);
      if (!readLike) {
        writes.push({ store: `app:${app}`, line: lineAt(code, node.start), idempotent });
      }
      return;
    }

    // env.BUCKET.write(key, data, { ifNoneMatch: "*" })
    if (
      callee.property?.name === "write" &&
      callee.object?.type === "MemberExpression" &&
      callee.object.property?.name === "BUCKET"
    ) {
      const opts = node.arguments[2];
      const idempotent = stringLiteral(propValue(unwrapExpr(opts), "ifNoneMatch")) === "*";
      writes.push({ store: "BUCKET", line: lineAt(code, node.start), idempotent });
    }
  });
  return writes;
}

export function lintApp(appDir: string, options: { readonly untrusted?: boolean } = {}): Finding[] {
  const root = resolve(appDir);
  const findings: Finding[] = [];
  const serverDir = join(root, "server");
  const clientDir = join(root, "client");
  const routesDir = join(clientDir, "routes");

  const parse = (abs: string): ParsedFile | null => {
    const code = readFileSync(abs, "utf8");
    const rel = relative(root, abs).replaceAll("\\", "/");
    const result = parseSync(abs, code);
    if (result.errors.length > 0) {
      for (const err of result.errors) {
        findings.push({ file: rel, line: 1, rule: "parse", message: err.message });
      }
      return null;
    }
    return { abs, rel, code, program: result.program };
  };

  const serverFiles = collectFiles(serverDir).map(parse).filter((f): f is ParsedFile => f !== null);
  const clientFiles = collectFiles(clientDir).map(parse).filter((f): f is ParsedFile => f !== null);

  // Map of server file abs path -> exported symbol -> ExportedTool
  const exportedTools = new Map<string, Map<string, ExportedTool>>();

  for (const file of serverFiles) {
    const toolMap = new Map<string, ExportedTool>();
    exportedTools.set(file.abs, toolMap);

    // Rule 6: runtime-subset (imports, module-level mutability, forbidden globals)
    for (const stmt of file.program.body ?? []) {
      if (stmt.type === "ImportDeclaration") {
        const src = String(stmt.source?.value ?? "");
        const bare = src.replace(/^node:/, "");
        if (src.startsWith("node:") || FORBIDDEN_IMPORTS.has(bare)) {
          findings.push({
            file: file.rel,
            line: lineAt(file.code, stmt.start),
            rule: "runtime-subset",
            message: `imports "${src}": server code reaches the outside world only through env or ctx`,
          });
        }
      }

      const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
      if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations ?? []) {
          const init = unwrapExpr(d.init);
          // Allow query/mutation/schedule/onEvent/onHook/webhook/defineApp declarations
          const isDefinition =
            init?.type === "CallExpression" &&
            init.callee?.type === "Identifier" &&
            ["query", "mutation", "schedule", "onEvent", "onHook", "webhook", "defineApp"].includes(init.callee.name);

          if (decl.kind !== "const") {
            findings.push({
              file: file.rel,
              line: lineAt(file.code, d.start),
              rule: "runtime-subset",
              message: `module-level \`${decl.kind}\` is shared mutable state across requests: keep state in an Actor or DB`,
            });
          } else if (init && !isDefinition) {
            const reason = mutableReason(init);
            // Allow `Object.freeze(...)` and schema objects passed straight to query/mutation
            if (reason) {
              findings.push({
                file: file.rel,
                line: lineAt(file.code, d.start),
                rule: "runtime-subset",
                message: `module-level ${reason} can be mutated across requests: freeze it (Object.freeze) or create it inside a handler`,
              });
            }
          }

          // Record exported queries and mutations
          if (
            stmt.type === "ExportNamedDeclaration" &&
            d.id?.type === "Identifier" &&
            (isCallTo(init, "query") || isCallTo(init, "mutation"))
          ) {
            const kind = init.callee.name as "query" | "mutation";
            const defObj = unwrapExpr(init.arguments[0]);
            const internal = boolLiteral(propValue(defObj, "internal")) === true;
            toolMap.set(d.id.name, { name: d.id.name, kind, internal, file: file.rel });
          }
        }
      }
    }

    // Forbidden globals anywhere in server file
    walk(file.program, (node, parent) => {
      if (node.type === "Identifier" && FORBIDDEN_GLOBALS.has(node.name)) {
        const isProp =
          (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) ||
          (parent?.type === "Property" && parent.key === node && !parent.computed && !parent.shorthand) ||
          parent?.type?.startsWith("TS");
        if (!isProp) {
          findings.push({
            file: file.rel,
            line: lineAt(file.code, node.start),
            rule: "runtime-subset",
            message: `uses \`${node.name}\`: server code reaches the outside world only through env or ctx`,
          });
        }
      }
    });

    // Inspect every query / mutation / schedule / onEvent / onHook call
    walk(file.program, (node) => {
      if (
        !isCallTo(node, "query") &&
        !isCallTo(node, "mutation") &&
        !isCallTo(node, "schedule") &&
        !isCallTo(node, "onEvent") &&
        !isCallTo(node, "onHook")
      ) {
        return;
      }
      const fnKind = node.callee.name as string;
      const defObj = unwrapExpr(node.arguments[0]);
      if (!defObj || defObj.type !== "ObjectExpression") return;

      const line = lineAt(file.code, node.start);
      const internal = boolLiteral(propValue(defObj, "internal")) === true;
      const desc = stringLiteral(propValue(defObj, "description"));
      const placement = stringLiteral(propValue(defObj, "placement")) ?? (fnKind === "query" || fnKind === "mutation" ? "smart" : "server");
      const permissions = stringArray(propValue(defObj, "permissions"));
      const idempotent = boolLiteral(propValue(defObj, "idempotent")) === true;

      // Rule 1: exposed-needs-description
      if ((fnKind === "query" || fnKind === "mutation" || fnKind === "schedule") && !internal) {
        if (!desc || desc.trim().length === 0) {
          findings.push({
            file: file.rel,
            line,
            rule: "exposed-needs-description",
            message: `exposed \`${fnKind}\` requires a non-empty \`description\``,
          });
        }
      }

      // Extract handler and its env bindings
      const handler = unwrapExpr(propValue(defObj, "handler"));
      const envParamIndex = fnKind === "schedule" ? 0 : 1;
      const envParam = handler?.params?.[envParamIndex];
      const declaredBindings = extractEnvBindings(envParam?.typeAnnotation);

      // Also collect any direct `env.<BINDING>` property accesses in the handler
      const envIdentName = envParam?.type === "Identifier" ? envParam.name : null;
      const accessedBindings = new Set<string>(declaredBindings);
      if (envIdentName && handler?.body) {
        walk(handler.body, (inner) => {
          if (
            inner.type === "MemberExpression" &&
            !inner.computed &&
            inner.object?.type === "Identifier" &&
            inner.object.name === envIdentName &&
            inner.property?.type === "Identifier"
          ) {
            accessedBindings.add(inner.property.name);
          }
        });
      }

      // Rule 3: placement-bindings
      if (placement === "device") {
        for (const binding of accessedBindings) {
          if (SERVER_ONLY.has(binding)) {
            findings.push({
              file: file.rel,
              line,
              rule: "placement-bindings",
              message: `\`placement: "device"\` cannot use server-only binding \`${binding}\``,
            });
          }
        }
      } else if (placement === "server") {
        for (const binding of accessedBindings) {
          if (DEVICE_ONLY.has(binding)) {
            findings.push({
              file: file.rel,
              line,
              rule: "placement-bindings",
              message: `\`placement: "server"\` cannot use device-only binding \`${binding}\``,
            });
          }
        }
      }

      // Rule 4: untrusted-permissions
      if (options.untrusted) {
        if (placement === "device") {
          findings.push({
            file: file.rel,
            line,
            rule: "untrusted-permissions",
            message: `untrusted apps run on servers only and cannot use \`placement: "device"\``,
          });
        }
        for (const binding of accessedBindings) {
          if (UNTRUSTED_FORBIDDEN.has(binding)) {
            findings.push({
              file: file.rel,
              line,
              rule: "untrusted-permissions",
              message: `untrusted app cannot use host binding \`${binding}\``,
            });
          }
          if (binding === "AI" && !matchesPermission(permissions, "ai")) {
            findings.push({
              file: file.rel,
              line,
              rule: "untrusted-permissions",
              message: `untrusted app uses \`AI\` without declaring \`"ai"\` in \`permissions\``,
            });
          }
          if (binding === "NOTIFY" && !matchesPermission(permissions, "notify")) {
            findings.push({
              file: file.rel,
              line,
              rule: "untrusted-permissions",
              message: `untrusted app uses \`NOTIFY\` without declaring \`"notify"\` in \`permissions\``,
            });
          }
        }
        if (envIdentName && handler?.body) {
          walk(handler.body, (inner) => {
            if (inner.type !== "CallExpression") return;
            const c = inner.callee;
            // env.APPS.call(app, fn, ...)
            if (
              c?.type === "MemberExpression" &&
              c.property?.name === "call" &&
              c.object?.type === "MemberExpression" &&
              c.object.property?.name === "APPS" &&
              c.object.object?.name === envIdentName
            ) {
              const targetApp = stringLiteral(inner.arguments[0]);
              const targetFn = stringLiteral(inner.arguments[1]);
              if (targetApp) {
                const needed = targetFn ? `app:${targetApp}:${targetFn}` : `app:${targetApp}`;
                if (!matchesPermission(permissions, needed)) {
                  findings.push({
                    file: file.rel,
                    line: lineAt(file.code, inner.start),
                    rule: "untrusted-permissions",
                    message: `untrusted app calls \`${targetApp}${targetFn ? `_${targetFn}` : ""}\` without declaring \`"${needed}"\` or \`"app:${targetApp}"\` in \`permissions\``,
                  });
                }
              }
            }
            // env.FETCH(url, init?)
            if (
              c?.type === "MemberExpression" &&
              c.property?.name === "FETCH" &&
              c.object?.name === envIdentName
            ) {
              const initArg = unwrapExpr(inner.arguments[1]);
              const vault = stringLiteral(propValue(initArg, "vault"));
              if (vault) {
                if (!matchesPermission(permissions, `vault:${vault}`)) {
                  findings.push({
                    file: file.rel,
                    line: lineAt(file.code, inner.start),
                    rule: "untrusted-permissions",
                    message: `untrusted app fetches with vault item \`${vault}\` without declaring \`"vault:${vault}"\` in \`permissions\``,
                  });
                }
              } else {
                const url = stringLiteral(inner.arguments[0]);
                let host = "*";
                if (url) {
                  try {
                    host = new URL(url).host;
                  } catch {
                    host = "*";
                  }
                }
                if (!matchesPermission(permissions, `fetch:${host}`)) {
                  findings.push({
                    file: file.rel,
                    line: lineAt(file.code, inner.start),
                    rule: "untrusted-permissions",
                    message: `untrusted app calls \`env.FETCH\` to \`${host}\` without declaring \`"fetch:${host}"\` in \`permissions\``,
                  });
                }
              }
            }
          });
        }
      }

      // Rule 5: idempotent-second-write
      if (handler?.body && !idempotent) {
        const writes = findWriteSites(handler.body, file.code);
        const distinctStores = new Set<string>();
        for (const site of writes) {
          if (distinctStores.size >= 1 && !distinctStores.has(site.store) && !site.idempotent) {
            findings.push({
              file: file.rel,
              line: site.line,
              rule: "idempotent-second-write",
              message: `writes to a second store (\`${site.store}\`) without an idempotency key: use \`env.DB.idempotent\`, \`{ idempotencyKey }\`, \`{ ifNoneMatch: "*" }\`, or mark the mutation \`idempotent: true\``,
            });
          }
          distinctStores.add(site.store);
        }
      }
    });
  }

  // Client checks: Rule 1 (route descriptions) & Rule 2 (screen-calls-exposed)
  for (const file of clientFiles) {
    const isRoute = file.abs.startsWith(routesDir + sep);

    if (isRoute) {
      let hasDescription = false;
      for (const stmt of file.program.body ?? []) {
        if (stmt.type === "ExportNamedDeclaration" && stmt.declaration?.type === "VariableDeclaration") {
          for (const d of stmt.declaration.declarations ?? []) {
            if (d.id?.type === "Identifier" && d.id.name === "description") {
              const s = stringLiteral(d.init);
              if (s && s.trim().length > 0) hasDescription = true;
            }
          }
        }
      }
      if (!hasDescription) {
        findings.push({
          file: file.rel,
          line: 1,
          rule: "exposed-needs-description",
          message: `route file is exported as an MCP Apps tool and must \`export const description = "..."\``,
        });
      }
    }

    // Rule 2: screen-calls-exposed — check imports pointing into `server/`
    for (const stmt of file.program.body ?? []) {
      if (stmt.type !== "ImportDeclaration") continue;
      if (stmt.importKind === "type") continue;
      const src = String(stmt.source?.value ?? "");
      if (!src.startsWith(".")) continue;
      const resolvedBase = resolve(dirname(file.abs), src);
      const candidates = [resolvedBase, `${resolvedBase}.ts`, `${resolvedBase}.tsx`, join(resolvedBase, "index.ts")];
      const target = candidates.find((c) => existsSync(c));
      if (!target || !target.startsWith(serverDir + sep)) continue;

      const toolsInTarget = exportedTools.get(target);
      for (const spec of stmt.specifiers ?? []) {
        if (spec.importKind === "type") continue;
        if (spec.type !== "ImportSpecifier") continue;
        const importedName = spec.imported?.name ?? spec.imported?.value;
        if (!importedName) continue;
        const tool = toolsInTarget?.get(importedName);
        if (!tool) {
          findings.push({
            file: file.rel,
            line: lineAt(file.code, spec.start),
            rule: "screen-calls-exposed",
            message: `screen imports \`${importedName}\` from server, which is not an exposed \`query\` or \`mutation\``,
          });
        } else if (tool.internal) {
          findings.push({
            file: file.rel,
            line: lineAt(file.code, spec.start),
            rule: "screen-calls-exposed",
            message: `screen calls \`${importedName}\`, which is marked \`internal: true\`: anything a screen calls must be exposed`,
          });
        }
      }
    }
  }

  return findings;
}

export function typecheckApp(appDir: string): string[] {
  const checkDir = dirname(resolve(import.meta.path));
  const tscBin = join(checkDir, "node_modules", ".bin", "tsc");
  if (!existsSync(tscBin)) {
    return [`tsgo not installed at ${tscBin}: run \`bun install\` in core/runtime/check`];
  }
  const root = resolve(appDir);
  const serverFiles = collectFiles(join(root, "server"));
  const clientFiles = collectFiles(join(root, "client"));
  const files = [...serverFiles, ...clientFiles];
  if (files.length === 0) return [];
  if (clientFiles.length > 0) {
    files.push(join(checkDir, "..", "types", "client.d.ts"));
  }

  const work = join(checkDir, `.tmp-tsconfig-${process.pid}`);
  mkdirSync(work, { recursive: true });
  const tsconfigPath = join(work, "tsconfig.json");
  const baseConfig = JSON.parse(readFileSync(join(checkDir, "tsconfig.app.json"), "utf8"));
  const paths: Record<string, string[]> = {
    one: [join(checkDir, "..", "types", "one.d.ts")],
  };
  // Include optional local solid-js / ui ambient shims if present in the app
  const config = {
    compilerOptions: {
      ...baseConfig.compilerOptions,
      paths,
    },
    files,
  };
  writeFileSync(tsconfigPath, JSON.stringify(config, null, 2));
  try {
    const proc = Bun.spawnSync([tscBin, "-p", tsconfigPath, "--pretty", "false"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim();
    return out ? out.split("\n").filter((l) => l.trim().length > 0) : [];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const untrusted = args.includes("--untrusted");
  const noTypecheck = args.includes("--no-typecheck");
  const appDir = args.find((a) => !a.startsWith("--"));
  if (!appDir) {
    console.error("Usage: bun core/runtime/check/check.ts <app-dir> [--untrusted] [--no-typecheck]");
    process.exit(2);
  }
  const findings = lintApp(appDir, { untrusted });
  const typeErrors = noTypecheck ? [] : typecheckApp(appDir);

  for (const f of findings) {
    console.error(`${f.file}:${f.line}: error [${f.rule}]: ${f.message}`);
  }
  for (const line of typeErrors) {
    console.error(line);
  }
  if (findings.length > 0 || typeErrors.length > 0) {
    process.exit(1);
  }
  console.log(`ok: ${appDir}`);
}
