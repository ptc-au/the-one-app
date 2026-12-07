// The network's MCP front door on the edge: answers initialize, server/discover, ping, tools/list, tools/call,
// tasks/*, resources/list|read, events/list|poll|subscribe|unsubscribe, one/event, and one/built directly on Workers.
import tools from "./tools.json";
import { invalidateAccessScope } from "../access.ts";
import { durable } from "../durable.ts";
import { keepDeviceXWing } from "../network.ts";
import { signedBy, step } from "../ask.ts";
import { build as readBuild } from "../deploy/code.ts";
import type { Built } from "../deploy/deploy.ts";
import type { Answer } from "../actor/actor.ts";
import { callDeviceFunction, callDeviceTool, onDevice, pickOnlineDevice, prepareDirectCall, type DirectHandoffSpec } from "../actor/devices.ts";
import { DEVICE_EVENTS, eventsEmit, originOf, ownerOfApp, reaches, stored, Viewer } from "../platform.ts";
import { systemGrantFor } from "../system.ts";
import { asked as hashed, made, type Claim, type Write } from "./writes.ts";
import { capable, EXTENSION, named, required, type Handled } from "./tasks.ts";
import { core } from "./core.ts";
import * as resources from "./resources.ts";
import * as mcp from "./shape.ts";

type Json = any;

/** Parsed JSON-RPC request passed from `mcp.ts`. */
export type Call = { id?: unknown; method: string; params?: Json };

/** Authenticated caller and metadata passed into `front`. */
export type Input = {
  call: Call;
  from: { device: string; user: string | null } | { link: string };
  meta: Json;
  traceparent?: string;
  signal?: AbortSignal;
  ctx?: ExecutionContext;
  message?: string;
  web?: boolean;
};

/** Resolved actor, subject, and `ctx.caller` object for a request. */
export type Principal = { actor: string; subject: string; caller: Json };

type Tool = mcp.Tool;

/** Error message when an unapproved device sends a request. */
export const NOBODY = "This device isn't signed in here. Sign in on it, or approve it from a device of yours.";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Core tool definitions from `tools.json`. */
const CORE = tools as Json[];
const coreTool = (name: string) => CORE.find((tool) => tool.name === name);

/** Converts a sharing link into its tuple holder identifier (`<owner>/links/<sha256>`). */
export async function linkHolder(link: string): Promise<string> {
  const parts = link.split("/");
  const owner = parts[0] === "network" ? "network" : (parts[0] === "users" || parts[0] === "groups") && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(link)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return owner ? `${owner}/links/${hash}` : `links/${hash}`;
}

/** Whether `who` is a sharing link's holder. */
export const isLink = (who: string) => who.startsWith("links/") || who.includes("/links/");

/** Resolves the caller's principal and verifies their published X-Wing key if present. */
async function principal(input: Input): Promise<Principal | { refused: string } | null> {
  const { meta } = input;
  const actor = "link" in input.from ? await linkHolder(input.from.link) : input.from.user;
  if (!actor) return null;
  const subject = "device" in input.from && typeof meta?.subject === "string" ? meta.subject : actor;
  if (actor !== subject) {
    if (isLink(actor)) return { refused: "A sharing link's holder asks for nobody else" };
    if (!(subject === "network" || subject.startsWith("groups/") || subject.startsWith("users/"))) return { refused: "A request is for a user, a group or the network: users/<name>, groups/<name> or network" };
  }
  if (isLink(actor)) return { actor, subject, caller: { kind: "link", link: actor } };
  const device = "device" in input.from ? input.from.device : undefined;
  const said = meta?.["io.modelcontextprotocol/clientInfo"]?.name;
  const caller: Json = { kind: "person", user: actor };
  if (device) caller.device = device;
  caller.agent = typeof said === "string" && !["one-app", "one-web", "one-cli"].includes(said);
  caller.client = {
    name: said ?? null,
    web: input.web !== false,
    direct: input.web === false && meta?.direct === true,
    signed: typeof meta?.["one/signed"] === "object" && meta["one/signed"] !== null ? meta["one/signed"] : null,
  };
  const xWing = device ? await published(device, meta?.x_wing) : null;
  if (xWing) caller.xWing = xWing;
  return { actor, subject, caller };
}

/** Verifies the Ed25519 signature over a device's published X-Wing public key. */
async function published(device: string, said: unknown): Promise<string | null> {
  if (typeof said !== "string") return null;
  try {
    const bytes = Uint8Array.from(atob(said), (c) => c.charCodeAt(0));
    if (bytes.length < 1216 + 64) return null;
    const [key, signature] = [bytes.subarray(0, 1216), bytes.subarray(1216, 1216 + 64)];
    const signed = new Uint8Array([...encoder.encode("one/encryption/2/x-wing\n"), ...key]);
    const hex = [...signature].map((b) => b.toString(16).padStart(2, "0")).join("");
    return (await signedBy(device, hex, signed)) ? said : null;
  } catch {
    return null;
  }
}

