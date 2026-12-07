// The network's front door: its MCP endpoint over the web (`/mcp`, or in code mode `/mcp?code`), what tells an
// assistant how to come in (`/llms.txt`), the skills of whoever signed in (`/skills/<path>`), the web client's apps'
// files (`/apps`), the endpoint for whoever holds a sharing link (`/link/<link>`), and an app's webhooks, which anyone
// a service shows one to asks (`/webhooks/<owner>/<app>/<token>`). Each call is passed to one of the network's servers
// (`origin.ts`), which is told which device it's from and decides whose it is itself.
//
// One of the network's own devices signs what it asks with its key, which is checked here. Anyone else has signed in,
// and who they are is the app's to say that signs people in: it's bound here as WHO, by `edge.js`, and asked
// `who(request)` (`apps/sign-in/edge/worker.ts`). With no such app, only devices signing with their key come in.
import { verifiedKey, unsigned, hex } from "../ask.ts";
import { durable } from "../durable.ts";
import { randomBytes } from "@noble/hashes/utils.js";
import type { Request as Asked } from "../server/decide.ts";
import { forward as relayed, listen as listened, type Forwarded } from "../origin.ts";
import { keepDevice, networkApp } from "../network.ts";
import { SPEAKS } from "../relay/common.ts";
import { newest } from "./seen.ts";
import { front, NOBODY } from "./front.ts";
import { platformCall } from "../platform.ts";
import * as shape from "./shape.ts";
import { Code, http, is, nobody, problem, status, type RpcError } from "../status.ts";
import rules from "./rules.md";

/** Who a request is from, as the app that signs people in says. */
interface Who {
  /** The device it is to a server. */
  device: string;
  /** Whose that device is, as relation tuples name them: `users/<name>`. */
  who: string;
  /** An assistant's: the `WWW-Authenticate` to answer once a server says its device is nobody's. */
  challenge?: string;
  /** A browser's: its session, as Devices lists it, where its apps' files are, and its session's cookies, renewed. */
  session?: string;
  apps?: string;
  cookies?: string[];
}

declare global {
  interface Env {
    /** The app that signs people in: who a request is from, or the answer for one from nobody signed in. */
    WHO?: {
      who(request: Request): Promise<Who | { refused: Response }>;
      device(origin: string, device: string): Promise<Who | null>;
      /** The network's owners (`users/<name>`), and each person's app devices (`apps/sign-in/edge/worker.ts`). */
      owners?(): Promise<string[]>;
      devices?(user?: string): Promise<{ id: string; who: string; name: string; command: string | null }[]>;
      /** A tool call the browser or assistant `device`, which is `who`'s, makes, signed for it (`client::signed`). */
      attest?(who: string, device: string, name: string, args: Record<string, unknown>): Promise<unknown>;
      /** A value of the servers' environment sealed to the edge's key, and opened, for its name (`relay/presence.ts`). */
      environmentSealed?(name: string, value: string): Promise<string>;
      environmentOpened?(name: string, sealed: string): Promise<string | null>;
      /** How long the network's Cloudflare server stays on with no call, in minutes, as its owner chose, or `null` (`server/decide.ts`). */
      sleepAfter?(): Promise<number | null>;
      /** Encryption & Vault operations on Sign-In's edge keys (`apps/sign-in/edge/worker.ts`). */
      machine?(): Promise<{ edge: string; x_wing: string }>;
      secretOpened?(sealed: string, server: string, published: string, signed: unknown, owner: string): Promise<{ sealed: string; unproven?: string; signer?: import("../vault/fetch.ts").Signer } | { error: string }>;
      vaultOpened?(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean): Promise<import("../vault/fetch.ts").OpenedResult>;
      vaultSealed?(artifact: string, field: string, value: string, hosts: string[], made?: number): Promise<string>;
      typedOpened?(sealed: string, signed: unknown, owner: string): Promise<{ value: string; unproven?: string } | null>;
      sealedTo?(device: string, xWing: string, about: string, data: string): Promise<string>;
      /** The token of `device`, signed by the edge's key (`one/token`). */
      token?(device: string): Promise<string>;
      spent?(key: string): Promise<boolean>;
    };
    /** What each assistant let in over HTTP has seen of each app's data (`mcp/seen.ts`). */
    SEEN: DurableObjectNamespace<import("./seen.ts").Seen>;
  }
}

/** A JSON-RPC error with the HTTP status MCP's transport gives it, saying its canonical code and `reason` as a server does. */
const refuse = (httpStatus: number, why: string, code: number, reason: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: why, data: status(code, reason, why) } }, { status: httpStatus });

/** A sharing link, or a webhook, starts with whose it leads to, as their prefix: that's whose servers answer it. */
const LEADS_TO = /^(?:(?:users|groups)\/[^/]+\/|network\/)/;
/** What's said to whoever isn't one of the network's devices, with nothing here to sign them in. */
const NO_SIGN_IN = "Nothing signs people in on this network, so only its own devices come in, signing what they ask with their key";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/llms.txt") return new Response(llms(url.origin), { headers: { "content-type": "text/markdown; charset=utf-8" } });
    if (url.pathname.startsWith("/skills/")) return skill(request, env, url);
    if (url.pathname === "/apps") return apps(request, env);
    if (PAGES_MCP.test(url.pathname)) return pages(request, env, ctx);
    if (url.pathname.startsWith("/apps/")) return file(request, env, url, ctx);
    // A webhook is asked by whatever a service sends, with whatever method: Slack and GitHub both POST, and a service
    // that checks one first may GET or HEAD it.
    if (url.pathname.startsWith("/webhooks/")) return webhook(request, env, url, ctx);
    // MCP's streamable HTTP: each message is a POST, answered with JSON, or a stream of its progress and then its
    // answer, and a GET of `/mcp` is a stream of what the servers say unasked.
    if (url.pathname === "/mcp" && request.method === "GET") return listen(request, env);
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
    if (url.pathname === "/mcp") return mcp(request, env, ctx);
    if (url.pathname.startsWith("/link/")) return link(request, env, url, ctx);
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * What an assistant reads to come into the network at `origin`, as llmstxt.org has it. Anyone may read it, so it
 * says nothing of what a network has: which apps, and their skills, are for whoever signed in.
 */
