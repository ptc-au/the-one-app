// The bindings each of an app's functions uses, as the deploy reads them: `bun core/runtime/check/bindings.ts
// <app-dir>` prints, as JSON, each exported `query`, `mutation`, `schedule`, `onEvent`, `onHook` and `webhook` of
// `server/index.ts` by its export, with the names in its handler's `env: Env<"A" | "B">`. Where a `smart` function runs
// is where its bindings are, so no app code runs to say it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "oxc-parser";

const FUNCTIONS = ["query", "mutation", "schedule", "onEvent", "onHook", "webhook"];

/** The string literals in a type: `"A" | "B"` → A, B. */
function names(type: any): string[] {
  if (type?.type === "TSUnionType") return type.types.flatMap(names);
  if (type?.type === "TSLiteralType" && typeof type.literal?.value === "string") return [type.literal.value];
  return [];
}

const file = join(process.argv[2], "server", "index.ts");
const { program } = parseSync(file, readFileSync(file, "utf8"));
const bindings: Record<string, string[]> = {};
for (const node of program.body) {
  const decl = node.type === "ExportNamedDeclaration" ? node.declaration : null;
  if (decl?.type !== "VariableDeclaration") continue;
  for (const d of decl.declarations) {
    const call = d.init;
    if (call?.type !== "CallExpression" || !FUNCTIONS.includes(call.callee?.name)) continue;
    const def = call.arguments[0];
    const handler = def?.properties?.find((p: any) => (p.key?.name ?? p.key?.value) === "handler")?.value;
    const env = handler?.params?.[call.callee.name === "schedule" ? 0 : 1];
    const type = (env?.typeAnnotation ?? env?.left?.typeAnnotation)?.typeAnnotation;
    const named = type?.type === "TSTypeReference" && type.typeName?.name === "Env" ? type.typeArguments?.params?.[0] : undefined;
    bindings[d.id.name] = names(named);
  }
}
console.log(JSON.stringify(bindings));
