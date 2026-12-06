// The edge's side of the network's relay, which one of the network's servers runs
// (`core/runtime/src/serve/tunnel.rs`): it says who's
// here (`Presence`), whom the relay admits (`/relay/admits`), and passes the relay's own paths on to its tunnel.
//
// A server says what it is here every 15 s and as that changes (`/presence`), and Update Now (`/relay/update`) and a
// build published (`/relay/released`) are told to the network's updater (`updater/updater.ts`).
//
// Parts of the platform talk where the protocols they speak overlap (`core/protocol.json`): a server says the range it
// speaks, and its build, as it says what it is, and a call from outside says the edge's (`origin.ts`).
import { verifiedKey } from "../ask.ts";
import type { Subscription } from "./presence.ts";
import { reached } from "../origin.ts";
import { admits, reader, servers } from "../presigner/presigner.ts";
import { followCore } from "../updater/core.ts";
import type { Input, Reported } from "../updater/rules.ts";
import { durable } from "../durable.ts";
import { presence, spoken, talk, SPEAKS, type Presence, type Protocol, type ServerDaemonStatus, type ServerMembership } from "./common.ts";

/** What a range is, said: `1`, `1 to 2`, or `none`. */
const named = (protocol: Protocol | undefined) => (!protocol ? "none" : protocol.oldest === protocol.newest ? `${protocol.oldest}` : `${protocol.oldest} to ${protocol.newest}`);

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
    // `/relay/seen` is what clients and servers from before 2 Dec ask it as.
    if (url.pathname === "/presence" || url.pathname === "/relay/seen") return handleSeen(env, request, url);
    if (url.pathname === "/relay/update") return handleUpdate(env, request);
    if (url.pathname === "/relay/writes") return handleWrites(env, request);
    if (url.pathname === "/relay/released") return handleReleased(env, request);
    if (url.pathname === "/relay/admits") return handleAdmits(env, request);
    if (url.pathname === "/relay/subscriptions") return handleSubscriptions(env, request);
    if (url.pathname === "/relay/environment") return handleEnvironment(env, request);
    // The relay itself, and iroh's probe of how far away it is, are the network server's that runs it, at the relay's
    // tunnel (`core/runtime/src/serve/tunnel.rs`): passed on as they are, a WebSocket's frames too, which the edge
    // doesn't touch.
    if (url.pathname === "/relay" || url.pathname === "/ping") return reached(env, url.pathname === "/relay" ? "relay" : "ping", await fetch(new Request(`${env.RELAY_ORIGIN}${url.pathname}${url.search}`, request)));
    return refuse(404, "The relay is at /relay");
  },
} satisfies ExportedHandler<Env>;


/**
 * A server claims a write's idempotency key just before it runs it (`core/runtime/src/serve/writes.rs`): a POST of
 * `{"subject": <whose>, "key": <it>, "actor": <who asks>, "asked": <what, hashed>}`, told `{"claimed": null}` where
 * it's this call's, or `{"claimed": {actor, asked}}`, who claimed it first (`writes.ts`).
 */
async function handleWrites(env: Env, request: Request) {
  if (request.method !== "POST") return refuse(405, "A server claims a write's key with a POST");
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  if (admitted.admitted.until !== undefined) return refuse(403, "Only a server claims a write's key");
  const { subject, key, actor, asked } = admitted.said;
  const text = (value: unknown, most: number) => typeof value === "string" && value.length > 0 && value.length <= most;
  if (!text(subject, 200) || !text(key, 100) || !/^\d{13}-[A-Za-z0-9_-]{16,64}$/.test(key as string) || typeof actor !== "string" || actor.length > 200 || !text(asked, 100))
    return refuse(400, `A server claims a key with {"subject", "key": <13 digits>-<16 to 64 of base64url>, "actor", "asked"}`);
  const claimed = await durable(env.WRITES, subject as string, (writes) => writes.claim(key as string, actor, asked as string));
  return Response.json({ claimed });
}

/**
 * A server or a device of the network's asks who's here, of the keys it names: `?keys=<key>,<key>`, and is told
 * `{"presence": {<key>: <Presence>}, "protocol": <the edge's>}` and the edge's build as `one-version`. A server says
 * what it is with a POST of `{"server_membership": <it>, "server_daemon_status": <it>, "version": <its build>,
 * "protocol": <its>}`, every 15 s while it does real work and as that changes, and is told where the network's update
 * is (`update`, a JSON-RPC notification, or `null`) and how many times a server has come or gone (`moved`).
 */
