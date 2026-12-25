// What crosses MCP for an app's tool, in the shapes One Core's servers give (`core/runtime/src/mcp/mod.rs`), so today's clients
// take the edge's answers unchanged: a tool as `tools/list` lists it, its inputs checked against its `args` and its answer
// against its `returns` (each said as a sentence a person reads), and an answer or a failure as a `tools/call` result.

type Json = any;

/** A status, as AIP-193 has it: its code and, where known, why. */
export function status(code: number, message: string, reason?: string) {
  const details: Json[] = [];
  if (reason) details.push({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", domain: "core", metadata: {}, reason });
  details.push({ "@type": "type.googleapis.com/google.rpc.RequestInfo", requestId: [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("") });
  return { code, message, details };
}

/** A JSON-RPC answer to `id`. */
export const reply = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result });

/** A JSON-RPC error answering `id`, its `data` the status it is. */
export function error(id: unknown, code: number, why: string) {
  const [canonical, reason] = code === -32602 ? [3, "INVALID_PARAMS"] : code === -32601 ? [12, undefined] : [2, undefined];
  return { jsonrpc: "2.0", id, error: { code, message: why, data: status(canonical, why, reason) } };
}

/** A JSON-RPC error saying the device that asked is nobody's, which a client asked so signs in after. */
export const nobody = (id: unknown, why: string) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: why, data: status(16, why, "DEVICE_NOT_SIGNED_IN") } });

/** A tool's answer that's an error, saying `why`, with the status it is in `_meta.error`. */
export const failed = (why: string, code: number, reason?: string) => ({ content: [{ type: "text", text: why }], isError: true, _meta: { error: status(code, why, reason) } });

/** An object's `_meta`, made if it has none, for an answer to add to. */
export function meta(result: Json): Record<string, unknown> {
  if (typeof result._meta !== "object" || result._meta === null) result._meta = {};
  return result._meta;
}

const CODES: Record<string, number> = { failed_precondition: 9, permission_denied: 7, resource_exhausted: 8, deadline_exceeded: 4, unavailable: 14 };

/** What an app's code failed with (`failure` in `core/runtime/js/runtime.js`, or a refusal's words) as a `tools/call` result. */
export function failure(why: string) {
  let parsed: Json;
  try {
    parsed = JSON.parse(why);
  } catch {
    return failed(why, 2);
  }
  if (typeof parsed?.name !== "string") return failed(why, 2);
  const message = parsed.message ?? "";
  if ((parsed.name === "StatusError" || parsed.name === "RefusedError") && typeof parsed.code === "string") return failed(message, CODES[parsed.code] ?? 2, parsed.reason);
  if (parsed.name === "RefusedError" || parsed.name === "Error") return failed(message, 2);
  console.log(parsed.stack ?? message);
  return failed(`Something went wrong.\n\n${parsed.name}: ${message}`, 2);
}

/** Inputs that aren't what a tool's `args` say, as a `tools/call` result: a sentence for each thing wrong. */
export const invalid = (why: string) => failed(why, 3, "INVALID_PARAMS");

/** What a tool answered, as MCP's `tools/call` result: an object is its `structuredContent` and its JSON as text, an answer of
 * only `text` is that text, and a file (`$file`) is an image or a resource inside the answer. */
export function answered(answer: Json): Json {
  if (answer && typeof answer === "object" && "$result" in answer) {
    const structured = answer.$result.structuredContent;
    const content: Json[] = [{ type: "text", text: JSON.stringify(structured) }];
    for (const image of answer.$result.images ?? []) content.push({ type: "image", mimeType: image.mimeType, data: image.data });
    return { content, structuredContent: structured };
  }
  if (answer && typeof answer === "object" && "$file" in answer) {
    const { mimeType = "application/octet-stream", base64, size, link } = answer.$file;
    // A large file is a short-lived link to its blob, named by the link without its signature, which never names another.
    if (link) return { content: [{ type: "resource_link", uri: link, name: link.split("?")[0], mimeType }], structuredContent: { mimeType } };
    const content = mimeType.startsWith("image/") ? { type: "image", mimeType, data: base64 } : { type: "resource", resource: { uri: "one://file", mimeType, blob: base64 } };
    return { content: [content], structuredContent: { mimeType, size } };
  }
  if (typeof answer === "string") return { content: [{ type: "text", text: answer }] };
  if (answer && typeof answer === "object" && !Array.isArray(answer)) {
    const keys = Object.keys(answer);
    if (keys.length === 1 && keys[0] === "text" && typeof answer.text === "string") return { content: [{ type: "text", text: answer.text }], structuredContent: answer };
    return { content: [{ type: "text", text: JSON.stringify(answer) }], structuredContent: answer };
  }
  return { content: [{ type: "text", text: JSON.stringify(answer) }] };
}

