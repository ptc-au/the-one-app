// The network's front door for an app's tools (all-Workers step 5): what a client asks of the network over MCP, answered here
// where it can be, with no server in the path. Who asked is the edge's to say (`mcp.ts`), permissions are the `Permissions` object's, the apps
// and what they list are the `Deploy` object's (`deploy/deploy.ts`), and an app's code runs in its Actor (`actor/actor.ts`). A request
// that needs a server is `null`, and `mcp.ts` passes it on: One Core's own tools, an app that doesn't run on Workers yet (`apps_move_data`),
// one whose tools the edge couldn't list, and one that runs on a device (`placement`).
import tools from "../../runtime/src/serve/tools.json";
import { durable } from "../durable.ts";
import { signedBy } from "../ask.ts";
import { forward, step } from "../origin.ts";
import { readBlob } from "../network.ts";
import type { Built } from "../deploy/deploy.ts";
import type { Answer } from "../actor/actor.ts";
import { asked as hashed, made, type Claim, type Write } from "./writes.ts";
import { capable, EXTENSION, named, required, type Handled } from "./tasks.ts";
import { core, ported } from "./core.ts";
import * as resources from "./resources.ts";
import * as mcp from "./shape.ts";

type Json = any;

/** The JSON-RPC request, as `mcp.ts` has parsed it. */
export type Call = { id?: unknown; method: string; params?: Json };

/** What the front door is given of a request: who the edge says it's from, and what it said of itself. */
export type Input = {
  call: Call;
  /** The device it's from, with whose it is (`users/<name>`) as the app that signs people in says; or a sharing link's holder. */
  from: { device: string; user: string | null } | { link: string };
  /** The `_meta` the client sent. */
  meta: Json;
  /** The `traceparent` of the request's span. */
  traceparent?: string;
  /** The client going away, which stops a call that waits on it. */
  signal?: AbortSignal;
  /** What a call that goes on after it's answered (the notification that something changed) is kept alive by. */
  ctx?: ExecutionContext;
  /** The request as a server is passed it (`mcp.ts`'s `forward`), for a tool only a server has. */
  message?: string;
};

/** Who a call is by and for, and who made it, as `ctx.caller` says it (`Principal` in `core/runtime/src/serve/mod.rs`). */
export type Principal = { actor: string; subject: string; caller: Json };

type Tool = mcp.Tool;

/** Why a request by a device that's nobody's is refused. */
const NOBODY = "This device isn't signed in here. Sign in on it, or approve it from a device of yours.";

const encoder = new TextEncoder();

/** The tools of One Core's own, as `tools/list` gives them (`tools.json`). */
const CORE = tools as Json[];
const coreTool = (name: string) => CORE.find((tool) => tool.name === name);

/** A sharing link's holder, as tuples name them: named after whose the link leads to and by the link's hash. */
export async function linkHolder(link: string): Promise<string> {
  const parts = link.split("/");
  const owner = parts[0] === "network" ? "network" : (parts[0] === "users" || parts[0] === "groups") && parts[1] ? `${parts[0]}/${parts[1]}` : null;
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(link)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return owner ? `${owner}/links/${hash}` : `links/${hash}`;
}

/** Whether `who` is a sharing link's holder. */
export const isLink = (who: string) => who.startsWith("links/") || who.includes("/links/");

/** The owner a subject's things are: `users/<name>`, `groups/<name>` or `network`, or none. */
function owner(who: string): string | null {
  const [kind, name] = who.split("/");
  if ((kind === "users" || kind === "groups") && name) return `${kind}/${name}`;
  return kind === "network" ? "network" : null;
}

