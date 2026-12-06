// How the edge reaches its network's servers: through the network's Cloudflare Tunnel, of which every network server
// but the Cloudflare server runs a replica (`core/runtime/src/serve/tunnel.rs`), at the tunnel's own hostname (`ORIGIN`, which
// `deployer/deploy.ts` names). Cloudflare sends
// each request to the closest replica that's connected, and to another at once where one goes (its "Deploy replicas"),
// which is how a call reaches a server that's on: the edge picks none. A server answers only what carries the
// network's origin secret (`secret`), which only the edge and the network's servers know (from the tunnel's token), as
// the tunnel's hostname is on the internet like any other.
//
// Where no replica is connected, Cloudflare answers 530 (its error 1033): the network's Cloudflare server is starting,
// or none is on, and a call is held for one, tried again every `AGAIN`, for as long as whoever asked waits for it. Each time any request
// finds none (530, 502, 503 or 504, `reached`), `Presence` is told (`unserved`), which is what wakes the Cloudflare server (`server/decide.ts`), and how
// long held calls have found none is how a server that went without a word is taken as gone.
import { hex } from "./ask.ts";
import type { Request } from "./server/decide.ts";
import { durable } from "./durable.ts";
import { SPEAKS } from "./relay/common.ts";

/** A W3C `traceparent`: its trace and span. */
const TRACE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

/**
 * How long a call is held for a server to take it, in milliseconds, where none is connected and nothing says when its
 * caller goes: an app's edge function asks over a Service binding (`env.NETWORK.forward`), whose RPC carries no
 * `AbortSignal` (https://developers.cloudflare.com/workers/runtime-apis/rpc/#supported-types), so it isn't held past
 * what a browser waits for a page before most people give up. A call that says when its caller goes is held till then.
 */
const HOLD = 28_000;
/**
 * How often a held call is tried again, in milliseconds: a server taking over from the build before it joins the
 * tunnel within a second of the last one leaving it (2 Dec), and a call tried a second apart waited up to a second more.
 */
const AGAIN = 250;
/** What a caller is told where no server took a call. */
const STARTING = "This network's servers are starting, or none is on. Try again in a minute.";

/** What came of a call passed to a server: its `answer`, empty for a notification, or `why` none was given. */
export type Forwarded = { answer: string } | { why: string };

/**
 * Says a span of what the edge did for the call whose span is `parent`, a `traceparent`, called `name`, from `start`
 * to now, which GreptimeDB's edge function keeps under it (`apps/greptimedb/edge/worker.ts`). With no parent, nothing.
 */
export function step(parent: string | undefined, name: string, start: number, attributes: Record<string, string | number | boolean> = {}, error?: string) {
  const trace = TRACE.exec(parent ?? "")?.[1];
  if (!trace) return;
  const traceparent = `00-${trace}-${hex.encode(crypto.getRandomValues(new Uint8Array(8)))}-01`;
  console.log(JSON.stringify({ telemetry: { name, traceparent, parent, start, end: Date.now(), attributes, ...(error && { error }) } }));
}

/**
 * `answer` from one of the network's tunnels to `request`, having told `Presence` where it found no server to take it,
 * which wakes the network's Cloudflare server for whatever a client asked (`server/decide.ts`): none connected (530),
 * the replica reached couldn't reach its server (502), as Cloudflare's is for a minute after a server went
 * (`tunnel-silent`), or the server reached is stopping or stepped aside (503). On 530 alone, calls the Cloudflare server's own
 * stop left with a replica were held and failed for a minute before one woke it (PTC, 4 Dec).
 */
export async function reached(env: Env, request: Request, answer: Response): Promise<Response> {
  if (answer.status === 530 || answer.status === 502 || answer.status === 503 || answer.status === 504) await durable(env.PRESENCE, "network", (presence) => presence.unserved(request)).catch(() => {});
  return answer;
}

/** The header the origin secret is shown in. */
const SECRET = "one-origin";

/**
 * The network's origin secret, which a server checks each request from the edge for: from the tunnel's token, which
 * only the edge and the network's servers have, so nothing more is kept for it.
 */
