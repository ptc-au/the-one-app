// The edge's side of the network's relay, which one of the network's servers runs
// (`core/runtime/src/serve/tunnel.rs`): it says who's
// here (`Presence`), whom the relay admits (`/relay/admits`), and passes the relay's own paths on to its tunnel.
//
// A server says what it is here over its WebSocket as that changes (`/presence`), and Update Now (`/relay/update`) and a
// build published (`/relay/released`) are told to the network's updater (`updater/updater.ts`).
//
// Parts of the platform talk where the protocols they speak overlap (`core/protocol.json`): a server says the range it
// speaks, and its build, as it says what it is, and a call from outside says the edge's (`origin.ts`).
import { isKey, unsigned, verifiedKey } from "../ask.ts";
import type { Subscription } from "./presence.ts";
import { inside, reached } from "../origin.ts";
import { admits, servers } from "../network.ts";
import { followCore } from "../updater/core.ts";
import type { Input, Reported } from "../updater/rules.ts";
import { durable } from "../durable.ts";
import { presence, SPEAKS, type Presence } from "./common.ts";
import { callDevice } from "./link.ts";

const refuse = (status: number, why: string) => new Response(why, { status });

/**
 * Whoever signed `request` with its `body`, if the network admits them, as `admitted` (`{until}` for a device's run
 * of a client, whose token expires), with what the body says, JSON's, or `{}` with none; or the refusal they're
 * answered: 403 for one the network doesn't know, and 400 for a body that isn't JSON.
 */
async function admit(env: Env, request: Request, body: string) {
  const key = await verifiedKey(request, body);
  const admitted = key && (await admits(env, key, request.headers.get("one-token")));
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
    // `/relay/seen` is what clients and servers from before 2 Dec ask it as.
    if (url.pathname === "/presence" || url.pathname === "/relay/seen") return handleSeen(env, request, url);
    if (url.pathname === "/relay/link") return handleLink(env, request);
    if (url.pathname.startsWith("/relay/call/")) return handleCall(env, request, url);
    if (url.pathname === "/relay/update") return handleUpdate(env, request);
    if (url.pathname === "/relay/released") return handleReleased(env, request);
    if (url.pathname === "/relay/admits") return handleAdmits(env, request);
    if (url.pathname === "/relay/subscriptions") return handleSubscriptions(env, request);
    if (url.pathname === "/relay/event") return handleEvent(env, request);
    if (url.pathname === "/relay/environment") return handleEnvironment(env, request);
    // The relay itself, and iroh's probe of how far away it is, are the network server's that runs it, at the relay's
    // tunnel (`core/runtime/src/serve/tunnel.rs`), or in the Cloudflare server's container where it runs it
    // (`origin.ts`'s `inside`): passed on as they are, a WebSocket's frames too, which the edge
    // doesn't touch.
    // `?relay=edge` is the edge's own relay (`forward.ts`), a Durable Object, which iroh's client reaches as it keeps the
    // query of the relay URL it's given.
    if (url.searchParams.get("relay") === "edge") {
      if (url.pathname === "/ping") return new Response(null, { headers: { "access-control-allow-origin": "*" } });
      if (url.pathname === "/relay") return durable(env.RELAY, "network", (relay) => relay.fetch(request), { repeat: false });
    }
    if (url.pathname === "/relay" || url.pathname === "/ping") {
      // Who's asking, so a client that connects again and again names itself: all the edge knows of one before iroh's own handshake.
      const attributes = Object.fromEntries(Object.entries({ "user_agent.original": request.headers.get("user-agent")?.slice(0, 200), "client.address": request.headers.get("cf-connecting-ip") }).filter(([, value]) => value));
      console.log(JSON.stringify({ telemetry: { attributes } }));
      return reached(env, url.pathname === "/relay" ? "relay" : "ping", (await inside(env, request)) ?? (await fetch(new Request(`${env.RELAY_ORIGIN}${url.pathname}${url.search}`, request))));
    }
    return refuse(404, "The relay is at /relay");
  },
} satisfies ExportedHandler<Env>;


/**
 * A server or a device of the network's asks who's here, of the keys it names: `?keys=<key>,<key>`, and is told
 * `{"presence": {<key>: <Presence>}, "protocol": <the edge's>}` and the edge's build as `one-version`.
 *
 * A server opens a WebSocket here, signed as a GET is: it says what it is over it as that changes, is told where the
 * network's update is and who's on as each answer and whenever any of it changes, and is here while it's open
 * (`Presence.fetch`).
 */
async function handleSeen(env: Env, request: Request, url: URL) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  const { key } = admitted;
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    if (admitted.admitted.until !== undefined) return refuse(403, "Only a server says what it is");
    const passed = new Request(request);
    passed.headers.set("one-server", key);
    // A WebSocket is opened once, so it isn't asked again.
    return durable(env.PRESENCE, "network", (presence) => presence.fetch(passed), { repeat: false });
  }
  const keys = (url.searchParams.get("keys") ?? "").split(",").filter((key) => /^[0-9a-f]{64}$/.test(key));
  const [here, active] = await Promise.all([presence(env, keys.slice(0, 1000)), relay(env, (relay) => relay.current())]);
  return Response.json({ presence: here, protocol: SPEAKS, active }, { headers: { "one-version": env.VERSION } });
}