/** The page an assistant shows every app's screen in, the network's router (`mcp/mcp.ts`). */
export const router = (build: string) => `ui://one/${build}/app.html`;

/** An app's function as its manifest says it (`describe` in `core/runtime/js/runtime.js`). */
export type Tool = { name?: string; export: string; kind: "query" | "mutation"; description?: string; args?: Json; returns?: Json; idempotent?: boolean; changes?: string[]; internal?: boolean; byLink?: boolean; noStore?: boolean; taskSupport?: string; direct?: Json; [key: string]: Json };

/** A screen, as `build.json` keeps it: its file, from `client/routes/`, and the tool it is the screen of where that isn't its path's (`tool`). */
export type Route = { file: string; tool?: string | null; description?: string | null; args?: Json; [key: string]: Json };

/** Its route path without its file's extension, as SolidStart's: `[app]/[section]`, `` for `index`. */
export const routeOf = (route: Route) => route.file.replace(/\.[^./]*$/, "").split("/").filter((part) => part !== "index").join("/");

const toolName = (tool: Tool) => tool.name ?? tool.export;

/** A query or mutation as `tools/list` lists it: its name, `args` as its `inputSchema`, `returns` as its `outputSchema`, whether it only reads, and its app. */
export function listedTool(app: string, tool: Tool): Json {
  let args = tool.args;
  // A tool that names no properties takes none, as One Core lists it.
  if (args && typeof args === "object" && (typeof args.properties !== "object" || args.properties === null)) args = { ...args, properties: {} };
  const listed: Json = {
    name: `${app}_${toolName(tool)}`,
    description: tool.description ?? null,
    inputSchema: args ?? null,
    annotations: { readOnlyHint: tool.kind === "query", idempotentHint: tool.idempotent === true },
    _meta: { app },
  };
  if (tool.returns && typeof tool.returns === "object") listed.outputSchema = tool.returns;
  if (Array.isArray(tool.changes)) listed._meta.changes = tool.changes.filter((c) => typeof c === "string").map((c) => `${app}_${c}`);
  return listed;
}

/** Its tool's name after `<app>_`: the one it names, else its route's words, `[param]` as `param`, `index` for the app's first screen. */
export function routeTool(route: Route): string {
  if (route.tool) return route.tool;
  const path = routeOf(route);
  return path === "" ? "index" : path.replace(/[[\]]/g, "").replace(/[/-]/g, "_");
}

/** A screen as `tools/list` lists it: an MCP Apps tool, drawn in the router page, at its path. */
export function listedRoute(app: string, route: Route, build: string): Json {
  const args = { ...(route.args ?? { type: "object", properties: {} }) };
  if (typeof args.properties !== "object" || args.properties === null) args.properties = {};
  args.properties = {
    ...args.properties,
    show: {
      type: "boolean",
      description: "Whether the person sees this call's screen in the chat. Set it true when they asked to see it or must act in it (a sign-in, a form to fill in); leave it out when you call it for yourself.",
    },
  };
  const page = router(build);
  return {
    name: `${app}_${routeTool(route)}`,
    description: route.description ?? null,
    inputSchema: args,
    annotations: { readOnlyHint: true, idempotentHint: false },
    _meta: { app, ui: { resourceUri: page }, "openai/outputTemplate": page, path: routePath(route) },
  };
}

