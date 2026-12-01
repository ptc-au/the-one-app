// The edge's side of the relay (`worker.ts`, a Worker of its own, which holds every server's and device's connection):
// it passes a call that came in at the address over the web to a server, tells every server what a piece here has to
// say, and says who's here. The rest of the edge calls it as functions (`forward`, `notify`, `presence`), and an app's
// part through `RelayEntrypoint`, which `edge.js` binds it to as RELAY. It reaches the relay's Durable Object by its
// binding RELAY, and the relay's Worker by RELAY_WORKER, to which it passes the relay's own paths.
//
// A server says what it is here as that changes (`/relay/seen`), and Update Now (`/relay/update`) and a build
// published (`/relay/released`) are told to the network's updater (`updater/updater.ts`); only a ready server is sent
// calls.
//
// Parts of the platform talk where the protocols they speak overlap (`OneCore.Protocol`): a server says the range it
// speaks, and its build, as it says what it is. A call from outside goes only to a server that talks with the edge,
// and says the edge's protocol and build: a rule apart from being ready.
import { WorkerEntrypoint } from "cloudflare:workers";
import { verifiedKey, hex } from "../ask.ts";
import { admits, reader } from "../presigner/presigner.ts";
import { followCore } from "../updater/core.ts";
import type { Input, Reported } from "../updater/rules.ts";
import { relay as relayed, spoken, talk, SPEAKS, type Presence, type Protocol, type ServerDaemonStatus, type ServerMembership } from "./common.ts";
import type { Relay } from "./worker.ts";
import { order, learned, ranOn, HEAD } from "./route.ts";

/**
 * How long a server has to answer a ping before a call goes to another: a server that's registered here may be a
 * machine that has just gone to sleep or is restarting, whose connection hasn't ended yet. It's well inside what an
 * MCP client waits for (Claude's 30 seconds), and long enough for a server across the world. How long the call
 * itself then takes is its tool's.
 */
const REACH = 5_000;
/**
 * How long a call is held for a server to take it, in milliseconds, where none is ready but one is coming back (`coming`),
 * as `OneCore.Servers.back/1` has servers wait, or where the ready ones didn't answer, as servers whose connections a
 * deploy of the relay ended are connecting again. A server restarting onto a build is back in 7 to 24 s (PTC, 23 Nov),
 * the network's fallback server is ready 11 to 35 s after it starts (27 Nov), and an MCP client waits 30 s for an answer
 * (Claude's): it's told the network is starting within that, rather than seeing its own timeout.
 */
const HOLD = 25_000;
/** How recently a server that isn't connected left for it to be coming back, in milliseconds (`OneCore.Servers`' `@left`). */
const LEFT = 60_000;
/**
 * Whether a server whose presence is `here` is starting, stopping, or left within `LEFT`: it's coming back. The
 * network's fallback server is starting from the moment it's started (`fallback/worker.ts`), and a server the relay held
 * when it started again left as it did (`worker.ts`).
 */
const coming = (here: Presence | null) =>
  here?.server_daemon_status === "starting" ||
  here?.server_daemon_status === "stopping" ||
  (here?.connected === false && here.last_seen !== undefined && Date.now() - here.last_seen < LEFT);
/** MCP's ping, which a server answers at once, whoever asks. */
const MCP_PING = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" });
/** What a caller is told where no server took a call: one is coming back, or none is on. */
const STARTING = "This network's servers are starting. Try again in a minute.";
const NONE = "None of this network's servers answered. Try again once one is on.";
/**
 * The requests MCP says only read (its lists, and reading a resource or a prompt), which a server that went away before
 * answering may be asked of another, as nothing was done: an app's page (`/apps/`) is read so.
 */
const READS = new Set(["ping", "tools/list", "prompts/list", "prompts/get", "resources/list", "resources/templates/list", "resources/read"]);
/** What a range is, said: `1`, `1 to 2`, or `none`. */
const named = (protocol: Protocol | undefined) => (!protocol ? "none" : protocol.oldest === protocol.newest ? `${protocol.oldest}` : `${protocol.oldest} to ${protocol.newest}`);

/** A W3C `traceparent`: its trace and span. */
const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

const MEMBERSHIPS: ServerMembership[] = ["joining", "active", "leaving"];
const SAID: ServerDaemonStatus[] = ["starting", "running", "stopping"];

/** What a server says of its update, which the relay passes to the network's updater. */
const UPDATE: (keyof Reported)[] = [
  "name",
  "installed",
  "server_update_status",
  "next_build",
  "program_name",
  "program",
  "next_program",
  "went_back",
  "deploys_edge",
  "edge_went_back",
];