/**
 * A run of a device's client opens a WebSocket here, signed as a GET is and showing its token, held while it runs and
 * until its token ends: the device's link, down which a Worker calls a binding only the device has (`link.ts`).
 */
async function handleLink(env: Env, request: Request) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refuse(426, "A device's link is a WebSocket");
  if (admitted.admitted.until === undefined) return refuse(403, "Only a device's run of a client holds a link");
  const device = (request.headers.get("one-token") ?? "").split(".")[1] ?? admitted.key;
  const passed = new Request(request);
  passed.headers.set("one-device", device);
  passed.headers.set("one-until", String(admitted.admitted.until));
  // A WebSocket is opened once, so it isn't asked again.
  return durable(env.LINK, device, (link) => link.fetch(passed), { repeat: false });
}

/**
 * Whoever's signed in, or a device of the network's signing it as it signs what it asks (`ask.ts`), calls a binding on
 * one of their own devices, `POST /relay/call/<device>/<app>/<what>` (`what` as a binding names its call: `shell.run`).
 * The body is the call's arguments and how long its caller waits, as JSON on one line, `{"args": ..., "timeout": <ms>}`,
 * and then the bytes it takes: what a device signs, so none of it can be changed. It's answered with the bytes the
 * device answers as the body and the device's JSON-RPC response as `one-response`, URI-encoded; or 502 and why, as
 * where the device isn't connected.
 */
async function handleCall(env: Env, request: Request, url: URL) {
  if (request.method !== "POST") return refuse(405, "A call is made with a POST");
  if (!env.WHO) return refuse(401, "This network has no app that signs people in");
  // A device signs the bytes it sends, which it has to have whole to; a browser or an assistant's go on as they come.
  let body: ReadableStream<Uint8Array> | null = request.body;
  let who: string;
  if (request.headers.has("one-key")) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const key = await verifiedKey(request, bytes);
    if (!key) return unsigned(request);
    const caller = await env.WHO.device(url.origin, key);
    if (!caller) return refuse(403, "Only a device of someone's calls another of theirs");
    who = caller.who;
    body = new Blob([bytes]).stream();
  } else {
    const signedIn = await env.WHO.who(new Request(request.url, { method: request.method, headers: request.headers }));
    if ("refused" in signedIn) return signedIn.refused;
    who = signedIn.who;
  }
  const [, , , device, app, ...what] = url.pathname.split("/");
  if (!isKey(device) || !app || !what.length) return refuse(400, "A call is POSTed to /relay/call/<device>/<app>/<what>");
  const { head, rest } = await split(body ?? new Blob([]).stream());
  let said: { args?: unknown; timeout?: unknown };
  try {
    said = JSON.parse(head || "{}");
  } catch {
    return refuse(400, 'The body begins with {"args": ..., "timeout": ...} on one line');
  }
  try {
    const answered = await callDevice(env, who, url.origin, device, { app, what: what.join("/"), args: said.args, timeout: typeof said.timeout === "number" ? said.timeout : undefined }, rest, request.signal);
    return new Response(answered.bytes ?? null, { headers: { "one-response": encodeURIComponent(JSON.stringify(answered.response)) } });
  } catch (error) {
    return refuse(502, error instanceof Error ? error.message : String(error));
  }
}

/** A stream's first line, up to its first newline, and the rest of it, which is `undefined` if it's empty. */
async function split(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let head = "";
  let left: Uint8Array | undefined;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const at = value.indexOf(10);
    if (at < 0) {
      head += decoder.decode(value, { stream: true });
      continue;
    }
    head += decoder.decode(value.subarray(0, at));
    left = value.subarray(at + 1);
    break;
  }
  const rest = left
    ? new ReadableStream<Uint8Array>({
    start: (controller) => {
      if (left.length) controller.enqueue(left);
    },
    pull: async (controller) => {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (why) => reader.cancel(why),
  })
    : undefined;
  return { head, rest };
}

/**
 * The network server running the relay asks whether an endpoint is one of the network's own, `{"key": <its key>,
 * "token": <the token it showed>}`, as it connects, and is told the device it runs
 * for, `{"device": <its key>}`, which is itself for a server, or `{"device": null}` for one the network doesn't know.
 */
async function handleAdmits(env: Env, request: Request) {
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  if (!(await servers(env)).includes(admitted.key)) return refuse(403, "Only the network's own servers run its relay");
  const { key, token } = admitted.said as { key?: unknown; token?: unknown };
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return refuse(400, `It asks of a key, {"key": <it>, "token": <the token it showed>}`);
  const shown = typeof token === "string" ? token : null;
  const its = await admits(env, key, shown);
  // A run of a client is on for the device it runs for, which its token names (`admits` checked it), and a server
  // for itself.
  const device = !its ? null : its.until === undefined ? key : (shown!.split(".")[1] ?? key);
  return Response.json({ device });
}