const llms = (origin: string) => `# ${new URL(origin).host}

> A network of the One App: a person's, a family's or a workplace's email, messages, calendar, files, devices and more,
> each an app. An assistant comes in as the person who lets it in, and does what they can, through MCP or the
> \`one\` command.

## Rules

${rules.trim()}

## Connecting for a person

When someone asks you to connect to this network, do it yourself, and tell them only what they need to do, one step
at a time, in everyday words.

- If you can run commands (Claude Code, Codex, OpenCode, Cursor): run \`one --version\`. If it answers, you're on one
  of their computers already: use \`one\`, and add MCP as below. A computer that isn't in their network yet says so,
  with a link and a code: give them the link, ask them to check it shows that code, and carry on once they've let it
  in. If there's no \`one\`, add MCP over the web as below instead.
- If you can't (ChatGPT, Claude and other chat apps): you can't add it yourself, so show them where their app adds a
  connector (a custom MCP server) and have them add \`${origin}/mcp\`. They sign in when it asks, with their passkey,
  and then you act as them.

## Adding MCP

There are two ways in, and you choose the one that fits you, or tell the person in one line which you're adding and why:

- Every tool, and \`skills\`. For an agent whose client searches tools itself: Claude Code, OpenCode, Codex, Cursor.
  On one of their computers, \`one mcp\` over stdio (\`claude mcp add --scope user one -- one mcp\`); anywhere else,
  \`${origin}/mcp\` over streamable HTTP (\`claude mcp add --transport http one ${origin}/mcp\`).
- Code mode, as Executor's: \`search\` finds what's possible, \`call\` calls one tool or several at once, \`execute\`
  runs a short script where one call's answer feeds the next, and \`skills\` reads the skills. For every other agent.
  \`one mcp --code\`, or \`${origin}/mcp?code\`.

## Finding your way

- Each app has a skill that says when and how to use its tools: read it before them. The \`skills\` tool lists
  and reads them, as do MCP's \`skills/list\` and \`resources/read\`, under \`skill://\`, and \`one <app>\` prints one
  with its tools. Whoever signed in reads them at \`${origin}/skills/<path>\` too, as
  \`${origin}/skills/building-apps/SKILL.md\`.
- \`one search "<words>"\`, and code mode's \`search\`, find the tools for a task across every app, each with how to
  call it and its app's skill. Before saying you can't, search: an app they haven't installed yet may do it, and
  search offers it.
- Every MCP tool is also a command: \`gmail_search\` is \`one gmail search\`. \`one run <file>\` runs a script as
  \`execute\` does.
- When the person asks for an app, tracker or tool, make it here as an app, where it's on all their devices: the
  skill building-apps says how.
`;

/**
 * A file of a skill, `/skills/<path>/<file>` for `skill://<path>/<file>`, for whoever signed in or one of the
 * network's own devices, as a server reads it for them. Skills say what apps someone has, so nobody else reads one.
 */
async function skill(request: Request, env: Env, url: URL) {
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
  const read = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: `skill://${url.pathname.slice("/skills/".length)}` } });
  let answer: Response;
  if (request.headers.has("one-key")) {
    const device = await verifiedKey(request, "");
    if (!device) return problem(401, "Sign what you ask with your key");
    answer = await forward(env, read, { device }, undefined, undefined, { signal: request.signal });
  } else {
    const who = await signedIn(request, env);
    if ("refused" in who) return problem(401, "Sign in to read a skill");
    answer = await forward(env, read, { device: who.device }, undefined, undefined, { signal: request.signal });
  }
  if (answer.status !== 200) return answer;
  const response = await answer.json<{ result?: { contents: { text: string }[] }; error?: RpcError & { message: string } }>();
  const text = response.result?.contents?.[0]?.text;
  if (text === undefined) return problem(nobody(response.error) ? 401 : 404, response.error?.message ?? "There's no such skill");
  return new Response(text, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" } });
}

/** Who signed in, as the app that signs people in says from what `request` carries, its body left here. */
async function signedIn(request: Request, env: Env) {
  if (!env.WHO) return { refused: refuse(401, NO_SIGN_IN, Code.UNAUTHENTICATED, "NO_SIGN_IN") };
  return env.WHO.who(new Request(request.url, { method: request.method, headers: request.headers }));
}

async function mcp(request: Request, env: Env, ctx: ExecutionContext) {
  // One of the network's own devices signs what it asks with its key. One that's nobody's is told so by the
  // server, and asks for a code to be let in by.
  if (request.headers.has("one-key")) {
    const body = await request.text();
    const device = await verifiedKey(request, body);
    if (!device) return unsigned(request);
    // The page an assistant shows, for a device whose own assistant, `one mcp`, asks for it.
    const asked = routes(body);
    const page = asked && env.WHO && (await env.WHO.device(new URL(request.url).origin, device));
    if (asked && page) return router(env, asked, new URL(request.url).origin, page);
    const by = caller(request, body, { device });
    const user = async () => (await env.WHO?.device(new URL(request.url).origin, device))?.who;
    const answer = await forward(env, body, { device }, request.headers, mode(new URL(request.url)), { signal: request.signal, ctx, by, user });
    return (await alerts(env, new URL(request.url).origin, body, device, answer)) ?? answer;
  }
  // A browser or an assistant someone let in. One that's since become nobody's signs in, or is let in, again.
  const who = await signedIn(request, env);
  if ("refused" in who) return who.refused;
  const body = await request.text();
  const asked = routes(body);
  if (asked && !who.session && who.apps) return withCookies(await router(env, asked, new URL(request.url).origin, who), who.cookies);
  // What an assistant has seen is kept here, as it says none itself; a browser's page keeps its own.
  const keeps = !who.session;
  const said = await attested(env, who, keeps ? withSeen(body, await durable(env.SEEN, who.device, (seen) => seen.seen())) : body);
  const answer = await forward(env, said, { device: who.device }, request.headers, mode(new URL(request.url)), { signal: request.signal, ctx, by: caller(request, body, { device: who.device, user: who.who }), user: async () => who.who });
  if (keeps) await sawIn(env, who.device, answer);
  if (!(await nobodys(answer))) return withCookies(answer, who.cookies);
  if (who.challenge) return new Response(null, { status: 401, headers: { "www-authenticate": who.challenge } });
  // A browser is told why, which it shows where it signs in again (`clients/web/host.js`), where signing in again
  // brings it back here if its servers still don't know it.
  const name = who.who.replace(/^users\//, "");
  const why = `This browser signed in as ${name}, but the network's servers didn't know it as theirs. Sign in again, and if this happens again, tell whoever runs the network.`;
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: why, data: status(Code.UNAUTHENTICATED, "DEVICE_NOT_SIGNED_IN", why) } }, { status: 401 });
}

/**
 * Who a request is from, as OpenTelemetry's semantic conventions name it, on the spans the edge makes of it, so a
 * client that asks again and again names itself: its address and user agent, the user it signed in as (`user.id`), the
 * device (a key's first 8 characters) and the MCP method it asked. They're said on the request's own span too, and
 * given back for the spans of what it passes on (`origin.ts`).
 */