const refuse = (status: number, why: string) => new Response(why, { status });

/**
 * Whoever signed `request` with its `body`, if the network admits them, as `admitted` (`{until}` for a device's run
 * of a client, whose token expires), with what the body says, JSON's, or `{}` with none; or the refusal they're
 * answered: 403 for one the network doesn't know, and 400 for a body that isn't JSON.
 */
async function admit(env: Env, request: Request, body: string) {
  const key = await verifiedKey(request, body);
  const admitted = key && (await admits(reader(env), key, request.headers.get("one-token")));
  if (!key || !admitted) return refuse(403, "This network doesn't know you");
  try {
    return { key, admitted, said: JSON.parse(body || "{}") as Record<string, unknown> };
  } catch {
    return refuse(400, "What was sent isn't JSON");
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/relay/seen") return handleSeen(env, request, url);
    if (url.pathname === "/relay/update") return handleUpdate(env, request);
    if (url.pathname === "/relay/released") return handleReleased(env, request);
    return env.RELAY_WORKER.fetch(request);
  },
} satisfies ExportedHandler<Env>;

/**
 * What came of a call passed to a server: its `answer`, or `why` none was given, with the `server` that took the call
 * where it left before it answered.
 */
export type Forwarded = { server: string; answer: string } | { server?: string; why: string };

/**
 * Says a span of what the edge did for the call whose span is `parent`, a `traceparent`, called `name`, from `start`
 * to now, which Telemetry's Tail Worker keeps under it (`apps/telemetry/edge/worker.ts`). With no parent, nothing.
 */