/**
 * Who a request is by and for, from what it says of itself, as `Server::principal` has it: a sharing link's holder, or the person
 * whose device it's by, for themselves or, as a member, for a group or the network. `null` where it's nobody's, or where the request
 * is one a server decides (`mcp.ts` passes it on).
 */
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
  // Where the program they called from names itself and isn't the One App, its web app or `one` in a terminal, it's their agent.
  caller.agent = typeof said === "string" && !["one-app", "one-web", "one-cli"].includes(said);
  caller.client = { name: said ?? null, web: true, signed: typeof meta?.["one/signed"] === "object" && meta["one/signed"] !== null ? meta["one/signed"] : null };
  const xWing = device ? await published(device, meta?.x_wing) : null;
  if (xWing) caller.xWing = xWing;
  return { actor, subject, caller };
}

/** The X-Wing key a device published, where its signature is the device's (`security::client`). */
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

const permissions = <R>(env: Env, call: (permissions: DurableObjectStub<import("../permissions/permissions.ts").Permissions>) => Promise<R>) => durable(env.PERMISSIONS, "network", call);

/** What an object answers, said in plain types: the objects' own are too deep for the compiler to follow through a stub. */
type OfDeploy = { apps(): Promise<{ apps: Built[]; workers: string[] }>; of(name: string): Promise<{ app: Built; tool: string; workers: boolean } | null> };
const deployed = <R>(env: Env, call: (deploy: OfDeploy) => Promise<R>) => durable(env.DEPLOY, "network", (deploy) => call(deploy as unknown as OfDeploy));

/** Why `who` isn't `relation` of `artifact`, or `null` where they are, as One Core's permissions say. */
export async function reaches(env: Env, who: string, relation: string, artifact: string): Promise<string | null> {
  return (await permissions(env, (p) => p.reach(who, relation, artifact))).refused;
}

/** Whether whoever asked may ask for whoever else the request is for: a member of the group or the network. */
const acts = (env: Env, who: Principal) => (who.actor === who.subject ? Promise.resolve(null) : reaches(env, who.actor, "member", who.subject));

/** What an app is in the network's Git Repos, where its source is a repo of this network's. */
const NETWORK_REPO = /^[a-z][a-z0-9+.-]*::((?:users\/[^/]+|groups\/[^/]+|network)\/made\/git-repos\/[^/]+)$/;

/** Whether each repo an app was deployed from is there, by app and build: a build never changes, and a repo that isn't there yet is asked again. */
const thereRepos = new Map<string, boolean>();

/** What runs for whom: an app is its owner's, as its listing says, and runs for everyone where it's the network's, for its owner, for a group's members,
 * and for whoever else may see its repo, where it's from one of this network's (`visible.rs`). */
class Viewer {
  #groups?: Promise<string[]>;
  readonly #own: string | null;
  readonly #link: boolean;
  constructor(
    readonly env: Env,
    subject: string | null,
  ) {
    this.#own = subject ? owner(subject) : null;
    this.#link = subject ? isLink(subject) : false;
  }