function caller(request: Request, body: string, who: { device: string; user?: string }): Record<string, string> {
  let method: unknown;
  try {
    method = JSON.parse(body)?.method;
  } catch {}
  const header = (name: string) => request.headers.get(name) || undefined;
  const by = Object.fromEntries(
    Object.entries({
      "one.device": who.device.slice(0, 8),
      "user.id": who.user,
      "user_agent.original": header("user-agent")?.slice(0, 200),
      "client.address": header("cf-connecting-ip"),
      "mcp.method.name": typeof method === "string" ? method : undefined,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  console.log(JSON.stringify({ telemetry: { attributes: by } }));
  return by;
}

/**
 * A device's poll for the network's alerts (`events/poll` of `greptimedb.alert_firing` or `greptimedb.alert_resolved`)
 * that no server answered, answered by the edge with the alerts it raised itself since the device last asked
 * (`Presence.polled`): a network with no server can still tell its people it has none. Only a device the network's
 * sign-in knows as someone's is answered. `null` for any other call, and for one a server answered.
 */
async function alerts(env: Env, origin: string, body: string, device: string, answer: Response): Promise<Response | null> {
  if (answer.status !== 503) return null;
  let call: { id?: unknown; method?: unknown; params?: { name?: unknown; arguments?: unknown } };
  try {
    call = JSON.parse(body);
  } catch {
    return null;
  }
  const name = call.params?.name;
  if (call.method !== "events/poll" || (name !== "greptimedb.alert_firing" && name !== "greptimedb.alert_resolved")) return null;
  if (!env.WHO || !(await env.WHO.device(origin, device))) return null;
  const given = typeof call.params?.arguments === "object" && call.params.arguments !== null ? (call.params.arguments as Record<string, unknown>) : {};
  const events = await durable(env.PRESENCE, "network", (presence) => presence.polled(device, name, given));
  return Response.json({ jsonrpc: "2.0", id: call.id ?? null, result: { resultType: "complete", events, truncated: false, hasMore: false, nextPollMs: 1000 } });
}

/**
 * The request `body`, where it's a tool call, signed by the app that signs people in for the browser or assistant
 * `who` (`one/signed`), which holds no key to sign it itself, so a device a server asks something of for it knows its
 * person asked it (`client::signed`). Anything it said was signed is dropped, as only a device's own signature is
 * believed.
 */
async function attested(env: Env, who: Who, body: string) {
  try {
    const call = JSON.parse(body);
    if (call?.method !== "tools/call" || typeof call.params?.name !== "string") return body;
    const { "one/signed": _, ...meta } = call.params._meta ?? {};
    const args = typeof call.params.arguments === "object" && call.params.arguments !== null ? call.params.arguments : {};
    const signed = await env.WHO?.attest?.(who.who, who.device, call.params.name, args);
    return JSON.stringify({ ...call, params: { ...call.params, _meta: { ...meta, ...(signed !== undefined && { "one/signed": signed }) } } });
  } catch {
    return body;
  }
}

/** The request `body` saying it has seen `seen` too, besides what it says it has, or as it is where it isn't one. */
function withSeen(body: string, seen: Record<string, number>) {
  try {
    const call = JSON.parse(body);
    if (typeof call?.method !== "string") return body;
    const meta = call.params?._meta ?? {};
    return JSON.stringify({ ...call, params: { ...call.params, _meta: { ...meta, session: newest(seen, meta.session) } } });
  } catch {
    return body;
  }
}

/** Keeps what the answer says was seen (`_meta.session`), before it's answered, so the next request says it. */
async function sawIn(env: Env, device: string, answer: Response) {
  if (!answer.headers.get("content-type")?.startsWith("application/json")) return;
  const said = await answer
    .clone()
    .json()
    .then((json: any) => json?.result?._meta?.session, () => undefined);
  if (typeof said === "object" && said !== null) await durable(env.SEEN, device, (seen) => seen.saw(said));
}

/**
 * What the network's servers say unasked, as MCP's streamable HTTP has a GET of its endpoint stream it: what the
 * server it reaches tells the clients watching it (`notifications/one/changed`), which a browser hears as the app's
 * client hears its servers (`clients/web/host.js`). The stream ends as that server's does, and whoever listens
 * connects again, having missed what was said meanwhile.
 */
async function listen(request: Request, env: Env) {
  if (!request.headers.get("accept")?.includes("text/event-stream")) return new Response(null, { status: 405, headers: { allow: "POST" } });
  const who = await signedIn(request, env);
  if ("refused" in who) return who.refused;
  const listening = await listened(env, request.signal);
  if (!listening.ok || !listening.body) return refuse(503, "None of this network's servers is on. Try again in a minute.", Code.UNAVAILABLE, "NO_SERVER_ANSWERED");
  return withCookies(new Response(listening.body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } }), who.cookies);
}

/** Where the page an assistant shows asks the network itself (`pages`): its apps' address, then `/mcp`. */
const PAGES_MCP = /^\/apps\/[^/]+\/mcp$/;
/** What a page's frame may ask the network from an assistant's chat, whose origin isn't the network's. */
const PAGES_CORS = { "access-control-allow-origin": "*" };

/**
 * What a page the assistant shows asks because its person is using it (`clients/web/router.js`): a tool, a resource,
 * as whoever let the assistant in, by the session signed into its apps' address (`who`), as the web client's page
 * asks with its cookie. It doesn't go through the assistant, which asks its person to approve each call its page
 * makes that changes something (T3 Code's `McpAppFrame`), as it does the calls its model makes: here it's their own
 * tap, as it is in the app.
 */
async function pages(request: Request, env: Env, ctx: ExecutionContext) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...PAGES_CORS, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type, traceparent", "access-control-max-age": "86400" } });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const answer = await mcp(request, env, ctx);
  const headers = new Headers(answer.headers);
  for (const [name, value] of Object.entries(PAGES_CORS)) headers.set(name, value);
  return new Response(answer.body, { status: answer.status, headers });
}

/**
 * The page an assistant shows for every app's tool that has one (`ui://one/<version>/app.html`, as
 * `core/runtime/src/mcp/mod.rs` lists it), read by an assistant that shows MCP Apps: the router
 * (`clients/web/router.js`), which draws the page of the app
 * whose tool was called with the renderer, loaded from here by its full address, in the assistant's own frame. It's
 * written here, as only here is where whoever let the assistant in has their apps' files (`apps`), and it's told the
 * apps listed for them, which a link opens among. A device's `one mcp` asks for it here too (`mcp`).
 */