export function step(parent: string | undefined, name: string, start: number, attributes: Record<string, string | number | boolean> = {}, error?: string) {
  const trace = TRACE.exec(parent ?? "")?.[1];
  if (!trace) return;
  const traceparent = `00-${trace}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  console.log(JSON.stringify({ telemetry: { name, traceparent, parent, start, end: Date.now(), attributes, ...(error && { error }) } }));
}

/** Gives what `promise` gives, saying how long it took as a span of `name` under `parent` (`step`). */
function timed<T>(parent: string | undefined, name: string, promise: Promise<T>, attributes?: Record<string, string | number | boolean>) {
  const start = Date.now();
  return promise.then(
    (value) => (step(parent, name, start, attributes), value),
    (error: Error) => {
      step(parent, name, start, attributes, error.message);
      throw error;
    },
  );
}

/** `message` as the edge passes it to a server: saying the edge's protocol and build. */
function stamped(env: Env, message: string) {
  const call = JSON.parse(message);
  return JSON.stringify({ ...call, params: { ...call.params, _meta: { ...call.params?._meta, protocol: SPEAKS, version: env.VERSION } } });
}

/**
 * Passes an outsider's `message` to one of `servers`, by their keys: the first of them to show it's there by answering
 * a ping within `REACH`. Where none does, the call is held for up to `hold` milliseconds for one coming back, or
 * connecting again, and tried as one does. The wait for the answer is on a connection the relay holds asleep, so
 * nothing is billed for it, and it's as long as the call takes. It's under the span of the request that asked, whose
 * `traceparent` the message carries, and says in that span which server answered, or why none did.
 */
export async function forward(env: Env, servers: string[], message: string, hold = HOLD, route?: string): Promise<Forwarded> {
  const until = Date.now() + hold;
  message = stamped(env, message);
  const parent: string | undefined = JSON.parse(message).params?._meta?.traceparent;
  const said = (attributes: Record<string, string | number>, error?: string) => console.log(JSON.stringify({ telemetry: { attributes, error } }));

  if (!servers.length) return { why: "None of this network's servers is on yet. Turn one on, then try again." };
  // Only a server that talks with the edge is asked, and only one that's ready, or isn't known not to be.
  const routed = await timed(parent, "relay route", relay(env, (relay) => relay.route(servers, route)));
  const { protocols, ran } = routed;
  const talking = servers.filter((server) => talk(protocols[server]));
  if (!talking.length) {
    said({ "one.servers": servers.length }, `None of its ${servers.length} servers speaks a protocol the edge's ${named(SPEAKS)} does: ${servers.map((server) => `${server.slice(0, 8)} ${named(protocols[server])}`).join(", ")}`);
    const theirs = [...new Set(servers.map((server) => named(protocols[server])))].join(" and ");
    return { why: `The edge and this network's servers don't speak a protocol version in common: the edge speaks ${named(SPEAKS)}, the servers ${theirs}. Update whichever is older, then try again.` };
  }
  const ping = (server: string) =>
    timed(parent, "relay ping", reach(relay(env, (relay) => relay.fetch(`https://relay/call?to=${server}`, { headers: { upgrade: "websocket" } })), server, Math.max(Math.min(REACH, until - Date.now()), 0)), { "one.server": server.slice(0, 8) });
  // Whether a server that was ready didn't answer, as one whose connection is being made again doesn't.
  let missed = false;
  // Whether the server that last ran the call's app, pinged first, didn't answer within `HEAD` (`route.ts`).
  let late = false;
  let here = routed.presence;
  // The servers that went away before they answered a read, which another is asked instead.
  const gone = new Set<string>();
  const reads = READS.has(JSON.parse(message).method);
  for (let round = 0; ; round++) {
    const ready = talking.filter((server) => here[server]?.server_ready !== false && !gone.has(server));
    // The server that last ran its app is pinged first, alone, then the rest, only where it didn't answer within `HEAD`.
    const groups = round ? [ready] : order(ready, ran);
    const pinged: string[] = [];
    const tries: ReturnType<typeof ping>[] = [];
    const tried = Date.now();
    let reached: Awaited<ReturnType<typeof ping>> | null = null;
    for (const [at, group] of groups.entries()) {
      for (const server of group) (pinged.push(server), tries.push(ping(server)));
      if (at === groups.length - 1) break;
      reached = await Promise.race([Promise.any(tries), scheduler.wait(HEAD).then(() => null)]).catch(() => null);
      if (reached) break;
      // Only the server that last ran its app, pinged alone, is slow for missing it.
      if (at === 0 && group.length === 1 && group[0] === ran?.server) late = true;
    }
    // With none reached, `error` below says why each try failed.
    reached ??= await Promise.any(tries).catch(() => null);
    for (const tried of tries) tried.then((other) => other !== reached && other.close(), () => {});
    if (reached) {
      const server = reached.server;
      const asked = Date.now();
      const answer = await reached.ask(message);
      reached.close();
      step(parent, "relay ask", asked, { "one.server": server.slice(0, 8), "one.bytes": answer?.length ?? 0, ...(ran && { "one.first": groups[0].includes(server) }) });
      if (answer === null && reads && ready.length > 1 && Date.now() < until) {
        gone.add(server);
        continue;
      }
      said({ "one.servers": ready.length, "one.server": server.slice(0, 8) }, answer === null ? `${server.slice(0, 8)} left before it answered` : undefined);
      const keep = route === undefined ? undefined : learned(ran, late, server, ranOn(answer, server));
      if (keep) await relay(env, (relay) => relay.ran(route!, keep)).catch(() => {});
      return answer === null ? { server, why: NONE } : { server, answer };
    }
    missed ||= ready.some((server) => here[server]?.server_ready);
    const back = talking.some((server) => coming(here[server]));
    const left = until - Date.now();
    // A server that's there but busy, as one building every app again for a new build is, says nothing new, so where
    // ready ones didn't answer, the wait for another ends `REACH` before the hold does, and each ready one is pinged
    // again with time to answer, where the last round had none left and every server failed it "within 0 s". With
    // none ready, it waits for one as long as the hold lasts. It waits for a server it didn't just try, or one that
    // wasn't ready or connected again since, and is given what's here as it's woken.
    const within = ready.length ? left - REACH : left;
    if (within > 0 && (back || missed)) {
      using held = await timed(parent, "relay hold", relay(env, (relay) => relay.ready(talking, within, { servers: ready, at: tried })));
      here = Object.fromEntries(Object.entries(held));
      continue;
    }
    const keep = route === undefined ? undefined : learned(ran, late, undefined, undefined);
    if (keep) await relay(env, (relay) => relay.ran(route!, keep)).catch(() => {});
    // With none reached, every try has failed, and each says why.
    const why = (tried: Promise<unknown>, at: number) => tried.then(() => "", (error: Error) => `${pinged[at].slice(0, 8)} ${error.message}`);
    said(
      { "one.servers": talking.length },
      ready.length
        ? `None of its ${ready.length} servers answered: ${(await Promise.all(tries.map(why))).join("; ")}`
        : `None of its ${talking.length} servers is ready: ${talking.map((server) => `${server.slice(0, 8)} ${here[server]?.server_ready_reason}`).join(", ")}`,
    );
    return { why: back ? STARTING : NONE };
  }
}