  /** Who `app` runs for here, or `null` where it doesn't run for them. */
  async sees(app: Built): Promise<string | null> {
    if (app.owner === "network") return "network";
    const own = this.#own;
    if (!own) return null;
    if (app.owner === own) return own;
    if (own.startsWith("users/") && !this.#link && app.owner.startsWith("groups/")) {
      const groups = await (this.#groups ??= permissions(this.env, (p) => p.groupsOf(own)));
      return groups.includes(app.owner) ? app.owner : null;
    }
    if (app.owner.startsWith("users/") && own !== "network" && (await this.#repo(own, app))) return own;
    return null;
  }

  async #repo(who: string, app: Built): Promise<boolean> {
    const source = (app.from as { source?: string } | null)?.source;
    const repo = source ? NETWORK_REPO.exec(source)?.[1] : undefined;
    if (!repo) return false;
    const id = `${app.name}@${app.code}`;
    let there = thereRepos.get(id);
    if (there !== true) {
      there = (await readBlob(this.env, `${repo}/repo.json`)) !== null;
      if (there) thereRepos.set(id, true);
    }
    return there && (await reaches(this.env, who, "viewer", repo)) === null;
  }
}

/** Whether a function runs on a device: it uses a device's own binding and none that only a server gives (`Served::on_device`). */
const DEVICE_BINDINGS = ["INSPECTOR", "CHROME", "DESKTOP", "ACCESSIBILITY", "SHELL", "FILES", "MCP", "DEVICE"];
const PORTABLE_BINDINGS = ["FETCH", "IMAGES", "APPS", "ASSETS"];
const onDevice = (app: Built, tool: Tool) => {
  if (tool.placement === "device") return true;
  const uses = app.bindings[tool.export] ?? [];
  return uses.some((b) => DEVICE_BINDINGS.includes(b)) && uses.every((b) => DEVICE_BINDINGS.includes(b) || PORTABLE_BINDINGS.includes(b) || b === "BLOBS");
};

const toolOf = (app: Built, name: string): Tool | undefined => app.described?.tools.find((t) => (t.name ?? t.export) === name);
const routeOf = (app: Built, name: string) => app.routes.find((route) => mcp.routeTool(route) === name);

/** The Actor a call of `app` for `subject` reaches: its subject's database, or the network's for an app whose data is (`own: "network"`). */
const actorOf = (app: Built, subject: string | null) => (app.described?.app.own === "network" ? "network" : (subject ?? "network"));

/** The build a screen's page is named under: this edge's. */
const build = (env: Env) => env.VERSION;

/** The tools of One Core's own that run as a task. */
export const OWN = ["execute", "deploy", "apps_update", "update"];

/** The MCP version the edge speaks: what `initialize` answers a client that names none. */
const PROTOCOL_VERSION = "2025-06-18";

/** What the edge answers itself, which a server answered before: a request from a person it knows, or a sharing link's holder. */
const METHODS = ["initialize", "server/discover", "tools/list", "tools/call", "tasks/get", "tasks/update", "tasks/cancel", "resources/list", "resources/read"];

/** What a sharing link's holder may ask for: they run for whoever the link leads to, and ask for nothing of theirs but the tools that say they may. */
const BY_LINK = ["initialize", "server/discover", "tools/list", "tools/call", "resources/list", "resources/read"];

const capabilities = () => ({ tools: {}, resources: {}, extensions: { [EXTENSION]: {}, "io.modelcontextprotocol/events": {} } });
const serverInfo = (env: Env) => ({ name: "one-edge", version: env.VERSION });

/**
 * The answer to the request in `input`, or `null` where a server is the one to answer it: a tool only a server has, called with nothing
 * that needs the edge to keep it (an idempotency key or a task), and what's of a server's own (`one/token`, `one/built`, events).
 */
export async function front(env: Env, input: Input): Promise<string | null> {
  const { call } = input;
  if (!METHODS.includes(call.method)) return null;
  if (!("id" in call)) return null;
  const who = await principal(input);
  if (!who) return JSON.stringify(mcp.nobody(call.id, NOBODY));
  if ("refused" in who) return JSON.stringify(mcp.error(call.id, -32001, who.refused));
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
      const tools = await toolList(env, input, who, link, input.meta?.mode);
      return JSON.stringify(mcp.reply(call.id, { tools }));
    }
    case "resources/list":
      return JSON.stringify(mcp.reply(call.id, { resources: await resources.list(env, await seeing(env, who)) }));
    case "resources/read": {
      const contents = await resources.read(env, String(call.params?.uri ?? ""), await seeing(env, who));
      return JSON.stringify(contents ? mcp.reply(call.id, { contents: [contents] }) : mcp.error(call.id, -32002, "There's no such resource."));
    }
    case "tools/call":
      return called(env, input, who, link);
    default:
      return tasks(env, input, who, link);
  }
}