type OfDeploy = {
  apps(): Promise<{ apps: Built[]; workers: string[] }>;
  app(name: string): Promise<Built | null>;
  of(name: string): Promise<{ app: Built; tool: string; workers: boolean } | null>;
};

/** Settled-value isolate cache for deployed apps metadata, avoiding a `Deploy` DO call on every MCP request. */
const DEPLOY_TTL = 30_000;
let appsCache: { value: { apps: Built[]; workers: string[] }; until: number } | undefined;

export function clearDeployCache() {
  appsCache = undefined;
}

async function deployedApps(env: Env): Promise<{ apps: Built[]; workers: string[] }> {
  const now = Date.now();
  if (appsCache && appsCache.until > now) return appsCache.value;
  const value = await durable(env.DEPLOY, "network", (deploy) => (deploy as unknown as OfDeploy).apps());
  appsCache = { value, until: now + DEPLOY_TTL };
  return value;
}

async function deployedApp(env: Env, name: string): Promise<Built | null> {
  const { apps } = await deployedApps(env);
  return apps.find((a) => a.name === name) ?? null;
}

async function deployedOf(env: Env, name: string): Promise<{ app: Built; tool: string; workers: boolean } | null> {
  const { apps } = await deployedApps(env);
  const app = apps
    .filter((a) => name.length > a.name.length + 1 && name.startsWith(a.name) && name[a.name.length] === "_")
    .sort((a, b) => b.name.length - a.name.length)[0];
  return app ? { app, tool: name.slice(app.name.length + 1), workers: true } : null;
}

/** Checks whether `who.actor` may act for `who.subject` (member of the group or network). */
const acts = (env: Env, who: Principal) => (who.actor === who.subject ? Promise.resolve(null) : reaches(env, who.actor, "member", who.subject));

const toolOf = (app: Built, name: string): Tool | undefined => app.described?.tools.find((t) => (t.name ?? t.export) === name);
const routeOf = (app: Built, name: string) => app.routes.find((route) => mcp.routeTool(route) === name);
const buildVersion = (env: Env) => env.VERSION;

/** Core tools that run as MCP tasks when the client supports tasks. */
export const OWN = ["execute", "deploy", "apps_update", "update"];

const PROTOCOL_VERSION = "2025-06-18";
const EVENTS_PAGE = 100;

/** MCP methods answered directly by `front`. */
export const METHODS = [
  "ping",
  "initialize",
  "server/discover",
  "tools/list",
  "tools/call",
  "tasks/get",
  "tasks/update",
  "tasks/cancel",
  "resources/list",
  "resources/read",
  "events/list",
  "events/poll",
  "events/subscribe",
  "events/unsubscribe",
  "one/event",
  "one/built",
];

/** Methods a sharing link's holder may call. */
const BY_LINK = ["ping", "initialize", "server/discover", "tools/list", "tools/call", "resources/list", "resources/read"];

const capabilities = () => ({ tools: {}, resources: {}, extensions: { [EXTENSION]: {}, "io.modelcontextprotocol/events": {} } });
const serverInfo = (env: Env) => ({ name: "one-edge", version: env.VERSION });

function missingError(id: unknown, why: string) {
  return { jsonrpc: "2.0", id, error: { code: -32000, message: why, data: mcp.status(5, why, "NOT_FOUND") } };
}