async function handleSeen(env: Env, request: Request, url: URL) {
  const admitted = await admit(env, request, request.method === "POST" ? await request.text() : "");
  if (admitted instanceof Response) return admitted;
  const { key } = admitted;
  if (request.method === "POST") {
    if (admitted.admitted.until !== undefined) return refuse(403, "Only a server says what it is");
    const said = admitted.said as { server_membership?: ServerMembership; server_daemon_status?: ServerDaemonStatus; version?: unknown; protocol?: unknown; devices?: unknown; last_call?: unknown; alarm?: unknown; aside?: unknown } & Reported;
    const version = typeof said.version === "string" ? said.version : undefined;
    const protocol = spoken(said.protocol);
    const status = MEMBERSHIPS.includes(said.server_membership!) && SAID.includes(said.server_daemon_status!)
      ? {
          server_membership: said.server_membership!,
          server_daemon_status: said.server_daemon_status!,
          ...(typeof said.server_update_status === "string" && { server_update_status: said.server_update_status }),
          ...(Number.isSafeInteger(said.last_call) && { last_call: said.last_call as number }),
          ...(Number.isSafeInteger(said.alarm) && { alarm: said.alarm as number }),
          ...(said.aside === true && { aside: true }),
          at: Date.now(),
        }
      : undefined;
    const update: Reported = {
      version,
      ...Object.fromEntries(Object.entries(said).filter(([name]) => UPDATE.includes(name as keyof Reported))),
    };
    const error = !talk(protocol) ? `${key.slice(0, 8)} speaks protocol ${named(protocol)} and the edge ${named(SPEAKS)}, so the edge sends it nothing until one is updated` : undefined;
    if (!version) return refuse(400, `A server says its build, {"version": <it>}`);
    // The runs of clients connected to the relay, by the device each is for, where it runs on this server.
    const key64 = (key: unknown): key is string => typeof key === "string" && /^[0-9a-f]{64}$/.test(key);
    const devices =
      said.devices && typeof said.devices === "object" && !Array.isArray(said.devices)
        ? Object.fromEntries(Object.entries(said.devices).filter(([device, runs]) => key64(device) && Array.isArray(runs) && runs.every(key64)) as [string, string[]][])
        : undefined;
    const now = await relay(env, (relay) => relay.report(key, version, protocol, status, update, devices));
    const attributes = Object.fromEntries(Object.entries({ server: key.slice(0, 8), ...now.presence }).map(([name, value]) => [`one.${name}`, value]));
    console.log(JSON.stringify({ telemetry: { start: Date.now(), end: Date.now(), attributes, error } }));
    if (!status) return refuse(400, `A server says what it is with {"server_membership": ${MEMBERSHIPS.join("|")}, "server_daemon_status": ${SAID.join("|")}}`);
    return Response.json({ update: now.update, moved: now.moved, relay: now.relay, active: now.active, devices: now.devices }, { headers: { "one-version": env.VERSION } });
  }
  const keys = (url.searchParams.get("keys") ?? "").split(",").filter((key) => /^[0-9a-f]{64}$/.test(key));
  const [here, active] = await Promise.all([presence(env, keys.slice(0, 1000)), relay(env, (relay) => relay.current())]);
  return Response.json({ presence: here, protocol: SPEAKS, active }, { headers: { "one-version": env.VERSION } });
}

/**
 * The network server running the relay asks whether an endpoint is one of the network's own, `{"key": <its key>,
 * "token": <the token it showed>}`, as it connects, and is told the device it runs
 * for, `{"device": <its key>}`, which is itself for a server, or `{"device": null}` for one the network doesn't know.
 */
async function handleAdmits(env: Env, request: Request) {
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  const lists = reader(env);
  if (!(await servers(lists)).includes(admitted.key)) return refuse(403, "Only the network's own servers run its relay");
  const { key, token } = admitted.said as { key?: unknown; token?: unknown };
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) return refuse(400, `It asks of a key, {"key": <it>, "token": <the token it showed>}`);
  const shown = typeof token === "string" ? token : null;
  const its = await admits(lists, key, shown);
  // A run of a client is on for the device it runs for, which its token names (the presigner checked it), and a server
  // for itself.
  const device = !its ? null : its.until === undefined ? key : (shown!.split(".")[1] ?? key);
  return Response.json({ device });
}

/**
 * A server says who's subscribed to the network's alerts, `{"subscriptions": [{id, url, secret}], "network": <its
 * address>}`, with a POST, each minute (`GreptimeDB.Rules`): the edge sends them its own, where there's no server
 * (`presence.ts`). A webhook is https, or http at this machine while a network is being built.
 */
async function handleSubscriptions(env: Env, request: Request) {
  const admitted = await admit(env, request, await request.text());
  if (admitted instanceof Response) return admitted;
  if (request.method !== "POST" || admitted.admitted.until !== undefined) return refuse(403, "Only a server says who's subscribed");
  const { subscriptions, network } = admitted.said as { subscriptions?: unknown; network?: unknown };
  const webhook = (url: unknown) => typeof url === "string" && URL.canParse(url) && (new URL(url).protocol === "https:" || ["localhost", "127.0.0.1"].includes(new URL(url).hostname));
  const valid = Array.isArray(subscriptions) && subscriptions.every((one) => typeof one?.id === "string" && webhook(one?.url) && typeof one?.secret === "string" && one.secret.startsWith("whsec_"));
  if (!valid || typeof network !== "string") return refuse(400, "A server says {subscriptions: [{id, url, secret}], network}: each a webhook and its whsec_ secret");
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

/** Gives what `call` gives of the network's one `Presence` (`presence.ts`). */
const relay = <T,>(env: Env, call: (presence: DurableObjectStub<import("./presence.ts").Presence>) => Promise<T>) => durable(env.PRESENCE, "network", call);