async function router(env: Env, call: Call, origin: string, who: Who) {
  const listing = await forward(env, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/list", params: {} }), { device: who.device }, undefined, undefined, { user: async () => who.who });
  const listed = listing.status === 200 ? await listing.json<{ result?: { resources: { uri: string; mimeType?: string; _meta?: { category?: string } }[] } }>() : {};
  // Only what a link opens among: the apps' pages.
  const resources = (listed.result?.resources ?? []).filter(({ mimeType }) => mimeType === "text/html;profile=mcp-app").map(({ uri, mimeType, _meta }) => ({ uri, mimeType, _meta: { category: _meta?.category } }));
  // The renderer's script, and what it loads fetched from the start, beside it, each by the name of what's in it, as
  // the web client's frame names them (`clients/web/renderer/build.js`).
  const loads: string[] = [];
  let renderer = "";
  const frame = new HTMLRewriter()
    .on("link[href]", { element: (link) => void loads.push(`<link rel="${link.getAttribute("rel")}" href="${new URL(link.getAttribute("href") ?? "", `${origin}/renderer/`)}"${link.getAttribute("as") ? ` as="${link.getAttribute("as")}"` : ""} crossorigin>`) })
    .on("script[src]", { element: (script) => void (renderer = new URL(script.getAttribute("src") ?? "", `${origin}/renderer/`).href) });
  await frame.transform(await env.ASSETS.fetch(new Request(`${origin}/renderer/`))).text();
  const said = JSON.stringify({ origin, apps: who.apps, resources, device: who.device, renderer }).replace(/</g, "\\u003c");
  const script = await (await env.ASSETS.fetch(new Request(`${origin}/router.js`))).text();
  const page = `<!doctype html>
<meta charset="utf-8">
${loads.join("\n")}
<style>html, body { margin: 0; height: 100%; overflow: hidden; } canvas { position: absolute; inset: 0; opacity: 0; pointer-events: none; }
body[data-drawn] canvas { opacity: 1; pointer-events: auto; } body[data-drawn] #note { display: none; }
#note { margin: 0; padding: 16px; color: var(--color-text-primary, CanvasText); font: 15px/1.4 var(--font-sans, system-ui); } #note a { display: block; margin-top: 8px; color: var(--color-text-info, LinkText); }</style>
<p id="note">Opening…</p>
<script type="application/json" id="router">${said}</script>
<script>${script.replace(/<\/script/gi, "<\\/script")}</script>
`;
  // What it loads and asks is at the network's address: the renderer and the app's files, and what the page asks; as
  // MCP Apps say it, and as ChatGPT's Apps SDK does (`openai/widgetCSP`).
  const ui = { csp: { resourceDomains: [origin], connectDomains: [origin] } };
  const openai = { connect_domains: [origin], resource_domains: [origin] };
  return Response.json({ jsonrpc: "2.0", id: call.id, result: { contents: [{ uri: call.params?.uri, mimeType: "text/html;profile=mcp-app", text: page, _meta: { ui, "openai/widgetCSP": openai } }] } });
}

/** What names the router's page, whatever its version. */
const ROUTER = /^ui:\/\/one\/[^/]+\/app\.html$/;

/** The request in `body` if it reads the router's page, which `router` answers, and any other is nothing of its. */
function routes(body: string) {
  try {
    const call: Call = JSON.parse(body);
    const uri = call.params?.uri;
    return call.method === "resources/read" && typeof uri === "string" && ROUTER.test(uri) ? call : undefined;
  } catch {
    return undefined;
  }
}

/** How an agent calls tools at `/mcp`: in code mode with `?code` (`core/runtime/src/mcp/mod.rs`), and otherwise as
 * MCP's tools. */
const mode = (url: URL) => (url.searchParams.has("code") ? "code" : undefined);

/**
 * Whoever holds a sharing link needs no signing in: the link is all they are. What they ask says it's from the
 * link's holder and nothing else, whatever it said of itself, and a server refuses them everything the link's
 * relation tuple doesn't give. Whose a request is, is a server's to say: one acting for whoever the link leads to,
 * or for the network.
 */
async function link(request: Request, env: Env, url: URL, ctx: ExecutionContext) {
  const link = decodeURIComponent(url.pathname.slice("/link/".length));
  const of = LEADS_TO.exec(link)?.[0];
  if (!of) return refuse(404, "That isn't a sharing link", Code.NOT_FOUND, "NOT_A_SHARING_LINK");
  return forward(env, await request.text(), { link }, request.headers, undefined, { signal: request.signal, ctx });
}

/** An app's name, as a webhook's address says it. */
const APP = /^[a-z0-9][a-z0-9-]*$/;
/** A webhook's token: the secret in its address, which is all whoever asks one has to know. */
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
/** How big a webhook's body may be, in bytes: a service may send more than an app can take, and is told so. */
const LIMIT = 1_048_576;
/**
 * What an address that says `?background` is for: a service whose delivery may wait for the next time the network's
 * server is on, as GitHub's push for a mirror that syncs hourly anyway. It is passed to a server that's on, and wakes
 * none that sleeps (`server/decide.ts`). The app doesn't see it in its request's query.
 */
const BACKGROUND = "background";
/** What's said of a webhook's address that isn't one. */
const WEBHOOKS_ARE = "A webhook's address is /webhooks/<owner>/<app>/<token>, where owner is users/<name>, groups/<name> or network";

/** A body's bytes as base64, which is how a JSON-RPC message holds bytes. */
function base64(bytes: Uint8Array) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}


/**
 * A webhook: an address anyone a service is given it may ask, `/webhooks/<owner>/<app>/<token>[/<path>]`, with whatever
 * method, as Slack and GitHub send one, and with nobody signed in. The token is the secret in it, and what the app
 * answers is the HTTP answer: a server passes on to the app what came in, and tells which
 * webhook it is in `_meta`, which only the edge does.
 */
async function webhook(request: Request, env: Env, url: URL, ctx: ExecutionContext) {
  const path = url.pathname.slice("/webhooks/".length);
  const of = LEADS_TO.exec(path)?.[0];
  const [app = "", token = "", ...rest] = of ? path.slice(of.length).split("/") : [];
  if (!of || !APP.test(app) || !TOKEN.test(token)) return problem(400, WEBHOOKS_ARE);
  // A body over the limit is refused before it's read whole where the caller says how big it is, and the rest of it
  // doesn't stay here, as nothing of a webhook does.
  if (Number(request.headers.get("content-length") ?? 0) > LIMIT) return problem(413, "A webhook's body is 1 MB or less");
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > LIMIT) return problem(413, "A webhook's body is 1 MB or less");
  const at = `${of}${app}/${token}`;
  const background = url.searchParams.has(BACKGROUND);
  const query = new URLSearchParams(url.searchParams);
  query.delete(BACKGROUND);
  const message = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "webhooks/http",
    params: {
      app,
      webhook: at,
      request: {
        method: request.method,
        path: rest.length ? `/${rest.join("/")}` : "",
        query: background ? query.toString() : url.search.slice(1),
        // Fetch says a header's name in lowercase, as an app gets it, and each of the same name is kept.
        headers: [...request.headers],
        body: base64(body),
      },
    },
  });
  // A webhook is waited for as long as its service waits, as each has its own limit (GitHub's 10 s, Slack's 3 s): one it
  // gave up on is given up on here too, and the server running it is told, and stops. One that found no server is
  // answered 503, which a service sends again later, as Google's Pub/Sub does for 7 days.
  const { signal } = request;
  const gaveUp = new Promise<null>((done) => signal.addEventListener("abort", () => done(null), { once: true }));
  const answering = forward(env, message, { webhook: at }, undefined, undefined, background ? { signal, hold: 0, request: "background" } : { signal }).catch((error) => {
    // Never log the token: it's the secret in the webhook's address.
    console.log(JSON.stringify({ telemetry: { attributes: { "one.webhook": `${of}${app}` }, error: String(error) } }));
    return null;
  });
  const answer = await Promise.race([answering, gaveUp]);
  if (!answer || answer.status === 503) return problem(503, "None of this network's servers answered. Try again in a moment.", {}, { "retry-after": "5" });
  if (answer.status === 202) return new Response(null, { status: 202 });
  const { result, error } = await answer.json<{ result?: { status?: number; headers?: [string, string][]; body?: string }; error?: RpcError }>();
  if (error) return problem(error.data?.code ? http(error.data.code) : 502, error.message ?? "The server couldn't say what happened");
  const status = result?.status ?? 200;
  const sent = Uint8Array.from(atob(result?.body ?? ""), (char) => char.charCodeAt(0));
  // HTTP has statuses a Response takes no body with, as a webhook answers a service's first GET with 204.
  return new Response([204, 304].includes(status) ? null : sent, { status, headers: result?.headers ?? [] });
}

/** The count of commits in a build's metadata, which only grows on main: `0.32.198+4449.03d2afd33ea1` is 4449. */
const count = (build: string) => Number(build.split("+")[1]?.split(".")[0] ?? 0);

/** The count of the network's oldest build of a client (`set_oldest_build` in Software Update), 0 for none, as it was read lately. */
let oldest: { at: number; count: Promise<number> } | undefined;
const OLDEST_KEPT = 60_000;
function oldestBuild(env: Env): Promise<number> {
  if (!oldest || Date.now() - oldest.at > OLDEST_KEPT) {
    oldest = {
      at: Date.now(),
      // A bucket that doesn't answer refuses nobody: the servers check too.
      count: networkApp(env, "software-update", "oldest-build").then((build) => (build ? count(build) : 0), () => 0),
    };
  }
  return oldest.count;
}

