// An app's screens, as the runtime lists them: `bun core/runtime/check/routes.ts <app-dir>` prints, as JSON, each
// file route in `client/routes/` with its path and what it exports as literals (`description`, `args`, the `tool` it is the screen of, and an
// whether it is an `entrypoint`, and its `category` and `badge`). The deploy reads them, so no app code runs to list them.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseSync } from "oxc-parser";

const EXPORTS = ["description", "args", "tool", "entrypoint", "category", "badge"];

/** A literal expression's JSON value (`as const` and parentheses dropped), or undefined for anything else. */
function literal(node: any): unknown {
  switch (node?.type) {
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "ParenthesizedExpression":
      return literal(node.expression);
    case "Literal":
      return node.value;
    case "TemplateLiteral":
      return node.expressions.length === 0 ? node.quasis.map((q: any) => q.value.cooked).join("") : undefined;
    case "ArrayExpression":
      return node.elements.map(literal);
    case "UnaryExpression":
      return node.operator === "-" ? -(literal(node.argument) as number) : undefined;
    case "ObjectExpression":
      return Object.fromEntries(
        node.properties.map((p: any) => [p.key.type === "Identifier" ? p.key.name : p.key.value, literal(p.value)]),
      );
  }
  return undefined;
}

/** The file routes of an app folder's `client/routes/`, each with its file and its literal exports. */
export function routesOf(app: string) {
const root = join(app, "client", "routes");
let names: string[] = [];
try {
  names = readdirSync(root, { recursive: true }).map(String).filter((f) => /\.(tsx|ts|jsx|js)$/.test(f)).sort();
} catch {}
const routes = names.map((name) => {
  const file = join(root, name);
  const { program } = parseSync(file, readFileSync(file, "utf8"));
  const route: Record<string, unknown> = { file: relative(root, file).split(sep).join("/") };
  for (const node of program.body) {
    const decl = node.type === "ExportNamedDeclaration" ? node.declaration : null;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations) if (EXPORTS.includes(d.id.name)) route[d.id.name] = literal(d.init);
  }
  return route;
});
return routes;
}

if (import.meta.main) console.log(JSON.stringify(routesOf(process.argv[2])));