/** Handles an MCP JSON-RPC request on the edge, or returns `null` if the method is not handled here. */
export async function front(env: Env, input: Input): Promise<string | null> {
  const { call } = input;
  if (!METHODS.includes(call.method)) return null;
  if (!("id" in call)) return null;
  if (call.method === "ping") return JSON.stringify(mcp.reply(call.id, {}));
  const who = await principal(input);
  if (!who) return JSON.stringify(mcp.nobody(call.id, NOBODY));
  if ("refused" in who) return JSON.stringify(mcp.error(call.id, -32001, who.refused));
  if (who.caller?.kind === "person" && who.caller.device && who.caller.xWing && who.actor.startsWith("users/")) {
    const record = keepDeviceXWing(env, who.actor, who.caller.device, who.caller.xWing).catch((error) =>
      console.log(JSON.stringify({ telemetry: { error: `Failed to persist device x_wing: ${String(error)}` } })),
    );
    if (input.ctx) input.ctx.waitUntil(record);
    else await record;
  }
  const why = await acts(env, who);
  if (why) return JSON.stringify(mcp.error(call.id, -32001, why));
  const link = isLink(who.actor);
  if (link && !BY_LINK.includes(call.method)) return JSON.stringify(mcp.error(call.id, -32001, `A sharing link's holder doesn't ask for ${call.method}`));
  switch (call.method) {
    case "initialize":
      return JSON.stringify(mcp.reply(call.id, { protocolVersion: call.params?.protocolVersion ?? PROTOCOL_VERSION, capabilities: capabilities(), serverInfo: serverInfo(env) }));
    case "server/discover":
      return JSON.stringify(mcp.reply(call.id, { resultType: "complete", supportedVersions: [PROTOCOL_VERSION], capabilities: capabilities(), _meta: { "io.modelcontextprotocol/serverInfo": serverInfo(env) } }));
    case "tools/list": {
      const listed = await toolList(env, input, who, link, input.meta?.mode);
      return JSON.stringify(mcp.reply(call.id, { tools: listed }));
    }
    case "resources/list":
      return JSON.stringify(mcp.reply(call.id, { resources: await resources.list(env, await seeing(env, who)) }));
    case "resources/read": {
      const uri = String(call.params?.uri ?? "");
      // App Store icons are shown for store apps before the user adds them to their library.
      const contents = await resources.read(env, uri, await seeing(env, who, uri.startsWith("ui://icons/")));
      return JSON.stringify(contents ? mcp.reply(call.id, { contents: [contents] }) : mcp.error(call.id, -32002, "There's no such resource."));
    }
    case "tools/call":
      return called(env, input, who, link);
    case "events/list":
      return eventsList(env, call.id, call.params ?? {}, who);
    case "events/poll":
    case "events/subscribe":
    case "events/unsubscribe":
      return eventsCall(env, call.id, call.method.slice("events/".length) as "poll" | "subscribe" | "unsubscribe", call.params ?? {}, who);
    case "one/event":
      return deviceEvent(env, call.id, call.params ?? {}, who);
    case "one/built":
      return builtForDevice(env, call.id, call.params ?? {}, who);
    default:
      return tasks(env, input, who, link);
  }
}

/** Handles `tasks/get`, `tasks/update`, and `tasks/cancel` against the subject's `Tasks` DO. */
async function tasks(env: Env, input: Input, who: Principal, link: boolean): Promise<string> {
  const { call } = input;
  const params = call.params ?? {};
  if (!capable(params)) return JSON.stringify(required(call.id));
  if (link || typeof params.taskId !== "string") return JSON.stringify(mcp.error(call.id, -32602, "Failed to retrieve task: Task not found"));
  const task = named(params.taskId);
  if (!task || task.subject !== who.subject) return JSON.stringify(mcp.error(call.id, -32602, "Failed to retrieve task: Task not found"));
  const handled: Handled = await durable(env.TASKS, task.subject, (t) => t.handle(call.method.slice("tasks/".length), params.taskId, who.actor) as unknown as Promise<Handled>);
  if ("result" in handled) return JSON.stringify(mcp.reply(call.id, handled.result));
  if ("gone" in handled) return JSON.stringify(mcp.error(call.id, -32602, handled.gone));
  return JSON.stringify(mcp.error(call.id, -32602, "Failed to retrieve task: Task not found"));
}

/** Deployed apps visible to `who` (plus App Store apps when `includeStore` is set for icon reads). */
async function seeing(env: Env, who: Principal, includeStore = false): Promise<Built[]> {
  const { apps } = await deployedApps(env);
  const viewer = new Viewer(env, who.subject);
  return (await Promise.all(apps.map(async (app) => ((includeStore && stored(app)) || (await viewer.sees(app)) ? app : null)))).filter((app): app is Built => app !== null);
}

/** `tools/list`: One Core's tools plus every visible app's tools and screen routes. */
async function toolList(env: Env, _input: Input, who: Principal, link: boolean, mode: string | undefined): Promise<Json[]> {
  const out: Json[] = [];
  for (const app of (await seeing(env, who)).filter((app) => app.described)) {
    for (const tool of app.described!.tools.filter((t) => t.internal !== true && (!link || t.byLink === true))) {
      const listed = mcp.listedTool(app.name, tool);
      const route = routeOf(app, tool.name ?? tool.export);
      if (route) {
        const screen = mcp.listedRoute(app.name, route, buildVersion(env));
        listed.inputSchema.properties.show = screen.inputSchema.properties.show;
        for (const key of ["ui", "openai/outputTemplate", "path"]) listed._meta[key] = screen._meta[key];
      }
      out.push(listed);
    }
    if (!link) for (const route of app.routes.filter((r) => !toolOf(app, mcp.routeTool(r)))) out.push(mcp.listedRoute(app.name, route, buildVersion(env)));
  }
  if (link) return [...CORE.filter((t) => t._meta?.byLink === true), ...out];
  const code = mode === "code";
  const own = CORE.filter((t) => (code ? ["search", "execute", "call", "skills"].includes(t.name) : !["search", "execute", "call"].includes(t.name) || t.name === "skills"));
  return code ? own : [...own, ...out];
}

type Found =
  | { missing: true }
  | { core: string; def: Tool; app?: string }
  | { app: Built; tool: string; def: Tool | undefined; route: mcp.Route | undefined };