/**
 * Whether `call` is one an app's update is made of: `builds`, `download` and `update`,
 * which a client of any build can always make, as Software Update says, so an app older than the network's oldest is
 * never refused the way to a newer one (the app "too old to update itself" of Edwin's Mac, 7 Dec). An app that reads
 * the network's update feed (`apps/software-update`) asks none of them.
 */
const updating = (call: { method?: unknown; params?: { name?: unknown } }) =>
  call.method === "tools/call" && ["builds", "download", "update"].includes(call.params?.name as string);

/**
 * The refusal of a client built before the network's oldest, which it's answered at the edge, as a server answers it
 * (`core/runtime/src/mcp/mod.rs`), so no call of it holds for a sleeping server or wakes one: it's refused as one
 * whose protocol the network no longer speaks, saying the newest it speaks, which a client that shows that for a
 * protocol behind shows as Update Required, and one at the newest shows the message.
 */
async function tooOld(env: Env, host: string | null | undefined, id: unknown, build: unknown, modern: boolean | undefined) {
  if (typeof build !== "string" || !(count(build) > 0 && count(build) < (await oldestBuild(env)))) return undefined;
  const message = `This app is too old to update itself: download it again from ${host ? `https://${host}` : "the network's address"}/download`;
  const data = { ...status(Code.FAILED_PRECONDITION, "UNSUPPORTED_PROTOCOL_VERSION", message), supported: { oldest: SPEAKS.newest, newest: SPEAKS.newest }, version: env.VERSION };
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32022, message, data } }, { status: modern ? 400 : 200 });
}

/** What MCP says of a request in its `_meta`, under its own prefix: its version, and its client and what that can do. */
const MCP = "io.modelcontextprotocol/";
const VERSION = `${MCP}protocolVersion`;
/** How often a request with a `progressToken` is told it's still running, as a server tells one (`client::THERE`). */
const PROGRESS = 1_000;

type Call = { id?: unknown; method?: unknown; params?: { _meta?: Record<string, unknown>; name?: unknown; uri?: unknown; taskId?: unknown } };

/**
 * Passes one JSON-RPC message to one of the network's servers, as from `from`, a device, a sharing link's holder or a
 * webhook, and answers what the server did. What's asked says who it's from, who it's for and which app's page asked
 * (a device's), the span it's under and what MCP has it say, and nothing else of itself. `headers` are the HTTP
 * request's, if it's one, and `client` its client's connection, whose going before its answer the server hears as
 * the request's (`origin.ts`), and how long it's `hold` for a server.
 */
async function forward(
  env: Env,
  message: string,
  from: { device: string } | { link: string } | { webhook: string },
  headers?: Headers,
  mode?: string,
  client?: { signal?: AbortSignal; ctx?: ExecutionContext; hold?: number; request?: Asked; by?: Record<string, string>; user?: () => Promise<string | undefined> },
) {
  let call: Call;
  try {
    call = JSON.parse(message);
    if (typeof call?.method !== "string") throw new Error("not a request");
  } catch {
    return refuse(400, "That isn't a JSON-RPC request", Code.INVALID_ARGUMENT, "NOT_JSON_RPC");
  }
  // A device's ask for its token or a platform binding (`device/blobs.rs`) is the edge's to answer.
  if (call.method === "one/token" && "device" in from) return issued(env, call, from.device, client);
  if (call.method === "one/platform" && "device" in from) return platformed(env, call, from.device, client);
  const meta = call.params?._meta ?? {};
  const modern = headers && (VERSION in meta || (headers.get("mcp-protocol-version") ?? "") >= "2026-07-28");
  if ("device" in from) {
    const refused = updating(call) ? undefined : await tooOld(env, headers?.get("host"), call.id, meta.version, modern);
    if (refused) return refused;
  }
  const mismatch = modern && mismatched(headers, call);
  if (mismatch) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32020, message: `Header mismatch: ${mismatch}`, data: status(Code.INVALID_ARGUMENT, "HEADER_MISMATCH", `Header mismatch: ${mismatch}`) } }, { status: 400 });
  const subject = "device" in from ? meta.subject : undefined;
  // Which app's page asked, as the window's page says of each (`clients/app/page/bridge.js`), which a server holds
  // that page to (`core/runtime/src/mcp/mod.rs`).
  const app = "device" in from ? meta.app : undefined;
  const traceparent = traced(meta.traceparent ?? headers?.get("traceparent") ?? undefined);
  const mcp = Object.fromEntries(Object.entries(meta).filter(([key]) => key.startsWith(MCP) || key === "progressToken"));
  // What the client has seen of each app's data, which a server answers no older than.
  const session = typeof meta.session === "object" && meta.session !== null ? meta.session : undefined;
  // How long the client says it waits (`_meta.timeout`, in milliseconds, as gRPC's `grpc-timeout`), which a server that
  // stops waits for it for no longer than (`core/runtime/src/mcp/mod.rs`). One that says none is waited for as a
  // server's default has it.
  const timeout = typeof meta.timeout === "number" && Number.isInteger(meta.timeout) && meta.timeout >= 0 ? meta.timeout : undefined
  // A tool call's signature by the device or the edge that made it, which a server passes on to whatever it asks for
  // it (`client::signed`).
  const signed = "device" in from && typeof meta["one/signed"] === "object" && meta["one/signed"] !== null ? { "one/signed": meta["one/signed"] } : {};
  const forwardedMeta = { ...mcp, ...from, ...signed, traceparent, ...(timeout !== undefined && { timeout }), ...(typeof subject === "string" && { subject }), ...(typeof app === "string" && { app }), ...(mode && { mode }), ...(session && { session }), ...(meta.background === true && { background: true }) };
  message = JSON.stringify({ ...call, params: { ...call.params, _meta: forwardedMeta } });
  // A notification, which has no answer (no `id`), as a device telling what it measured, is tried once and not held: it
  // wakes no sleeping server (`server/decide.ts`), and a device keeps what it couldn't tell for next time
  // (`core/client/src/telemetry.rs`).
  const notification = !("id" in call);
  // Client telemetry batches (`notifications/one/measured`) are stamped with the verified user and device and forwarded
  // straight to the telemetry pipeline at the edge, so they land even while the server sleeps.
  let pipelined = false;
  if (call.method === "notifications/one/measured") {
    pipelined = await pipelineMeasured(env, call.params as Record<string, unknown> | undefined, from).catch(() => false);
  }
  // A device's request in the background (`rpc::background` in `core/client`), as its token's renewal, is tried once
  // and not held either: it wakes no sleeping server, and is asked again later (PTC, 5 Dec: each device's renewal
  // every half an hour woke it within a minute of each sleep).
  const background = "device" in from && meta.background === true;
  // Whether the call is held for a server, which its progress says (`streamed`).
  const held = { waiting: false };
  const server = () =>
    notification
      ? relayed(env, message, 0, client?.signal, "notification", client?.by)
      : background
        ? relayed(env, message, 0, client?.signal, "background", client?.by)
        : relayed(env, message, client?.hold, client?.signal, client?.request, client?.by, () => (held.waiting = true));
  // What the edge answers itself (`front.ts`) is answered here, for a person it knows; anything else is a server's.
  const forwarded: Promise<Forwarded> = notification || background || "webhook" in from ? server() : fronted(env, call, from, { ...meta, ...(mode && { mode }) }, traceparent, client, message).then((answer) => (answer === null ? server() : { answer }));
  // A request with a progress token from a client that takes a stream is told every second that it's still running,
  // as MCP's streamable HTTP has it: once it's run that long, it's answered with a stream of its progress and then
  // its answer, however long it runs. One answered sooner is answered as any other.
  const token = meta.progressToken;
  const streams = "id" in call && (typeof token === "string" || typeof token === "number") && headers?.get("accept")?.includes("text/event-stream");
  if (streams && (await Promise.race([forwarded.then(() => false), scheduler.wait(PROGRESS).then(() => true)]))) return streamed(env, forwarded, held, call.id, token);
  const reached = await forwarded;
  // None answering is the network asleep, for a request nobody waits on, which the next thing a person does wakes: not an
  // outage, as a device the edge answered isn't offline (`Client::request` in core/client). Or a server on its way, for any
  // request, while one restarts or the Cloudflare server starts, which the device says is waking up and asks again.
  if (!("answer" in reached)) {
    if (pipelined) return new Response(null, { status: 202 });
    return refuse(503, reached.why, Code.UNAVAILABLE, await unanswered(env, background));
  }
  // A notification has no answer.
  if (reached.answer === "") return new Response(null, { status: 202 });
  // From MCP's 2026-07-28, a version or method a server doesn't have is said in the status too.
  const error = modern ? (JSON.parse(reached.answer) as { error?: RpcError }).error : undefined;
  const at = is(error, Code.FAILED_PRECONDITION, "UNSUPPORTED_PROTOCOL_VERSION") ? 400 : error?.code === -32601 ? 404 : 200;
  return new Response(reached.answer, { status: at, headers: { "content-type": "application/json" } });
}