/**
 * Keeps `message` in the relay for the first of `servers` to be ready, as a webhook no server took: whether it was kept,
 * which it isn't where the relay holds as many as it keeps.
 */
export async function keep(env: Env, servers: string[], message: string): Promise<boolean> {
  return relay(env, (relay) => relay.keep(servers, stamped(env, message)));
}

/** Tells every server that's here `message`, which none answers: a JSON-RPC notification. */
export async function notify(env: Env, message: string): Promise<void> {
  await relay(env, (relay) => relay.fetch("https://relay/notify", { method: "POST", body: message }));
}

/**
 * A connection down which the relay passes each notification `servers` say to the clients watching them
 * (`notifications/one/changed`), as one of them says it, for as long as it's open.
 */
export async function listen(env: Env, servers: string[]): Promise<WebSocket> {
  const { webSocket } = await relay(env, (relay) => relay.fetch(`https://relay/listen?servers=${servers.join(",")}`, { headers: { upgrade: "websocket" } }));
  if (!webSocket) throw new Error("The relay didn't take the connection");
  webSocket.accept();
  return webSocket;
}

/** Whether each of `keys`, servers' and devices', is here (`Presence`), or `null` for one never seen. */
export async function presence(env: Env, keys: string[]): Promise<Record<string, Presence | null>> {
  // Disposed of once it's copied, so the relay's call ends as it answers. Its own keys are copied, not its disposer.
  using presence = await relay(env, (relay) => relay.ready(keys, 0));
  return Object.fromEntries(Object.entries(presence));
}

/**
 * The relay, for an app's part (`RELAY`): `forward`, `notify` and `presence`. A call it forwards is a span of its own,
 * under the part's, which the server's is under in turn (W3C's Trace Context), from here to the answer: the call
 * lives on past it while its connections close, which isn't the call's.
 */