function coreDef(name: string): { def: Tool; app?: string } | undefined {
  const tool = coreTool(name);
  if (!tool) return undefined;
  return {
    app: typeof tool._meta?.app === "string" ? tool._meta.app : undefined,
    def: {
      export: name,
      kind: tool.annotations?.readOnlyHint === true ? "query" : "mutation",
      args: tool.inputSchema,
      returns: tool.outputSchema,
      idempotent: tool.annotations?.idempotentHint === true,
      noStore: tool._meta?.noStore === true,
      byLink: tool._meta?.byLink === true,
      taskSupport: OWN.includes(name) ? "optional" : undefined,
      changes: undefined,
    } as Tool,
  };
}

/** Resolves a tool name to a core tool, a visible app tool/route, or missing. */
async function found(env: Env, who: Principal, name: string): Promise<Found> {
  const own = coreDef(name);
  if (own) return { core: name, def: own.def, app: own.app };
  const of = await deployedOf(env, name);
  if (!of || !of.app.described || of.app.error) return { missing: true };
  const { app, tool } = of;
  const tooled = toolOf(app, tool);
  const route = routeOf(app, tool);
  if (!tooled && !route) return { missing: true };
  if (!(await new Viewer(env, who.subject).sees(app))) return { missing: true };
  return { app, tool, def: tooled, route };
}

const definition = (tool: Found): Tool | undefined => ("missing" in tool ? undefined : tool.def);

/** `tools/call`: dispatches a core tool or app tool, applying tasks and write idempotency. */
async function called(env: Env, input: Input, who: Principal, link: boolean): Promise<string> {
  const { call } = input;
  const params = call.params ?? {};
  const name = typeof params.name === "string" ? params.name : "";
  if (link) {
    const own = coreTool(name);
    if (own && own._meta?.byLink !== true) {
      return JSON.stringify(mcp.reply(call.id, mcp.failure(JSON.stringify({ name: "RefusedError", message: `${name} isn't a tool that a sharing link's holder calls` }))));
    }
  }
  const tool = await found(env, who, name);
  if ("missing" in tool) return JSON.stringify(mcp.reply(call.id, mcp.failed(`There's no tool ${name}.`, 2)));
  if (link && "app" in tool && !tool.def) {
    return JSON.stringify(mcp.reply(call.id, mcp.failure(JSON.stringify({ name: "RefusedError", message: `${name} isn't a tool that a sharing link's holder calls` }))));
  }
  const answer = async () => JSON.stringify({ jsonrpc: "2.0", id: call.id, ...(await outcome(env, input, who, link, tool, params)) });
  const def = definition(tool);
  const support = def?.taskSupport;
  if (support && !link && who.caller.kind === "person" && !input.meta?.app) {
    if (capable(params)) {
      const { signal: _s, ctx: _c, ...held } = input;
      return JSON.stringify(mcp.reply(call.id, await durable(env.TASKS, who.subject, (t) => (t as unknown as { start(held: unknown, who: unknown): Promise<Json> }).start(held, who), { repeat: false })));
    }
    if (support === "required") return JSON.stringify(required(call.id));
  }
  const write = writes(params, name, def, who, input);
  return write ? keyed(env, call.id, write, answer) : answer();
}

/** Invokes a tool call inside a `Tasks` DO. */
export async function invoked(env: Env, input: Input, who: Principal): Promise<Outcome> {
  const params = input.call.params ?? {};
  const tool = await found(env, who, String(params.name));
  if ("missing" in tool) return { result: mcp.failed(`There's no tool ${params.name}.`, 2) };
  return outcome(env, input, who, isLink(who.actor), tool, params);
}

type Outcome = { result?: Json; error?: { code: number; message: string; data?: unknown } };

async function outcome(env: Env, input: Input, who: Principal, link: boolean, tool: Found, params: Json): Promise<Outcome> {
  if ("missing" in tool) return { result: mcp.failed(`There's no tool ${params.name}.`, 2) };
  if ("core" in tool) {
    const result = await core(env, tool.core, params.arguments ?? {}, {
      input,
      who,
      link,
      tools: (mode) => toolList(env, input, who, link, mode),
      call: (name, args) => scripted(env, input, who, link, name, args),
      seen: () => seeing(env, who),
    });
    if (!result) return { result: mcp.failed(`There's no tool ${tool.core}.`, 2) };
    if (tool.def.noStore === true) mcp.meta(result).noStore = true;
    if (result.isError !== true && tool.def.kind === "mutation") {
      if (tool.app) notifyChanged(env, input, tool.app, undefined, who, false, false);
      else if (tool.core === "library_add" || tool.core === "library_remove") notifyChanged(env, input, "app-store", undefined, who, false, false);
    }
    return { result };
  }
  return { result: await answering(env, input, who, link, tool.app, tool.tool, tool.def, tool.route, params) };
}