/** A screen's path as OpenAPI's paths say it, its params in braces: `{app}/{section}`. */
export const routePath = (route: Route) => routeOf(route).replace(/\[/g, "{").replace(/\]/g, "}");

/** A screen's path with `args` filled in, the rest after `?`, as its app's page is opened at it. */
export function routeLink(route: Route, args: Record<string, unknown>): string {
  const used: string[] = [];
  let out = "";
  for (const part of routeOf(route).split("/").filter(Boolean)) {
    const param = /^\[(.*)\]$/.exec(part)?.[1];
    let value = part;
    if (param !== undefined) {
      used.push(param);
      const given = args[param];
      value = given === undefined || given === null ? "" : typeof given === "string" ? given : JSON.stringify(given);
    }
    out += `/${formEncoded(value)}`;
  }
  const query = Object.entries(args)
    .filter(([key]) => !used.includes(key))
    .map(([key, value]) => `${formEncoded(key)}=${formEncoded(typeof value === "string" ? value : JSON.stringify(value))}`);
  if (out === "") out = "/";
  return query.length ? `${out}?${query.join("&")}` : out;
}

/** `application/x-www-form-urlencoded`, as Rust's `url::form_urlencoded` writes it. */
const formEncoded = (text: string) => encodeURIComponent(text).replace(/%20/g, "+").replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

// What a value is, as a person reads it.
function kind(v: Json): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  if (typeof v === "string") return "string";
  if (Array.isArray(v)) return "array";
  return "object";
}

const SAID: Record<string, string> = { string: "text", integer: "a whole number", number: "a number", boolean: "true or false", array: "a list", object: "a set of named values" };
const said = (k: string) => SAID[k] ?? "nothing";
const is = (wanted: string, v: Json) => wanted === kind(v) || (wanted === "number" && kind(v) === "integer");
const join = (at: string, part: string) => (at === "" ? part : `${at}/${part}`);
const rare = (at: string, words: string) => (at === "" ? words : `${at}: ${words}`);
const isObject = (v: Json): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `value` is what `schema` says: `null`, or a sentence for each thing that isn't, as a person reads it, in the order
 * ExJsonSchema finds them (keywords and properties alphabetically). */
export function check(schema: Json, value: Json): string | null {
  const wrong: string[] = [];
  walk(schema, value, "", wrong);
  return wrong.length === 0 ? null : wrong.join("\n");
}

