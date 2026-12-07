// `execute`: a script of an agent's, run by OpenCode's interpreter in a Dynamic Worker of its own (`codemode/worker.js`, bundled by `edge.js`).
// Each call it makes comes back here and is run as whoever asked, exactly as their MCP call would be, its inputs checked against the tool's.
// It runs until its script is done, with no limit on its time or its calls, as OpenCode's Core has it: its caller going away stops it.
import INTERPRETER from "../codemode/dist/interpreter.dynamic.js";

type Json = any;

/** Where a Dynamic Worker's compatibility is: the edge's own date (`wrangler.jsonc`). */
const COMPATIBILITY = "2026-11-01";

/** An object's keys in order, as a script has them, wherever they are in `value`. Its order isn't what a tool meant, and a script that prints a
 * signature or an answer reads the same whichever app wrote it. */
export function sorted(value: Json): Json {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sorted(value[k])]));
  return value;
}

/** The text of what a call answered: what it said in text. */
export const texts = (content: Json): string => (Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "");

/** What a call answered, as JSON has it: its `structuredContent`, or its text, as JSON where it is. */
export function value(result: Json): Json {
  if (result.structuredContent != null) return result.structuredContent;
  const text = texts(result.content);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Runs `code` with `tools`, the tools whoever asks has, each call of one by `call` as them: what it returned, or what went wrong, with what it
 * logged. `namespaces` says what each app is for, which the script's `search()` ranks by.
 */
export async function execute(env: Env, code: string, tools: Json[], namespaces: Record<string, string>, call: (name: string, input: Json) => Promise<Json>): Promise<{ ok: string } | { error: string }> {
  const listed = tools.map((t) => sorted({ name: t.name, app: t._meta?.app, description: t.description, input: t.inputSchema, output: t.outputSchema }));
  const worker = env.LOADER.get(`codemode@${env.VERSION}`, async () => ({ compatibilityDate: COMPATIBILITY, mainModule: "interpreter.js", modules: { "interpreter.js": { js: INTERPRETER as string } }, globalOutbound: null }));
  const interpreter = worker.getEntrypoint("Interpreter") as unknown as { run(script: Json, call: (name: string, input: Json) => Promise<Json>): Promise<{ ok: boolean; text: string }> };
  // One call of a script, as MCP answers it: what it answered as JSON, or why it failed, which is what the script's call throws.
  const answer = async (name: string, input: Json) => {
    const result = await call(name, input);
    return result.isError === true ? { error: texts(result.content) } : { ok: sorted(value(result)) };
  };
  const done = await interpreter.run({ code, tools: listed, namespaces }, answer);
  return done.ok ? { ok: done.text } : { error: done.text };
}