/** Nested tool call from `execute` or `call`, running as the same principal. */
async function scripted(env: Env, input: Input, who: Principal, link: boolean, name: string, args: Json): Promise<Json> {
  const params = { name, arguments: args };
  const inner: Input = { ...input, call: { id: input.call.id, method: "tools/call", params } };
  const tool = await found(env, who, name);
  const done = await outcome(env, inner, who, link, tool, params);
  if (!("missing" in tool) && tool.def?.kind !== "query") invalidateAccessScope();
  return done.error ? mcp.failed(done.error.message, 2) : done.result;
}

/** Formats an app tool's answer (or route open) as an MCP `tools/call` result. */
async function answering(env: Env, input: Input, who: Principal, link: boolean, app: Built, tool: string, def: Tool | undefined, route: mcp.Route | undefined, params: Json): Promise<Json> {
  const name = params.name as string;
  let args: Json = params.arguments ?? {};
  let show: Json;
  if (args && typeof args === "object" && !Array.isArray(args) && "show" in args) {
    ({ show, ...args } = args);
  }
  if (route && !def) return opened(app, route, name, args, show);
  const began = Date.now();
  const called = await run(env, input, who, link, app, tool, def!, args);
  span(env, input, app.name, tool, who, called, began);
  const unkept = (result: Json) => {
    if (def!.noStore === true) mcp.meta(result).noStore = true;
    return result;
  };
  if ("error" in called) {
    const parsed = (() => {
      try {
        return JSON.parse(called.error);
      } catch {
        return null;
      }
    })();
    return unkept(parsed?.name === "InvalidInput" ? mcp.invalid(String(parsed.message ?? "")) : mcp.failure(called.error));
  }
  changed(env, input, app, def!, who);
  const answer = called.value;
  if (answer && typeof answer === "object" && "$direct" in answer) {
    const result: Json = { content: [], _meta: { "one/direct": answer.$direct, noStore: true } };
    return result;
  }
  const refresh = typeof answer?.refresh === "number" && answer.refresh > 0 ? answer.refresh : undefined;
  const result = unkept(mcp.answered(answer));
  const widget = widgetOf(app, def!);
  if (!route && !widget) return result;
  const meta = mcp.meta(result);
  meta.tool = name;
  meta.show = show ?? false;
  if (who.subject !== who.actor) meta.subject = who.subject;
  if (widget) {
    meta.page = "home-screen/client/widget.html";
    meta.widget = widget;
    if (refresh) meta.maxAge = refresh;
  } else if (route) {
    meta.page = `${app.name}/client/index.html`;
    meta.path = mcp.routeLink(route, args && typeof args === "object" ? args : {});
  }
  return result;
}

function widgetOf(app: Built, def: Tool) {
  const widget = (app.described?.app.widgets as Json[] | undefined)?.find((w) => w.query === def.export);
  return widget ? { name: widget.name ?? app.described!.app.title, sizes: widget.sizes } : null;
}

function opened(app: Built, route: mcp.Route, name: string, args: Json, show: Json): Json {
  const given = args && typeof args === "object" ? args : {};
  if (route.args) {
    const wrong = mcp.check(route.args, given);
    if (wrong) return mcp.invalid(wrong);
  }
  const link = mcp.routeLink(route, given);
  const result = mcp.answered({ path: link });
  const meta = mcp.meta(result);
  meta.page = `${app.name}/client/index.html`;
  meta.path = link;
  meta.tool = name;
  meta.show = show ?? false;
  return result;
}

const refused = (why: string) => JSON.stringify({ name: "RefusedError", message: why });