/**
 * `one/token`: the token of `device`, one of the network's own, that the relay and the edge take as the edge's word for it for an
 * hour, and whose it is; or that it's nobody's. The build it says it runs is kept for the devices' lists, once it's answered: a
 * device waits a few seconds for its token.
 */
async function issued(env: Env, call: Call, device: string, client?: { ctx?: ExecutionContext; user?: () => Promise<string | undefined> }) {
  const user = await client?.user?.();
  if (!user?.startsWith("users/") || user.includes("/links/") || !/^[0-9a-f]{64}$/.test(device) || !env.WHO?.token) return Response.json(shape.nobody(call.id, NOBODY));
  const token = await env.WHO.token(device);
  const kept = keepDevice(env, user, device, (call.params as { build?: Record<string, unknown> } | undefined)?.build).catch((error) => console.log(JSON.stringify({ token: "the device's build wasn't kept", device, error: String(error) })));
  if (client?.ctx) client.ctx.waitUntil(kept);
  else await kept;
  return Response.json(shape.reply(call.id, { token, who: user }));
}

const CORE_SERVICES = ["permissions", "soft-delete", "encryption", "vault"];

/** `one/platform` asked directly by a device running a device function (`core/runtime/src/device/blobs.rs`), answered on the edge. */
async function platformed(env: Env, call: Call, device: string, client?: { user?: () => Promise<string | undefined> }) {
  const user = await client?.user?.();
  if (!user?.startsWith("users/") || user.includes("/links/")) return Response.json(shape.nobody(call.id, NOBODY));
  const params = (call.params ?? {}) as Record<string, unknown>;
  const app = String(params.app ?? "");
  const what = String(params.what ?? "");
  if (!CORE_SERVICES.includes(app)) {
    const built = await durable(env.DEPLOY, "network", (d) => (d as unknown as { app(name: string): Promise<unknown> }).app(app));
    if (!built) return Response.json(shape.error(call.id, -32000, `There's no app ${app} on this network`));
  }
  const meta = (params._meta ?? {}) as Record<string, unknown>;
  const subject = typeof meta.subject === "string" ? meta.subject : user;
  const body = typeof params.body === "string" ? Uint8Array.fromBase64(params.body) : undefined;
  try {
    const res = await platformCall(env, what, params.args ?? {}, { app, subject, actor: user, caller: { kind: "person", user, device }, device }, body);
    const bytes = res.body ?? (res.stream ? new Uint8Array(await new Response(res.stream).arrayBuffer()) : undefined);
    return Response.json(shape.reply(call.id, { value: res.value, ...(bytes !== undefined && { body: bytes.toBase64() }) }));
  } catch (error) {
    return Response.json(shape.error(call.id, -32000, error instanceof Error ? error.message : String(error)));
  }
}

/**
 * The answer the edge gives to `call` itself, where `front.ts` has one, or `null` where a server is to answer: who it's from is a device its person is
 * known by here (`client.user`), or a sharing link's holder. What fails is the call's failure, as a server's would be.
 */
async function fronted(env: Env, call: Call, from: { device: string } | { link: string }, meta: Record<string, unknown>, traceparent: string | undefined, client?: { signal?: AbortSignal; ctx?: ExecutionContext; user?: () => Promise<string | undefined> }, message?: string): Promise<string | null> {
  if (typeof call.method !== "string" || !FRONTED.includes(call.method)) return null;
  // A device that's nobody's is told so, as it asks to be let in (`nobodys`).
  const user = "device" in from ? ((await client?.user?.()) ?? null) : null;
  const source = "device" in from ? { device: from.device, user } : { link: from.link };
  return front(env, { call: { id: call.id, method: call.method, params: call.params }, from: source, meta, traceparent, signal: client?.signal, ctx: client?.ctx, message }).catch((error: Error) => {
    console.log(JSON.stringify({ front: "the edge couldn't answer", method: call.method, error: String(error?.stack ?? error) }));
    return JSON.stringify(shape.error(call.id, -32603, `The network's edge couldn't answer: ${error?.message ?? error}`));
  });
}

/** What the edge may answer itself (`front.ts`). */
const FRONTED = ["initialize", "server/discover", "tools/list", "tools/call", "tasks/get", "tasks/update", "tasks/cancel", "resources/list", "resources/read"];

/** Why none of the network's servers answered, as a client is told (`NETWORK_ASLEEP`, `NETWORK_WAKING`, `NO_SERVER_ANSWERED`). */
async function unanswered(env: Env, background: boolean) {
  const seen = await durable(env.PRESENCE, "network", (presence) => presence.sleeping()).catch(() => null);
  return seen === "waking" ? "NETWORK_WAKING" : seen === "asleep" && background ? "NETWORK_ASLEEP" : "NO_SERVER_ANSWERED";
}