export async function secret(env: Env): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`one-origin\n${env.TUNNEL_TOKEN}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * What the network's Cloudflare server answers `request` while it takes calls, from its container (`Server.fetch`), or
 * `null` where it doesn't: then the network's tunnel is where a server is, if any. A network with no Containers has none.
 */
export async function inside(env: Env, request: globalThis.Request): Promise<Response | null> {
  if (!env.SERVER) return null;
  // The Cloudflare server's Worker is deployed apart from the edge, once its release's image is there (`deployer/deploy.ts`),
  // so the edge may run before it has `fetch` ("Handler does not export a fetch() function", personal, 7 Dec: 6 minutes of
  // every call failing): its failure is no answer, and the network's tunnel is tried.
  const answer = await durable(env.SERVER, "server", (server) => server.fetch(request), { repeat: false }).catch((error) => {
    console.log(JSON.stringify({ origin: "the Cloudflare server's container wasn't reached", error: String(error) }));
    return null;
  });
  if (!answer) return null;
  if (answer.status !== 530) return answer;
  await answer.body?.cancel();
  return null;
}

/** Asks the network's servers `request` at `path`, as `init` says, with the origin secret. */
async function origin(env: Env, request: Request, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set(SECRET, await secret(env));
  const answer = await inside(env, new globalThis.Request(`https://container${path}`, { ...init, headers }));
  return reached(env, request, answer ?? (await fetch(`${env.ORIGIN}${path}`, { ...init, headers })));
}

/** `message` as the edge passes it to a server: saying the edge's protocol and build. */
function stamped(env: Env, message: string) {
  const call = JSON.parse(message);
  return JSON.stringify({ ...call, params: { ...call.params, _meta: { ...call.params?._meta, protocol: SPEAKS, version: env.VERSION } } });
}

/**
 * Passes an outsider's `message` to one of the network's servers and gives its answer, holding it where none is
 * connected, or the one it reached was stopping or gone: for `hold` milliseconds where it's given, or else until
 * `signal`, its caller's, says they went, as an MCP client's own timeout or a person closing the page does, and the edge
 * tells them it's still at it meanwhile (`mcp/mcp.ts`'s `streamed`). Where neither is given, for `HOLD`. The server
 * hears the caller's going as the request's (`origin.rs`). `by` is who it's from, which its span says. `waiting` is
 * called once, as no server takes the call at first and it's held for one.
 */
export async function forward(env: Env, message: string, hold?: number, signal?: AbortSignal, request: Request = "call", by: Record<string, string> = {}, waiting?: () => void): Promise<Forwarded> {
  const start = Date.now();
  const until = start + (hold ?? (signal ? Infinity : HOLD));
  const body = stamped(env, message);
  const parent: string | undefined = JSON.parse(body).params?._meta?.traceparent;
  for (let tries = 1; ; tries++) {
    let why: string;
    try {
      const answer = await origin(env, request, "/server/call", { method: "POST", body, signal });
      if (answer.ok) {
        const answered = answer.status === 202 ? "" : await answer.text();
        step(parent, "origin call", start, { ...by, "one.tries": tries, "one.bytes": answered.length });
        return { answer: answered };
      }
      // 530: no server is connected. 503: the one reached is stopping, stepped aside, or isn't the network's active server (`Server::refuses`). 502: the replica reached
      // couldn't reach its server, as a stopping server's cloudflared is still sent requests in its grace period after
      // its origin closed (`tunnel-502`); a server's origin never answers 502 itself (`origin.rs`).
      if (answer.status !== 530 && answer.status !== 503 && answer.status !== 502) return gaveUp(env, request, `The network's servers answered ${answer.status}: ${(await answer.text()).slice(0, 200)}`, answer.status === 504);
      why = STARTING;
    } catch (error) {
      if (signal?.aborted) return { why: "Whoever asked went away" };
      why = `The network's servers couldn't be reached: ${error}`;
    }
    if (Date.now() + AGAIN > until) {
      step(parent, "origin call", start, { ...by, "one.tries": tries }, why);
      return gaveUp(env, request, why, true);
    }
    if (tries === 1) waiting?.();
    await scheduler.wait(AGAIN);
  }
}

/** `why` no server took a call, which `Presence` is told where it's no server's answer (`unserved`): a call the edge gave up on counts, as one that found none (`reached`) does. */
async function gaveUp(env: Env, request: Request, why: string, unanswered: boolean): Promise<Forwarded> {
  if (unanswered) await durable(env.PRESENCE, "network", (presence) => presence.unserved(request)).catch(() => {});
  return { why };
}


/** Tells the network's servers `message`, a JSON-RPC notification: the one it reaches tells the others
 * (`core/runtime/src/mcp/mod.rs`). */
export async function notify(env: Env, message: string): Promise<void> {
  await forward(env, message, 0, undefined, "notification").catch(() => {});
}

/** The stream of what the server it reaches tells the clients watching it (`notifications/one/changed`), as server-sent events. */
export async function listen(env: Env, signal: AbortSignal): Promise<Response> {
  return origin(env, "listen", "/server/listen", { signal, headers: { accept: "text/event-stream" } });
}