/** `tasks/get`, `tasks/update` and `tasks/cancel` of a task that runs here; a task a server runs is for it to answer. */
async function tasks(env: Env, input: Input, who: Principal, link: boolean): Promise<string | null> {
  const { call } = input;
  const params = call.params ?? {};
  if (!capable(params)) return null;
  if (link || typeof params.taskId !== "string") return null;
  const task = named(params.taskId);
  if (!task || task.subject !== who.subject) return null;
  const handled: Handled = await durable(env.TASKS, task.subject, (tasks) => tasks.handle(call.method.slice("tasks/".length), params.taskId, who.actor) as unknown as Promise<Handled>);
  if ("unknown" in handled) return null;
  if ("result" in handled) return JSON.stringify(mcp.reply(call.id, handled.result));
  if ("gone" in handled) return JSON.stringify(mcp.error(call.id, -32602, handled.gone));
  return JSON.stringify(mcp.error(call.id, -32602, "Failed to retrieve task: Task not found"));
}

/** The apps that run for whoever asks, with what each says of itself, those that couldn't say left out. */
async function seeing(env: Env, who: Principal): Promise<Built[]> {
  const { apps } = await deployed(env, (deploy) => deploy.apps());
  const viewer = new Viewer(env, who.subject);
  return (await Promise.all(apps.map(async (app) => ((await viewer.sees(app)) ? app : null)))).filter((app): app is Built => app !== null);
}

/** `tools/list`: One Core's own tools, and every tool of the apps that run for whoever asks, as they may call them: a sharing link's holder, only those that say `byLink`. */
async function toolList(env: Env, _input: Input, who: Principal, link: boolean, mode: string | undefined): Promise<Json[]> {
  const out: Json[] = [];
  for (const app of (await seeing(env, who)).filter((app) => app.described)) {
    for (const tool of app.described!.tools.filter((t) => t.internal !== true && (!link || t.byLink === true))) {
      const listed = mcp.listedTool(app.name, tool);
      const route = routeOf(app, tool.name ?? tool.export);
      if (route) {
        const screen = mcp.listedRoute(app.name, route, build(env));
        listed.inputSchema.properties.show = screen.inputSchema.properties.show;
        for (const key of ["ui", "openai/outputTemplate", "path"]) listed._meta[key] = screen._meta[key];
      }
      out.push(listed);
    }
    if (!link) for (const route of app.routes.filter((r) => !toolOf(app, mcp.routeTool(r)))) out.push(mcp.listedRoute(app.name, route, build(env)));
  }
  if (link) return [...CORE.filter((t) => t._meta?.byLink === true), ...out];
  // One Core's own come first, and are all there is in code mode, where a script finds the rest by searching.
  const code = mode === "code";
  const own = CORE.filter((t) => (code ? ["search", "execute", "call", "skills"].includes(t.name) : !["search", "execute", "call"].includes(t.name) || t.name === "skills"));
  return code ? own : [...own, ...out];
}

/** Where a tool is answered: by the edge, in One Core's own code or an app's Actor on Workers, or by a server. */
type Found =
  | { missing: true }
  | { core: string; def: Tool }
  | { server: true; def?: Tool }
  | { app: Built; tool: string; def: Tool | undefined; route: mcp.Route | undefined };

/** One Core's own tool `name`, as an app's function says itself. */
function coreDef(name: string): Tool | undefined {
  const tool = coreTool(name);
  if (!tool) return undefined;
  return {
    export: name,
    kind: tool.annotations?.readOnlyHint === true ? "query" : "mutation",
    args: tool.inputSchema,
    returns: tool.outputSchema,
    idempotent: tool.annotations?.idempotentHint === true,
    noStore: tool._meta?.noStore === true,
    byLink: tool._meta?.byLink === true,
    taskSupport: OWN.includes(name) ? "optional" : undefined,
    changes: undefined,
  } as Tool;
}

/** The tool `name`, as a `tools/call` names it, or a failure to answer where it isn't there for whoever asks. */
async function found(env: Env, who: Principal, name: string): Promise<Found> {
  const def = coreDef(name);
  if (def) return { core: name, def };
  const of = await deployed(env, (deploy) => deploy.of(name));
  if (!of || !of.app.described || !of.app.trusted || of.app.error) return { server: true };
  const { app, tool } = of;
  const tooled = toolOf(app, tool);
  const route = routeOf(app, tool);
  if (!tooled && !route) return { server: true };
  // An app runs only for whoever it's deployed for: for anyone else it isn't there.
  if (!(await new Viewer(env, who.subject).sees(app))) return { missing: true };
  if (!of.workers || (tooled && onDevice(app, tooled))) return { server: true, def: tooled };
  return { app, tool, def: tooled, route };
}