export class RelayEntrypoint extends WorkerEntrypoint<Env> {
  async forward(servers: string[], message: string) {
    const start = Date.now();
    const call = JSON.parse(message);
    const parent: string | undefined = call.params?._meta?.traceparent;
    const traceparent = `00-${TRACE.exec(parent ?? "")?.[1] ?? hex.encode(crypto.getRandomValues(new Uint8Array(16)))}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
    try {
      const forwarded = await forward(this.env, servers, JSON.stringify({ ...call, params: { ...call.params, _meta: { ...call.params?._meta, traceparent } } }));
      return "answer" in forwarded ? forwarded : null;
    } finally {
      console.log(JSON.stringify({ telemetry: { traceparent, parent, start, end: Date.now() } }));
    }
  }

  notify(message: string) {
    return notify(this.env, message);
  }

  presence(keys: string[]) {
    return presence(this.env, keys);
  }
}

/**
 * A server or a device of the network's asks who's here, of the keys it names: `?keys=<key>,<key>`, and is told
 * `{"presence": {<key>: <Presence>}, "protocol": <the edge's>}` and the edge's build as `one-version`. A server says
 * what it is with a POST of `{"server_membership": <it>, "server_daemon_status": <it>, "version": <its build>,
 * "protocol": <its>}`, as that changes. Whether it's overloaded isn't its to say: the relay judges it
 * (`relay/detector.ts`).
 */
async function handleSeen(env: Env, request: Request, url: URL) {
  const admitted = await admit(env, request, request.method === "POST" ? await request.text() : "");
  if (admitted instanceof Response) return admitted;
  const { key } = admitted;
  if (request.method === "POST") {
    if (admitted.admitted.until !== undefined) return refuse(403, "Only a server says what it is");
    const said = admitted.said as { server_membership?: ServerMembership; server_daemon_status?: ServerDaemonStatus; version?: unknown; protocol?: unknown } & Reported;
    const version = typeof said.version === "string" ? said.version : undefined;
    const protocol = spoken(said.protocol);
    const status = MEMBERSHIPS.includes(said.server_membership!) && SAID.includes(said.server_daemon_status!)
      ? { server_membership: said.server_membership!, server_daemon_status: said.server_daemon_status!, at: Date.now() }
      : undefined;
    const update: Reported = {
      version,
      ...Object.fromEntries(Object.entries(said).filter(([name]) => UPDATE.includes(name as keyof Reported))),
    };
    const error = !talk(protocol) ? `${key.slice(0, 8)} speaks protocol ${named(protocol)} and the edge ${named(SPEAKS)}, so the edge sends it nothing until one is updated` : undefined;
    if (!version) return refuse(400, `A server says its build, {"version": <it>}`);
    const now = await relay(env, (relay) => relay.report(key, version, protocol, status, update));
    const attributes = Object.fromEntries(Object.entries({ server: key.slice(0, 8), ...now }).map(([name, value]) => [`one.${name}`, value]));
    console.log(JSON.stringify({ telemetry: { start: Date.now(), end: Date.now(), attributes, error } }));
    if (!status) return refuse(400, `A server says what it is with {"server_membership": ${MEMBERSHIPS.join("|")}, "server_daemon_status": ${SAID.join("|")}}`);
    return new Response(null, { status: 204 });
  }
  const keys = (url.searchParams.get("keys") ?? "").split(",").filter((key) => /^[0-9a-f]{64}$/.test(key));
  const here = await presence(env, keys.slice(0, 1000));
  // With `ping`, each server is pinged as one is before it's given an outsider's call, and whether it `answered`
  // within `REACH`, or the `within` milliseconds the caller can spare if that's less, is said too: a connection that
  // has gone quiet stays here for up to `SILENT`, as a machine that has just gone to sleep does, so being connected
  // doesn't say a server would answer.
  if (url.searchParams.has("ping")) {
    const within = Math.min(Number(url.searchParams.get("within")) || REACH, REACH);
    for (const server of keys.slice(0, 10)) {
      const call = relay(env, (relay) => relay.fetch(`https://relay/call?to=${server}`, { headers: { upgrade: "websocket" } }));
      const answered = await reach(call, server, within).then(({ close }) => (close(), true), () => false);
      here[server] = { ...(here[server] ?? { connected: false }), answered };
    }
  }
  return Response.json({ presence: here, protocol: SPEAKS }, { headers: { "one-version": env.VERSION } });
}

/**
 * A server asks for Update Now, `{"now": true}`, with a POST, and the network's updater's status is given; a GET,
 * from any of the network's own, gives it. What the core released the edge tells the updater itself
 * (`../updater/core.ts`).
 */
async function handleUpdate(env: Env, request: Request) {
  const admitted = await admit(env, request, request.method === "POST" ? await request.text() : "");
  if (admitted instanceof Response) return admitted;
  let input: Input = { status: true };
  if (request.method === "POST") {
    if (admitted.admitted.until !== undefined) return refuse(403, "Only a server asks for Update Now");
    if (admitted.said.now !== true) return refuse(400, 'A server asks {"now": true}');
    input = { now: true };
  }
  return Response.json(await relay(env, (relay) => relay.updated(input)), { headers: { "one-version": env.VERSION } });
}

/**
 * A release says it has published (`tooling/release`), with a POST of nothing: the edge reads what the core has released
 * now (`../updater/core.ts`), as it does every few minutes, and says the newest build it found. It names no build, so
 * whoever asks, a network takes only the core's own release.
 */
async function handleReleased(env: Env, request: Request) {
  if (request.method !== "POST") return refuse(405, "A release says it has published with a POST");
  return Response.json({ published: (await followCore(env)) ?? null }, { headers: { "one-version": env.VERSION } });
}

/** Gives what `call` gives of the network's one relay, as the relay's Worker reaches it (`worker.ts`). */
const relay = <T,>(env: Env, call: (relay: DurableObjectStub<Relay>) => Promise<T>) => relayed(env.RELAY, call);

/**
 * A connection to `server`, the relay's answer to `call`, once it has answered a ping within `within` milliseconds,
 * `REACH` unless the caller can spare less: `ask` sends a message and gives its answer, or `null` if the server left
 * first. Rejects for a server that isn't here or didn't answer.
 */
async function reach(call: Promise<Response>, server: string, within = REACH) {
  const { webSocket } = await call;
  if (!webSocket) throw new Error("isn't connected to the relay");
  webSocket.accept();
  let answered: ((answer: string | null) => void) | undefined;
  webSocket.addEventListener("message", (event) => answered?.(event.data as string));
  webSocket.addEventListener("close", () => answered?.(null));
  const ask = (message: string) => {
    webSocket.send(message);
    return new Promise<string | null>((resolve) => (answered = resolve));
  };
  const close = () => webSocket.close(1000, "Done");
  const pong = await Promise.race([ask(MCP_PING), scheduler.wait(within).then(() => null)]);
  if (pong === null) {
    close();
    throw new Error(`didn't answer a ping within ${within / 1000} s`);
  }
  return { server, ask, close };
}