/** Validates inputs, enforces permissions, runs the app function on a device or `AppActor`, and validates outputs. */
async function run(env: Env, input: Input, who: Principal, link: boolean, app: Built, tool: string, def: Tool, args: Json): Promise<{ value: any } | { error: string }> {
  const name = `${app.name}_${tool}`;
  if (def.internal === true) return { error: refused(`There's no tool ${name}.`) };
  if (link && def.byLink !== true) return { error: refused(`${name} isn't a tool that a sharing link's holder calls`) };
  if (args === null || args === undefined) args = {};
  const wrong = mcp.check(def.args, args);
  if (wrong) return { error: JSON.stringify({ name: "InvalidInput", message: wrong }) };
  if (who.actor !== who.subject) {
    const why = await reaches(env, who.actor, def.kind === "query" ? "viewer" : "editor", `${who.subject}/made/${app.name}`);
    if (why) return { error: refused(why) };
  }
  let answer: Answer;
  const timeoutMs = typeof input.meta?.timeout === "number" ? input.meta.timeout : undefined;
  if (onDevice(app, def)) {
    const grant = await systemGrantFor(env, app);
    if (!grant.system && !app.trusted) {
      return { error: refused(`${name} runs on a device, which requires system app approval in Settings.`) };
    }
    const whose = { app: app.name, subject: who.subject, actor: who.actor, caller: who.caller };
    try {
      const device = await pickOnlineDevice(env, whose, name, args);
      const spec: DirectHandoffSpec = { kind: "function", device, app: app.name, export: def.export, code: app.ui, args, subject: who.subject, caller: who.caller };
      const handoff = who.caller?.client?.direct === true ? await prepareDirectCall(env, whose, spec, timeoutMs) : null;
      answer = handoff ? { value: { $direct: handoff } } : { value: await callDeviceFunction(env, app, def.export, args, device, whose, input.signal) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      answer = { error: message.startsWith("{") ? message : JSON.stringify({ name: "Error", message }) };
    }
  } else {
    const actor = ownerOfApp(app, who.subject);
    const call = { app: app.name, owner: app.owner, code: app.code, name: actor, prefix: "", export: def.export, args, subject: who.subject, caller: who.caller };
    answer = await durable(env.ACTORS, `${app.name}/${actor}`, (a) => a.run(call) as unknown as Promise<Answer>, { repeat: false }).catch((error: Error): Answer => ({
      error: JSON.stringify({ name: "Error", message: `${app.name}'s Actor on Workers failed: ${error.message}` }),
    }));
    if ("value" in answer && answer.value && typeof answer.value === "object" && "$handoff" in (answer.value as Record<string, unknown>)) {
      const spec = (answer.value as { $handoff: DirectHandoffSpec }).$handoff;
      const whose = { app: app.name, subject: who.subject, actor: who.actor, caller: who.caller };
      try {
        const handoff = await prepareDirectCall(env, whose, spec, timeoutMs);
        if (handoff) {
          answer = { value: { $direct: handoff } };
        } else if (spec.kind === "function") {
          answer = { value: await callDeviceFunction(env, app, spec.export, spec.args, spec.device, whose, input.signal) };
        } else {
          answer = { value: await callDeviceTool(env, spec.tool, spec.args, spec.device, whose, input.signal) };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        answer = { error: message.startsWith("{") ? message : JSON.stringify({ name: "Error", message }) };
      }
    }
  }
  if ("error" in answer) return answer;
  const value = answer.value as Json;
  if (value && typeof value === "object" && "$direct" in value) return { value };
  if (def.returns && typeof def.returns === "object" && !(value && typeof value === "object" && "$file" in value)) {
    const structured = value && typeof value === "object" && "$result" in value ? value.$result.structuredContent : typeof value === "string" ? { text: value } : value;
    const wrong = mcp.check(def.returns, structured);
    if (wrong) {
      const why = `${name} answered what its returns don't say, which is its app's to fix:\n${wrong}`;
      console.log(`edge: ${why}`);
      return { error: JSON.stringify({ name: "Error", message: why }) };
    }
  }
  return { value };
}

function span(_env: Env, input: Input, app: string, tool: string, who: Principal, ended: { value: unknown } | { error: string }, began: number) {
  let outcome = "ok";
  let error: string | undefined;
  if ("error" in ended) {
    let name: unknown;
    try {
      name = JSON.parse(ended.error)?.name;
    } catch {}
    if (name === "RefusedError" || name === "InvalidInput") outcome = "refused";
    else [outcome, error] = ["error", ended.error.slice(0, 1000)];
  }
  step(input.traceparent, `${app} ${tool}`, began, { "one.app": app, "one.tool": tool, "one.for": isLink(who.actor) ? "link" : who.subject, "one.outcome": outcome }, error);
}

function notifyChanged(_env: Env, _input: Input, _app: string, _changes: unknown, _who: Principal, _agentFiles: boolean, _ownNetwork: boolean) {}

function changed(env: Env, input: Input, app: Built, def: Tool, who: Principal) {
  if (def.kind !== "mutation") return;
  notifyChanged(
    env,
    input,
    app.name,
    def.changes,
    who,
    !!app.described?.triggers.some((t) => t.kind === "hook" && t.hook === "agent_files"),
    app.described?.app.own === "network",
  );
}

// --- MCP events/*, one/event, and one/built ---

function givenShort(value: unknown): string {
  const text = JSON.stringify(value ?? null);
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

const deliveryOf = (event: Json): string[] =>
  Array.isArray(event?.delivery) ? event.delivery.filter((m: unknown): m is string => typeof m === "string") : ["poll", "webhook"];

async function eventsList(env: Env, id: unknown, params: Json, who: Principal): Promise<string> {
  const apps = await seeing(env, who);
  const events: Json[] = [];
  for (const app of apps) {
    for (const event of (app.described?.app.events as Json[] | undefined) ?? []) {
      events.push({
        name: `${app.name}.${event.name ?? ""}`,
        description: event.description,
        delivery: deliveryOf(event),
        inputSchema: event.filter,
        payloadSchema: event.payload,
      });
    }
  }
  for (const event of DEVICE_EVENTS) {
    events.push({
      name: `device.${event.name}`,
      description: event.description,
      delivery: deliveryOf(event),
      inputSchema: event.filter,
      payloadSchema: event.payload,
    });
  }
  events.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  let filtered = events;
  if (params.cursor !== undefined && params.cursor !== null) {
    if (typeof params.cursor !== "string") {
      return JSON.stringify(mcp.error(id, -32602, `A cursor is one events/list gave, and ${givenShort(params.cursor)} isn't.`));
    }
    filtered = events.filter((e) => String(e.name) > params.cursor);
  }
  const page = filtered.slice(0, EVENTS_PAGE);
  const result: Json = { resultType: "complete", events: page };
  if (filtered.length > EVENTS_PAGE) result.nextCursor = page[EVENTS_PAGE - 1]!.name;
  return JSON.stringify(mcp.reply(id, result));
}

async function declaredEvent(env: Env, name: string, subject: string): Promise<{ app: string; event: string; schema: Json } | { missing: string }> {
  const missing = () => ({ missing: `There's no event ${name} for ${subject}. events/list says the events there are.` });
  const dot = name.indexOf(".");
  if (dot <= 0) return missing();
  const [app, event] = [name.slice(0, dot), name.slice(dot + 1)];
  if (app === "device") {
    const found = DEVICE_EVENTS.find((e) => e.name === event);
    return found ? { app: "device", event, schema: found } : missing();
  }
  const built = await deployedApp(env, app);
  const found = (built?.described?.app.events as Json[] | undefined)?.find((e) => e.name === event);
  return found ? { app: built!.name, event, schema: found } : missing();
}

async function eventsCall(env: Env, id: unknown, op: "poll" | "subscribe" | "unsubscribe", params: Json, who: Principal): Promise<string> {
  if (typeof params.name !== "string" || params.name.length === 0) {
    return JSON.stringify(mcp.error(id, -32602, `An event is named <app>.<event>, as events/list gives it, and this is ${givenShort(params.name)}.`));
  }
  const name = params.name;
  const subject = who.subject || "network";
  const found = await declaredEvent(env, name, subject);
  if ("missing" in found) return JSON.stringify(missingError(id, found.missing));

  const args = op === "subscribe" ? { params, declared: found.schema } : { params };
  const answer = (await durable(env.ACTORS, `${found.app}/events/${subject}`, (actor) =>
    actor.run({ app: found.app, code: "", name: `events/${subject}`, prefix: "", export: op, args, subject, caller: who.caller }),
  )) as { value?: Json; error?: string };

  if ("error" in answer && typeof answer.error === "string") {
    try {
      const parsed = JSON.parse(answer.error) as { name?: string; code?: number; message?: string };
      if (parsed?.name === "Failed") {
        const code = typeof parsed.code === "number" ? parsed.code : -32603;
        const msg = parsed.message ?? answer.error;
        return JSON.stringify(code === -32000 ? missingError(id, msg) : mcp.error(id, code, msg));
      }
      return JSON.stringify(mcp.error(id, -32603, parsed?.message ?? answer.error));
    } catch {
      return JSON.stringify(mcp.error(id, -32603, answer.error));
    }
  }

  // Keep edge outage alert recipients in sync when subscriptions to alert_firing / alert_resolved change.
  if ((op === "subscribe" || op === "unsubscribe") && subject === "network" && (found.event === "alert_firing" || found.event === "alert_resolved")) {
    await syncAlertSubscriptions(env, found.app).catch((error) => console.log(`edge: alert subscriptions sync failed: ${error}`));
  }

  return JSON.stringify(mcp.reply(id, answer.value));
}

async function syncAlertSubscriptions(env: Env, app: string) {
  const names = [`${app}.alert_firing`, `${app}.alert_resolved`];
  const found = (await durable(env.ACTORS, `${app}/events/network`, (actor) =>
    actor.run({ app, code: "", name: "events/network", prefix: "", export: "subscribers", args: { names }, subject: "network", caller: null }),
  )) as { value?: unknown; error?: string };
  if ("error" in found && typeof found.error === "string") return;
  const address = await originOf(env);
  await durable(env.PRESENCE, "network", (p) => p.subscribed((found.value as any) ?? [], address));
}

async function deviceEvent(env: Env, id: unknown, params: Json, who: Principal): Promise<string> {
  const device = who.caller.kind === "person" && typeof who.caller.device === "string" ? who.caller.device : null;
  if (!device) return JSON.stringify(mcp.error(id, -32000, "Only a device reports its own events."));
  if (typeof params.name !== "string" || params.name.length === 0) {
    return JSON.stringify(mcp.error(id, -32602, `An event is named <app>.<event>, as events/list gives it, and this is ${givenShort(params.name)}.`));
  }
  const name = params.name;
  if (!name.startsWith("device.")) {
    return JSON.stringify(mcp.error(id, -32602, `A device event is named device.<event>, and ${givenShort(params.name)} isn't one.`));
  }
  const subject = who.subject || "network";
  const found = await declaredEvent(env, name, subject);
  if ("missing" in found) return JSON.stringify(missingError(id, found.missing));
  if (params.data !== undefined && params.data !== null && (typeof params.data !== "object" || Array.isArray(params.data))) {
    return JSON.stringify(mcp.error(id, -32602, `A device event's data is an object, and this is ${givenShort(params.data)}.`));
  }
  const data = { ...(params.data ?? {}), device };
  const wrong = mcp.check(found.schema.payload, data);
  if (wrong) return JSON.stringify(mcp.error(id, -32602, wrong));
  try {
    await eventsEmit(
      env,
      { app: "device", subject: who.subject, actor: who.actor, caller: who.caller },
      { event: found.event, payload: data, idempotencyKey: typeof params.idempotencyKey === "string" ? params.idempotencyKey : undefined },
    );
    return JSON.stringify(mcp.reply(id, { ok: true }));
  } catch (error) {
    return JSON.stringify(mcp.error(id, -32603, error instanceof Error ? error.message : String(error)));
  }
}

async function builtForDevice(env: Env, id: unknown, params: Json, who: Principal): Promise<string> {
  const appName = typeof params.app === "string" ? params.app : "";
  const built = await deployedApp(env, appName);
  if (!built || (await new Viewer(env, who.subject).sees(built)) === null) {
    return JSON.stringify(mcp.error(id, -32000, `There's no app ${appName} on this network`));
  }
  const archive = await readBuild(env, built.owner, built.name, built.code);
  if (!archive || !archive["build.json"]) {
    return JSON.stringify(mcp.error(id, -32000, `${appName}'s build isn't kept`));
  }
  const manifest = JSON.parse(decoder.decode(archive["build.json"])) as { entry: string; bindings: Record<string, string[]> };
  const files: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(archive)) {
    if (path === "build.json" || path.startsWith("client/")) continue;
    files[path] = bytes.toBase64();
  }
  return JSON.stringify(mcp.reply(id, { code: built.ui, entry: manifest.entry, bindings: manifest.bindings, files }));
}

// --- Write idempotency ---

function writes(params: Json, name: string, def: Tool | undefined, who: Principal, input: Input): Write | null {
  const key = params._meta?.idempotencyKey;
  if (typeof key !== "string") return null;
  if (!def || def.kind === "query" || def.idempotent === true) return null;
  const device = "device" in input.from ? input.from.device : null;
  const web = who.caller.client?.web === true;
  return { key, actor: who.actor, name, args: params.arguments, secret: def.noStore === true, to: device && !web ? { device, xWing: who.caller.xWing ?? null } : null };
}

async function keyed(env: Env, id: unknown, write: Write, answer: () => Promise<string>): Promise<string> {
  const notRun = (code: number, reason: string, why: string) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: why, data: mcp.status(code, why, reason) } });
  if (!made(write.key)) return notRun(3, "INVALID_PARAMS", "An idempotency key is when it was made, in milliseconds since 1970 (13 digits), a -, and 16 to 64 random letters, digits, - or _.");
  const asked = await hashed(write.name, write.args);
  const claim: Claim | { kind: "failed"; why: string } = await durable(env.WRITES, write.actor || "network", (w) => w.claim(write.key, write.actor, asked) as unknown as Promise<Claim>, { repeat: false }).catch((error: Error) => ({ kind: "failed" as const, why: String(error.message ?? error) }));
  switch (claim.kind) {
    case "answer":
      return JSON.stringify({ jsonrpc: "2.0", id, ...claim.answered });
    case "sealed":
      return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [], _meta: { sealed: claim.sealed } } });
    case "not_run":
      return notRun(claim.code, claim.reason, claim.why);
    case "failed":
      return notRun(14, "WRITE_NOT_RUN", `This wasn't done, as its idempotency key couldn't be kept: ${claim.why}`);
  }
  const response = await answer();
  const parsed = JSON.parse(response) as { result?: { _meta?: Record<string, unknown> }; error?: unknown };
  if (parsed.result?._meta?.["one/direct"]) {
    await durable(env.WRITES, write.actor || "network", (w) => w.release(write.key, write.actor)).catch(() => {});
    return response;
  }
  const answered = { ...(parsed.result !== undefined && { result: parsed.result }), ...(parsed.error !== undefined && { error: parsed.error }) };
  const sealed = write.secret && write.to && env.WHO?.sealedTo ? await env.WHO.sealedTo(write.to.device, write.to.xWing ?? "", `one/writes/1/answer\n${write.key}`, JSON.stringify(answered)).catch(() => null) : null;
  await durable(env.WRITES, write.actor || "network", (w) => w.keep(write.key, write.actor, asked, write.secret ? null : answered, sealed)).catch((error) => console.log(`edge: what a write answered wasn't kept, so asked again it says it's still running: ${error}`));
  return response;
}