/**
 * A server says who's subscribed to the network's alerts, `{"subscriptions": [{id, url, secret, name, arguments,
 * expires}], "network": <its address>}`, with a POST, as one subscribes or stops and each minute (`GreptimeDB.Rules`):
 * the edge sends them its own alerts, which a server's list has to hold at the time, as it's the edge alone while no
 * server is there (`presence.ts`). A webhook is https, or http at this machine while a network is being built.
 */
async function handleSubscriptions(env: Env, request: Request) {
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  if (request.method !== "POST" || admitted.admitted.until !== undefined) return refuse(403, "Only a server says who's subscribed");
  const { subscriptions, network } = admitted.said as { subscriptions?: unknown; network?: unknown };
  const webhook = (url: unknown) => typeof url === "string" && URL.canParse(url) && (new URL(url).protocol === "https:" || ["localhost", "127.0.0.1"].includes(new URL(url).hostname));
  const valid = Array.isArray(subscriptions) && subscriptions.every((one) => typeof one?.id === "string" && webhook(one?.url) && typeof one?.secret === "string" && one.secret.startsWith("whsec_") && (one.name === undefined || typeof one.name === "string") && (one.expires == null || typeof one.expires === "number"));
  if (!valid || typeof network !== "string") return refuse(400, "A server says {subscriptions: [{id, url, secret, name, arguments, expires}], network}: each a webhook and its whsec_ secret");
  await relay(env, (presence) => presence.subscribed(subscriptions as Subscription[], network));
  return new Response(null, { status: 204 });
}

/**
 * A server says the values of its environment that the network's apps read, `{"environment": {<NAME>: <value>}}`, with a
 * POST, as it starts: the network's Cloudflare server is given them as its own
 * (`presence.ts`). Only a server on the network's list says them, and a name that isn't one an app reads (an
 * upper-case word) is refused, as is one the Cloudflare server is given its own value of.
 */
async function handleEnvironment(env: Env, request: Request) {
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  if (request.method !== "POST" || admitted.admitted.until !== undefined) return refuse(403, "Only a server says its environment");
  const { environment } = admitted.said as { environment?: unknown };
  const given = environment && typeof environment === "object" && !Array.isArray(environment) ? Object.entries(environment) : null;
  const valid = given !== null && given.length <= 200 && given.every(([name, value]) => /^[A-Z][A-Z0-9_]{0,99}$/.test(name) && !OWN.test(name) && typeof value === "string" && value.length <= 8192);
  if (!valid) return refuse(400, `A server says {"environment": {<NAME>: <value>}}: each name upper case and not one the Cloudflare server sets itself`);
  await relay(env, (presence) => presence.hold(Object.fromEntries(given)));
  return new Response(null, { status: 204 });
}

/** What the Cloudflare server's container is given by its Worker, which no server's environment changes (`server/worker.ts`). */
const OWN = /^(ONE_|TUNNEL_TOKEN$|RELAY_TOKEN$|PORT$)/;

/**
 * A server asks for Update Now, `{"now": true}`, or says it kept an app's container image in the bucket, `{"images": true}`, with a POST, and the network's updater's status is given; a GET,
 * from any of the network's own, gives it. What the core released the edge tells the updater itself
 * (`../updater/core.ts`).
 */
async function handleUpdate(env: Env, request: Request) {
  const admitted = await admit(env, request, request.method === "POST" ? await request.text() : "");
  if (admitted instanceof Response) return admitted;
  let input: Input = { status: true };
  if (request.method === "POST") {
    if (admitted.admitted.until !== undefined) return refuse(403, "Only a server asks for Update Now");
    if (admitted.said.now !== true && admitted.said.images !== true) return refuse(400, 'A server asks {"now": true}, or says {"images": true}');
    input = admitted.said.now === true ? { now: true } : { images: true };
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

/** Looks up an edge-raised alert event by id, for `events_read` on the server. */
async function handleEvent(env: Env, request: Request) {
  if (request.method !== "POST") return refuse(405, "An event is read with a POST");
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  if (admitted.admitted.until !== undefined) return refuse(403, "Only a server reads edge events here");
  const id = typeof admitted.said.id === "string" ? admitted.said.id : "";
  if (!id) return refuse(400, 'A server asks {"id": "..."}');
  const found = await relay(env, (presence) => presence.read(id));
  if (!found) return refuse(404, "No such edge event");
  return Response.json(found);
}

/** Gives what `call` gives of the network's one `Presence` (`presence.ts`). */
const relay = <T,>(env: Env, call: (presence: DurableObjectStub<import("./presence.ts").Presence>) => Promise<T>) => durable(env.PRESENCE, "network", call);