const definition = (tool: Found): Tool | undefined => ("missing" in tool ? undefined : tool.def);

/** `tools/call`: a tool of One Core's own, or an app's, for whoever asks. */
async function called(env: Env, input: Input, who: Principal, link: boolean): Promise<string | null> {
  const { call } = input;
  const params = call.params ?? {};
  const name = typeof params.name === "string" ? params.name : "";
  if (link && !(coreTool(name) ? coreTool(name)?._meta?.byLink === true : true)) {
    return JSON.stringify(mcp.reply(call.id, mcp.failure(JSON.stringify({ name: "RefusedError", message: `${name} isn't a tool that a sharing link's holder calls` }))));
  }
  const tool = await found(env, who, name);
  if ("missing" in tool) return JSON.stringify(mcp.reply(call.id, mcp.failed(`There's no tool ${name}.`, 2)));
  // What only a server has is passed on whole (`mcp.ts`): its idempotency key, its task and what it streams as it runs are its own.
  if (!here(tool)) return null;
  const answer = async () => JSON.stringify({ jsonrpc: "2.0", id: call.id, ...(await outcome(env, input, who, link, tool, params)) });
  const def = definition(tool);
  // A person's client that takes tasks is answered one for a tool its app made a task; one that doesn't is answered as always, unless the tool needs one.
  const support = def?.taskSupport;
  if (support && !link && who.caller.kind === "person" && !input.meta?.app) {
    if (capable(params)) {
      const { signal: _s, ctx: _c, ...held } = input;
      return JSON.stringify(mcp.reply(call.id, await durable(env.TASKS, who.subject, (tasks) => (tasks as unknown as { start(held: unknown, who: unknown): Promise<Json> }).start(held, who), { repeat: false })));
    }
    if (support === "required") return JSON.stringify(required(call.id));
  }
  const write = writes(params, name, def, who, input);
  return write ? keyed(env, call.id, write, answer) : answer();
}

/** Whether the edge answers a call of `tool` itself. */
const here = (tool: Found) => "app" in tool || ("core" in tool && ported(tool.core));

/** What a tool call answers, as a task runs it: the JSON-RPC response's `result` or `error`. */
export async function invoked(env: Env, input: Input, who: Principal): Promise<Outcome> {
  const params = input.call.params ?? {};
  const tool = await found(env, who, String(params.name));
  if ("missing" in tool) return { result: mcp.failed(`There's no tool ${params.name}.`, 2) };
  return outcome(env, input, who, isLink(who.actor), tool, params);
}

type Outcome = { result?: Json; error?: { code: number; message: string; data?: unknown } };

/** The outcome of calling `tool`, where the edge answers it or a server does. */
async function outcome(env: Env, input: Input, who: Principal, link: boolean, tool: Found, params: Json): Promise<Outcome> {
  if ("missing" in tool) return { result: mcp.failed(`There's no tool ${params.name}.`, 2) };
  if ("core" in tool && ported(tool.core)) {
    const result = await core(env, tool.core, params.arguments ?? {}, { input, who, link, tools: (mode) => toolList(env, input, who, link, mode), call: (name, args) => scripted(env, input, who, link, name, args), seen: () => seeing(env, who) });
    if (result) return { result };
  }
  if ("app" in tool) return { result: await answering(env, input, who, link, tool.app, tool.tool, tool.def, tool.route, params) };
  return viaServer(env, input, params);
}