function walk(schema: Json, value: Json, at: string, wrong: string[]) {
  if (!isObject(schema)) return;
  const named = (where: string) => (where === "" ? "What's given" : where);
  for (const key of Object.keys(schema).sort()) {
    const rule = schema[key];
    switch (key) {
      case "type": {
        const kinds: string[] = typeof rule === "string" ? [rule] : Array.isArray(rule) ? rule.filter((k) => typeof k === "string") : [];
        if (kinds.length && !kinds.some((k) => is(k, value))) wrong.push(`${named(at)} is ${kinds.map(said).join(" or ")}, not ${said(kind(value))}.`);
        break;
      }
      case "enum":
        if (Array.isArray(rule) && !rule.some((option) => JSON.stringify(option) === JSON.stringify(value))) wrong.push(`${at} is one of ${rule.map((o) => (typeof o === "string" ? o : JSON.stringify(o))).join(", ")}.`);
        break;
      case "required":
        if (isObject(value) && Array.isArray(rule)) {
          const missing = rule.filter((k) => typeof k === "string" && !(k in value)).map((k) => join(at, k));
          if (missing.length) wrong.push(`${missing.join(", ")} ${missing.length === 1 ? "is needed" : "are needed"}.`);
        }
        break;
      case "properties":
        if (isObject(value) && isObject(rule)) for (const name of Object.keys(rule).sort()) if (name in value) walk(rule[name], value[name], join(at, name), wrong);
        break;
      case "additionalProperties":
        if (isObject(value)) {
          const known = isObject(schema.properties) ? schema.properties : null;
          for (const k of Object.keys(value).filter((k) => !known || !(k in known))) {
            if (rule === false) wrong.push(`There's no input named ${join(at, k)}.`);
            else if (isObject(rule)) walk(rule, value[k], join(at, k), wrong);
          }
        }
        break;
      case "items":
        if (Array.isArray(value)) value.forEach((v, i) => walk(rule, v, join(at, String(i)), wrong));
        break;
      case "minimum":
      case "maximum":
      case "exclusiveMinimum":
      case "exclusiveMaximum":
        if (typeof value === "number" && typeof rule === "number") {
          const shown = JSON.stringify(rule);
          if (key === "minimum" && value < rule) wrong.push(`${at} is ${shown} or more.`);
          else if (key === "maximum" && value > rule) wrong.push(`${at} is ${shown} or less.`);
          else if (key === "exclusiveMinimum" && value <= rule) wrong.push(`${at} is more than ${shown}.`);
          else if (key === "exclusiveMaximum" && value >= rule) wrong.push(`${at} is less than ${shown}.`);
        }
        break;
      case "pattern":
        if (typeof rule === "string" && typeof value === "string") {
          let matches = true;
          try {
            matches = new RegExp(rule, "u").test(value);
          } catch {}
          if (!matches) wrong.push(rare(at, `Does not match pattern ${JSON.stringify(rule)}.`));
        }
        break;
      case "const":
        if (JSON.stringify(rule) !== JSON.stringify(value)) wrong.push(rare(at, `Expected data to be ${JSON.stringify(rule)}.`));
        break;
      case "contentEncoding":
        if (rule === "base64" && typeof value === "string" && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) wrong.push(rare(at, "Expected the content to be base64-encoded."));
        break;
      case "minLength":
      case "maxLength":
        if (typeof value === "string" && typeof rule === "number") {
          const length = [...value].length;
          if (key === "minLength" && length < rule) wrong.push(rule === 1 ? `${at} can't be empty.` : `${at} is ${rule} characters or more.`);
          else if (key === "maxLength" && length > rule) wrong.push(`${at} is ${rule} characters or fewer.`);
        }
        break;
      case "minProperties":
      case "maxProperties":
        if (isObject(value) && typeof rule === "number") {
          const length = Object.keys(value).length;
          if (key === "minProperties" && length < rule) wrong.push(rare(at, `Expected a minimum of ${rule} properties but got ${length}`));
          else if (key === "maxProperties" && length > rule) wrong.push(rare(at, `Expected a maximum of ${rule} properties but got ${length}`));
        }
        break;
      case "minItems":
      case "maxItems":
        if (Array.isArray(value) && typeof rule === "number") {
          if (key === "minItems" && value.length < rule) wrong.push(rule === 1 ? `${at} can't be empty.` : `${at} has ${rule} or more.`);
          else if (key === "maxItems" && value.length > rule) wrong.push(`${at} has ${rule} or fewer.`);
        }
        break;
      case "format":
        if (rule === "upload" && typeof value === "string" && !/^uploads\/[0-9a-f]{32}$/.test(value)) {
          wrong.push(`${at} is the name of a file the \`upload\` tool took (\`uploads/…\`), not a path or a file's name. Send the file with \`upload\`, or with \`--${at}-from <path>\` in a command.`);
        }
        if (rule === "date" && typeof value === "string" && !validDate(value)) wrong.push(rare(at, "Expected to be a valid date."));
        break;
      case "anyOf":
      case "oneOf":
        if (Array.isArray(rule)) {
          const fits = rule.map((o, i) => [o, i] as const).filter(([o]) => check(o, value) === null).map(([, i]) => i);
          if (key === "anyOf" && fits.length === 0) wrong.push(rare(at, "Expected any of the schemata to match but none did."));
          else if (key === "oneOf" && fits.length === 0) wrong.push(rare(at, "Expected exactly one of the schemata to match, but none of them did."));
          else if (key === "oneOf" && fits.length > 1) wrong.push(rare(at, `Expected exactly one of the schemata to match, but the schemata at the following indexes did: ${fits.join(", ")}.`));
        }
        break;
    }
  }
}

function validDate(text: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.getUTCFullYear() === Number(match[1]) && date.getUTCMonth() === Number(match[2]) - 1 && date.getUTCDate() === Number(match[3]);
}