/** Stamps a client's `notifications/one/measured` records with the verified owner and device and sends them to the telemetry pipeline. */
async function pipelineMeasured(
  env: Env,
  params: Record<string, unknown> | undefined,
  from: Record<string, unknown>,
): Promise<boolean> {
  const part = env.PARTS?.["telemetry"];
  if (!part || !params) return false;
  const service = env[part as keyof Env] as unknown as Fetcher | undefined;
  if (typeof service?.fetch !== "function") return false;
  const rawOtlp = params.otlp;
  const otlp = (Array.isArray(rawOtlp) ? rawOtlp : rawOtlp ? [rawOtlp] : []) as { signal: string; otlp: string }[];
  const rawRecords = params.records;
  const records = (Array.isArray(rawRecords) ? rawRecords : rawRecords ? [rawRecords] : []) as Record<string, unknown>[];
  if (!records.length && !otlp.length) return false;
  const who = typeof from.who === "string" ? from.who : "";
  const owner = /^(?:(?:users|groups)\/[^/]+|network)(?=\/|$)/.exec(who)?.[0] ?? "link";
  const device = typeof from.device === "string" ? from.device : null;
  const nowUs = Date.now() * 1000;
  const traces: Record<string, unknown>[] = [];
  const logs: Record<string, unknown>[] = [];
  const metrics: Record<string, unknown>[] = [];
  for (const r of records) {
    if (typeof r?.name !== "string") continue;
    const attrs: Record<string, unknown> = { ...(typeof r.attributes === "object" && r.attributes !== null ? (r.attributes as Record<string, unknown>) : {}), "one.for": owner, ...(device && { "one.device": device }) };
    const timeUs = typeof r.time === "number" ? Math.round(r.time * 1000) : nowUs;
    const error = typeof r.error === "string" ? r.error.slice(0, 1000) : null;
    const serviceName = typeof attrs["service.name"] === "string" ? (attrs["service.name"] as string) : "one-client";
    if (typeof r.value === "number") {
      metrics.push({
        timestamp: timeUs,
        metric_name: r.name.slice(0, 1000),
        value: r.value,
        le: null,
        service_name: serviceName,
        host_name: null,
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_tool: typeof attrs["one.tool"] === "string" ? attrs["one.tool"] : null,
        one_outcome: typeof attrs["one.outcome"] === "string" ? attrs["one.outcome"] : null,
        one_for: owner,
        one_device: device,
        attributes: attrs,
      });
    } else if (typeof r.took === "number") {
      const durationNano = Math.round(r.took * 1e6);
      traces.push({
        timestamp: Math.max(0, timeUs - Math.round(r.took * 1000)),
        timestamp_end: timeUs,
        duration_nano: durationNano,
        trace_id: typeof r.traceId === "string" ? r.traceId : "",
        span_id: "",
        parent_span_id: typeof r.spanId === "string" ? r.spanId : "",
        span_kind: r.kind === "client" ? "SPAN_KIND_CLIENT" : r.kind === "server" ? "SPAN_KIND_SERVER" : "SPAN_KIND_INTERNAL",
        span_name: r.name.slice(0, 1000),
        span_status_code: error ? "STATUS_CODE_ERROR" : "STATUS_CODE_UNSET",
        span_status_message: error ?? "",
        service_name: serviceName,
        host_name: null,
        service_version: null,
        os_type: null,
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_tool: typeof attrs["one.tool"] === "string" ? attrs["one.tool"] : null,
        one_outcome: typeof attrs["one.outcome"] === "string" ? attrs["one.outcome"] : null,
        one_for: owner,
        one_device: device,
        one_server: null,
        http_status_code: typeof attrs["http.response.status_code"] === "number" ? Math.trunc(attrs["http.response.status_code"] as number) : null,
        span_attributes: attrs,
        resource_attributes: { "service.name": serviceName, "one.for": owner, ...(device && { "one.device": device }) },
        span_events: [],
      });
    } else {
      logs.push({
        timestamp: timeUs,
        observed_timestamp: nowUs,
        trace_id: typeof r.traceId === "string" ? r.traceId : "",
        span_id: typeof r.spanId === "string" ? r.spanId : "",
        severity_number: error ? 17 : 9,
        severity_text: error ? "ERROR" : "INFO",
        body: error ?? r.name.slice(0, 1000),
        event_name: r.name.slice(0, 1000),
        service_name: serviceName,
        host_name: null,
        one_app: typeof attrs["one.app"] === "string" ? attrs["one.app"] : null,
        one_for: owner,
        one_device: device,
        log_attributes: { ...attrs, "event.name": r.name.slice(0, 1000) },
        resource_attributes: { "service.name": serviceName, "one.for": owner, ...(device && { "one.device": device }) },
      });
    }
  }
  if (!traces.length && !logs.length && !metrics.length && !otlp.length) return false;
  const res = await service.fetch("https://internal/telemetry/client", {
    method: "POST",
    headers: { "content-type": "application/json", "one-internal-telemetry": "1" },
    body: JSON.stringify({ traces, logs, metrics, ...(otlp.length && { otlp, owner, device }) }),
  });
  return res.ok;
}

/**
 * The answer to the request `id`, which carries `token`, as a stream of server-sent events: MCP's progress
 * notification every second while it runs, how far it is being the seconds it's run, as a server says it, and then
 * the answer. While no server has taken the call (`held`), each says in its `message` that the server is waking up,
 * which a client shows. Whoever asked closing it stops the telling, and the servers are told it went (`forward`).
 */
function streamed(env: Env, forwarded: Promise<Forwarded>, held: { waiting: boolean }, id: unknown, token: string | number) {
  let ran = 1;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const stream = writable.getWriter();
  const send = (message: string) => stream.write(new TextEncoder().encode(`event: message\ndata: ${message}\n\n`));
  const progress = () => send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ran++, ...(held.waiting && { message: "Waking up the server…" }) } }));
  // A stream that can't be written to has ended, and the write of the answer below says so.
  const telling = setInterval(() => progress().catch(() => clearInterval(telling)), PROGRESS);
  (async () => {
    try {
      await progress();
      const reached = await forwarded;
      await send("answer" in reached ? reached.answer : JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: reached.why, data: status(Code.UNAVAILABLE, await unanswered(env, false), reached.why) } }));
    } finally {
      clearInterval(telling);
      await stream.close();
    }
  })();
  return new Response(readable, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}

/**
 * Which of the headers MCP's streamable HTTP has a request carry, from 2026-07-28, doesn't say what its body does, if
 * one doesn't. A name that isn't plain ASCII is sent in base64, between `=?base64?` and `?=`. A task's request names
 * its task, as MCP's Tasks have it.
 */
function mismatched(headers: Headers, call: Call) {
  const tasked = ["tasks/get", "tasks/update", "tasks/cancel"].includes(call.method as string);
  const named = tasked || ["tools/call", "resources/read", "prompts/get"].includes(call.method as string);
  const sent = headers.get("mcp-name");
  const encoded = sent && /^=\?base64\?(.*)\?=$/.exec(sent);
  const name = encoded ? new TextDecoder().decode(Uint8Array.from(atob(encoded[1]), (c) => c.charCodeAt(0))) : sent;
  const expected: [string, unknown, string | null][] = [
    ["MCP-Protocol-Version", call.params?._meta?.[VERSION], headers.get("mcp-protocol-version")],
    ["Mcp-Method", call.method, headers.get("mcp-method")],
    ...(named ? [["Mcp-Name", tasked ? call.params?.taskId : (call.params?.name ?? call.params?.uri), name] as [string, unknown, string | null]] : []),
  ];
  const wrong = expected.find(([, body, header]) => header === null || body !== header);
  return wrong && `${wrong[0]} header value '${wrong[2] ?? ""}' does not match body value '${wrong[1] ?? ""}'`;
}

/**
 * The `traceparent` of this request's span, as W3C's Trace Context has it: under `parent`, the client's, which it
 * sends in `_meta` as MCP has it or as a header, if any. It's said in a line GreptimeDB's edge function reads
 * (`apps/greptimedb/edge/worker.ts`), and carried to the server.
 */