/** What a call of a tool a server has answers: the call as the server was to be passed it, without what the edge keeps (a task, an idempotency key). */
async function viaServer(env: Env, input: Input, params: Json): Promise<Outcome> {
  if (!input.message) return { error: { code: -32603, message: `${params.name} is a tool only a server has, and none was asked` } };
  const call = JSON.parse(input.message);
  const { idempotencyKey: _key, "io.modelcontextprotocol/clientCapabilities": _caps, ...meta } = call.params?._meta ?? {};
  const message = JSON.stringify({ ...call, params: { ...call.params, name: params.name, arguments: params.arguments, _meta: meta } });
  const forwarded = await forward(env, message, undefined, input.signal);
  if ("why" in forwarded) return { error: { code: -32000, message: forwarded.why, data: mcp.status(14, forwarded.why, "NO_SERVER_ANSWERED") } };
  const answered = JSON.parse(forwarded.answer) as Outcome;
  return answered.error ? { error: answered.error } : { result: answered.result };
}

/** One call of a script, or of `call`, for whoever asked: as the tools/call it is, in the same request's name. */
async function scripted(env: Env, input: Input, who: Principal, link: boolean, name: string, args: Json): Promise<Json> {
  const params = { name, arguments: args };
  const inner: Input = { ...input, call: { id: input.call.id, method: "tools/call", params }, message: input.message && JSON.stringify({ ...JSON.parse(input.message), params: { ...JSON.parse(input.message).params, name, arguments: args } }) };
  const tool = await found(env, who, name);
  const done = await outcome(env, inner, who, link, tool, params);
  return done.error ? mcp.failed(done.error.message, 2) : done.result;
}

/** The result of the call of `app`'s `tool`, as MCP's `tools/call` has it. */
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
  // What a tool that says `noStore` answers, refusals too, says no device may keep it, as HTTP's `Cache-Control: no-store` does.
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
  const refresh = typeof answer?.refresh === "number" && answer.refresh > 0 ? answer.refresh : undefined;
  const result = unkept(mcp.answered(answer));
  const widget = widgetOf(app, def!);
  if (!route && !widget) return result;
  // Which page shows it: a widget's layout on the Home Screen's widget page, with its name and sizes; a screen's on its app's page, at its path.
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

/** The widget a query draws: its name and sizes, as a Home Screen card has them. */
function widgetOf(app: Built, def: Tool) {
  const widget = (app.described?.app.widgets as Json[] | undefined)?.find((w) => w.query === def.export);
  return widget ? { name: widget.name ?? app.described!.app.title, sizes: widget.sizes } : null;
}

/** A screen opened by its tool: where it is, its inputs as its path and query, for the router page to draw it. */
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

