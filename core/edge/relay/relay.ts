// Edge relay, device links (`/relay/link`, `/relay/call/*`), presence query (`/presence`),
// update status (`/relay/update`), and release hook (`/relay/released`).
import { syncAccessStamp } from "../access.ts";
import { isKey, unsigned, verifiedKey } from "../ask.ts";
import { admits, cachedDevice, signedMembers } from "../network.ts";
import { followCore } from "../updater/core.ts";
import { durable } from "../durable.ts";
import { presence, SPEAKS } from "./common.ts";
import { callDevice } from "./link.ts";

const refuse = (status: number, why: string) => new Response(why, { status });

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
    if (url.pathname === "/presence" || url.pathname === "/relay/seen") return handleSeen(env, request, url);
    if (url.pathname === "/relay/link") return handleLink(env, request);
    if (url.pathname === "/relay/members") return handleMembers(env, request);
    if (url.pathname === "/relay/stamp") return handleStamp(env, request);
    if (url.pathname.startsWith("/relay/call/")) return handleCall(env, request, url);
    if (url.pathname === "/relay/update") return handleUpdate(env, request);
    if (url.pathname === "/relay/released") return handleReleased(env, request);
    if (url.pathname === "/ping") return new Response(null, { headers: { "access-control-allow-origin": "*" } });
    if (url.pathname === "/relay") return durable(env.RELAY, "network", (relay) => relay.fetch(request), { repeat: false });
    return refuse(404, "The relay is at /relay");
  },
} satisfies ExportedHandler<Env>;

async function handleSeen(env: Env, request: Request, url: URL) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  const keys = (url.searchParams.get("keys") ?? "").split(",").filter((key) => /^[0-9a-f]{64}$/.test(key));
  const here = await presence(env, keys.slice(0, 1000));
  return Response.json({ presence: here, protocol: SPEAKS }, { headers: { "one-version": env.VERSION } });
}

async function handleLink(env: Env, request: Request) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return refuse(426, "A device's link is a WebSocket");
  const device = (request.headers.get("one-token") ?? "").split(".")[1] ?? admitted.key;
  const passed = new Request(request);
  passed.headers.set("one-device", device);
  passed.headers.set("one-until", String(admitted.admitted.until));
  const stamp = await syncAccessStamp(env);
  if (stamp !== null) passed.headers.set("one-stamp", stamp);
  return durable(env.LINK, device, (link) => link.fetch(passed), { repeat: false });
}

async function handleMembers(env: Env, request: Request) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  const device = (request.headers.get("one-token") ?? "").split(".")[1] ?? admitted.key;
  const members = await signedMembers(env, device);
  if (!members) return refuse(403, "This device isn't authorized on this network");
  return Response.json({ members }, { headers: { "cache-control": "no-store" } });
}

async function handleStamp(env: Env, request: Request) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  const stamp = await syncAccessStamp(env);
  return Response.json({ stamp }, { headers: { "cache-control": "no-store" } });
}

async function handleCall(env: Env, request: Request, url: URL) {
  if (request.method !== "POST") return refuse(405, "A call is made with a POST");
  if (!env.WHO) return refuse(401, "This network has no app that signs people in");
  let body: ReadableStream<Uint8Array> | null = request.body;
  let who: string;
  if (request.headers.has("one-key")) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    const key = await verifiedKey(request, bytes);
    if (!key) return unsigned(request);
    const caller = await cachedDevice(env, url.origin, key);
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

async function handleUpdate(env: Env, request: Request) {
  const admitted = await admit(env, request, "");
  if (admitted instanceof Response) return admitted;
  return Response.json(await durable(env.PRESENCE, "network", (p) => p.updated({ status: true })), { headers: { "one-version": env.VERSION } });
}

async function handleReleased(env: Env, request: Request) {
  if (request.method !== "POST") return refuse(405, "A release says it has published with a POST");
  return Response.json({ published: (await followCore(env)) ?? null }, { headers: { "one-version": env.VERSION } });
}