function traced(parent: unknown) {
  const random = (bytes: number) => hex.encode(randomBytes(bytes));
  const under = typeof parent === "string" ? /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(parent) : null;
  const traceparent = `00-${under?.[1] ?? random(16)}-${random(8)}-01`;
  console.log(JSON.stringify({ telemetry: { traceparent, parent: under?.[0] } }));
  return traceparent;
}

/** Whether a server answered that the device is nobody's. The answer is left to be sent on if it isn't. */
async function nobodys(answer: Response) {
  // A stream ran past what a server says of a device at once.
  if (answer.status !== 200 || answer.headers.get("content-type") !== "application/json") return false;
  const response = await answer.clone().json<{ error?: RpcError }>();
  return nobody(response.error);
}

/**
 * Where a signed-in browser's apps' files are, `/apps/<its session, signed>`, and the device it is: its session, as
 * Devices lists it, and its key, as a server knows it, which it fills a tool's `device` input in with. An app's page has an origin of its own in the web client, so its files are asked for with no
 * cookie, and the signed session in their address says whose they are.
 */
async function apps(request: Request, env: Env) {
  const who = await signedIn(request, env);
  if ("refused" in who || !who.apps) return problem(401, "Sign in");
  return withCookies(Response.json({ apps: who.apps, device: who.session, key: who.device }), who.cookies);
}

/** `answer`, with the cookies of a browser's session the app that signs people in renewed, if it did. */
function withCookies(answer: Response, cookies: string[] = []) {
  for (const cookie of cookies) answer.headers.append("set-cookie", cookie);
  return answer;
}

/**
 * What an app's page loads in the web client: `/apps/<session, signed>/<app>/<app>/<path>` is `path` among the
 * latest files of `app` that a server lists for that session's person, as the app's client has them at its own
 * address for each app (`clients/app/src/lib.rs`). An app opened for a group or the network says so after its name,
 * last part first (`notes.family.groups`).
 *
 * `<app>@<version>` in place of the second `<app>` is that version's file, which never changes, so it's kept in
 * Cloudflare's cache for whoever asked and answered from there, with no server asked, and in the browser's (`private,
 * immutable`). A page asked for by its app's name alone loads the rest by its version, as its `<base>` says.
 *
 * A file is read from a server once at a time in an isolate: the web client asks for all of a version's files as its
 * page opens (`preload` in clients/web/host.js), and the page's frame, asking for one as it's read, is answered by
 * that read.
 */
/** The apps' files this isolate is reading from a server, by where each is kept, so one asked for while it's read waits for that read (`file`). */
const reading = new Map<string, Promise<Response>>();

async function file(request: Request, env: Env, url: URL, ctx: ExecutionContext) {
  return served(request, env, url, ctx).catch((error: Error) => {
    console.log(JSON.stringify({ apps: "a page's file failed", path: url.pathname.split("/").slice(3).join("/"), error: String(error?.stack ?? error) }));
    throw error;
  });
}

async function served(request: Request, env: Env, url: URL, ctx: ExecutionContext) {
  const [session, host, named, ...path] = url.pathname.slice("/apps/".length).split("/");
  const [app, pinned] = named.split("@");
  // Why it isn't answered, which the page, whose origin is its own (below), is let read: a browser hides an answer
  // from elsewhere that doesn't say so as "Failed to fetch", whatever its status.
  const failed = (status: number, detail: string) => problem(status, detail, {}, { "access-control-allow-origin": "*" });
  const who = await signedIn(request, env);
  if ("refused" in who) return failed(401, "Sign in again");
  const [, ...whose] = host.split(".");
  const meta = whose.length ? { _meta: { subject: whose.reverse().join("/") } } : {};
  // Where it is, as its page says it didn't load: its session is this browser's alone, and isn't said.
  const where = [host, named, ...path].join("/");
  // Its servers' answer, or what they said instead, as the page is answered: none answering is a 503 that says so,
  // not a page that isn't there.
  const ask = async <Result,>(method: string, params: object): Promise<Result | Response> => {
    const answer = await forward(env, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, ...meta } }), { device: who.device }, undefined, undefined, { signal: request.signal, user: async () => who.who });
    const { result, error } = await answer.json<{ result?: Result; error?: { message?: string } }>().catch(() => ({}) as { result?: Result; error?: { message?: string } });
    if (answer.ok && result) return result;
    return failed(answer.ok ? 404 : answer.status, error?.message ?? `There's nothing at ${where}`);
  };
  const listed = pinned ? null : await ask<{ resources: { uri: string }[] }>("resources/list", {});
  if (listed instanceof Response) return listed;
  const version = pinned ?? listed?.resources.map(({ uri }) => uri.split("/")).find(([scheme, , of]) => scheme === "ui:" && of === app)?.[3];
  if (!version) return failed(404, `There's nothing at ${where}`);
  // Kept for whoever it was read for, as a server may answer another person otherwise.
  const kept = new Request(`${url.origin}/apps/${who.who}/${host}/${app}@${version}/${path.join("/")}`);
  let loading = reading.get(kept.url);
  if (!loading) {
    loading = (async () => {
      const found = await caches.default.match(kept);
      if (found) return found;
      const read = await ask<{ contents: { blob?: string; text?: string; mimeType: string }[] }>("resources/read", { uri: `ui://${app}/${version}/${path.join("/")}` });
      if (read instanceof Response) return read;
      const content = read.contents?.[0];
      if (!content) return failed(404, `There's nothing at ${where}`);
      const body = content.blob ? Uint8Array.from(atob(content.blob), (char) => char.charCodeAt(0)) : content.text;
      const made = new Response(body, { headers: { "content-type": content.mimeType.replace(";profile=mcp-app", ""), "cache-control": "public, max-age=31536000, immutable" } });
      ctx.waitUntil(caches.default.put(kept, made.clone()));
      return made;
    })().finally(() => reading.delete(kept.url));
    reading.set(kept.url, loading);
  }
  const found = (await loading).clone();
  if (!found.ok) return found;
  const headers = {
    "content-type": found.headers.get("content-type") ?? "",
    // What an app's page may load, which is what an MCP App may by default and what the app lets one
    // (`APP_MAY_LOAD` in `clients/app/src/lib.rs`): its own app's files and the UI library, which are all
    // here, and nothing from anywhere else; and in a frame, another app's page, which is here too (`Frame`).
    "content-security-policy": `default-src 'none'; script-src ${url.origin} 'unsafe-inline'; style-src ${url.origin} 'unsafe-inline'; img-src ${url.origin} data:; media-src ${url.origin} data:; font-src ${url.origin} data:; connect-src 'none'; frame-src ${url.origin}; object-src 'none'; base-uri ${url.origin}`,
    // The page's origin is its own, so what it loads from here is from elsewhere to it.
    "access-control-allow-origin": "*",
    // Its address has its session in it, so it's this browser's alone. A page asked for by its app's name is
    // whichever version is latest.
    "cache-control": pinned ? "private, max-age=31536000, immutable" : "no-store",
  };
  if (pinned || !headers["content-type"].startsWith("text/html")) return new Response(found.body, { headers });
  // Before anything in it that has an address, its import map too, but after its doctype, which a browser reads first.
  const base = `<base href="${url.origin}/apps/${session}/${host}/${app}@${version}/${path.slice(0, -1).map((part) => `${part}/`).join("")}">`;
  const page = (await found.text()).replace(/^(\s*<!doctype html>)?/i, (doctype) => doctype + base);
  return new Response(page, { headers });
}