/** Calls an app's query or mutation, its inputs checked first, its answer checked against its `returns`: the answer, or why it failed. */
async function run(env: Env, input: Input, who: Principal, link: boolean, app: Built, tool: string, def: Tool, args: Json): Promise<{ value: any } | { error: string }> {
  const name = `${app.name}_${tool}`;
  if (def.internal === true) return { error: refused(`There's no tool ${name}.`) };
  // A sharing link's holder calls only a tool that says they may.
  if (link && def.byLink !== true) return { error: refused(`${name} isn't a tool that a sharing link's holder calls`) };
  if (args === null || args === undefined) args = {};
  const wrong = mcp.check(def.args, args);
  if (wrong) return { error: JSON.stringify({ name: "InvalidInput", message: wrong }) };
  // A member asking for a group or the network runs an app's tool only as far as they may themselves: a query as a viewer of what the app made for them, a mutation as an editor.
  if (who.actor !== who.subject) {
    const why = await reaches(env, who.actor, def.kind === "query" ? "viewer" : "editor", `${who.subject}/made/${app.name}`);
    if (why) return { error: refused(why) };
  }
  const actor = actorOf(app, who.subject);
  const call = { app: app.name, code: app.code, name: actor, prefix: "", export: def.export, args, subject: who.subject, caller: who.caller };
  // Not tried again: a mutation that ran once isn't run twice. What failed here is the call's failure, said as the app's code's would be.
  const answer: Answer = await durable(env.ACTORS, `${app.name}/${actor}`, (a) => a.run(call) as unknown as Promise<Answer>, { repeat: false }).catch((error: Error): Answer => ({
    error: JSON.stringify({ name: "Error", message: `${app.name}'s Actor on Workers failed: ${error.message}` }),
  }));
  if ("error" in answer) return answer;
  const value = answer.value as Json;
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

/** Records a call as a span: the app, the tool, whose call it was and how it ended, never what it was given or answered. A call refused for who asked or what it was given is the caller's mistake, not the tool's. */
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

/** After a call that isn't `internal`, the clients it concerns are told something changed, as a server does after a tool that doesn't only read: the server that holds their connections says it. */
function changed(env: Env, input: Input, app: Built, def: Tool, who: Principal) {
  if (def.kind !== "mutation") return;
  if (Array.isArray(def.changes) && def.changes.length === 0) return;
  const message = JSON.stringify({ jsonrpc: "2.0", method: "notifications/one/changed", params: { app: app.name, ...(Array.isArray(def.changes) && { changes: def.changes }), subject: who.subject, actor: who.actor, agent_files: !!app.described?.triggers.some((t) => t.kind === "hook" && t.hook === "agent_files"), own_network: app.described?.app.own === "network" } });
  const told = forward(env, message, 0, undefined, "notification").catch(() => {});
  input.ctx?.waitUntil(told);
}

/** A write a `tools/call` is, where its request says a key and its tool neither only reads nor says it's idempotent. */
function writes(params: Json, name: string, def: Tool | undefined, who: Principal, input: Input): Write | null {
  const key = params._meta?.idempotencyKey;
  if (typeof key !== "string") return null;
  // A screen only shows.
  if (!def || def.kind === "query" || def.idempotent === true) return null;
  const device = "device" in input.from ? input.from.device : null;
  const web = who.caller.client?.web === true;
  return { key, actor: who.actor, name, args: params.arguments, secret: def.noStore === true, to: device && !web ? { device, xWing: who.caller.xWing ?? null } : null };
}

/** Answers `write`'s request `id` once per key: running `answer`, the JSON-RPC response, where it's the first, and otherwise what it answered then. */
async function keyed(env: Env, id: unknown, write: Write, answer: () => Promise<string>): Promise<string> {
  const notRun = (code: number, reason: string, why: string) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: why, data: mcp.status(code, why, reason) } });
  if (!made(write.key)) return notRun(3, "INVALID_PARAMS", "An idempotency key is when it was made, in milliseconds since 1970 (13 digits), a -, and 16 to 64 random letters, digits, - or _.");
  const asked = await hashed(write.name, write.args);
  const claim: Claim | { kind: "failed"; why: string } = await durable(env.WRITES, write.actor || "network", (writes) => writes.claim(write.key, write.actor, asked) as unknown as Promise<Claim>, { repeat: false }).catch((error: Error) => ({ kind: "failed" as const, why: String(error.message ?? error) }));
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
  const parsed = JSON.parse(response) as { result?: unknown; error?: unknown };
  const answered = { ...(parsed.result !== undefined && { result: parsed.result }), ...(parsed.error !== undefined && { error: parsed.error }) };
  // Kept before it's answered, so asked again it's answered this. A secret is kept only as done: it's answered as an error, and the page reads again what it did.
  // What a secret answers is kept only as sealed to the device that asked, which opens it, where there is one: from a browser it's kept only as done.
  const sealed = write.secret && write.to && env.WHO?.sealedTo ? await env.WHO.sealedTo(write.to.device, write.to.xWing ?? "", `one/writes/1/answer\n${write.key}`, JSON.stringify(answered)).catch(() => null) : null;
  await durable(env.WRITES, write.actor || "network", (writes) => writes.keep(write.key, write.actor, asked, write.secret ? null : answered, sealed)).catch((error) => console.log(`edge: what a write answered wasn't kept, so asked again it says it's still running: ${error}`));
  return response;
}
