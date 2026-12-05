// WebRTC: what an app needs to stream something to a person's app as live video, a screen most of all. It hands out
// ICE servers for one stream, TURN credentials of Cloudflare Realtime's made with the network's TURN key, and drives
// Cloudflare Realtime's SFU for a stream it carries. A stream's two ends reach each other only through TURN
// (`iceTransportPolicy: "relay"`), so neither learns the other's addresses. Signalling is the streaming app's own.
//
// The keys are Vault items, `cloudflare-turn` (`key_id`, `api_token`) and `cloudflare-sfu` (`app_id`, `app_token`),
// which the edge fills into `{{field}}`s of a request, so this code never sees them.
import { defineApp, query, mutation, RefusedError, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "webrtc",
  title: "WebRTC",
  subtitle: "Live video of your screens",
  about:
    "Shows the screens your apps open, like a browser you sign in on or your AI's desktop, as smooth live video you can click and type on, through Cloudflare's relays.",
  category: "Admin",
  icon: "icon.svg",
  // It keeps nothing of anyone's and uses the network's keys: it runs for the network, whoever asks.
  own: "network",
});

// How long a stream's credentials last. A stream that outlives them loses its relay, and its app connects again.
const TTL = 4 * 3600;
const REALTIME = "https://rtc.live.cloudflare.com/v1/";

// Only an app calls these (`internal`): it's the app that knows who may see what it streams.
const forApps = "Not for a person or an agent.";

interface TurnServer {
  readonly urls: string | readonly string[];
  readonly [key: string]: unknown;
}

// TURN over UDP, over TCP, and over TLS on 443 where only that gets out: each a way to the same relay, which an end
// gathers through before it answers. The others' ports, and STUN, which is no use to a relay, are left out.
const RELAY = /^turn:.*:3478\?transport=(udp|tcp)$|^turns:.*:443\?transport=tcp$/;

export const ice_servers = query({
  internal: true,
  description: `For an app's code that streams to a person's app over WebRTC: ICE servers for one stream, TURN only, as RTCPeerConnection takes them (\`iceServers\`), good for ${TTL / 3600} hours. Both ends take them, with iceTransportPolicy relay. ${forApps}`,
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      iceServers: {
        type: "array",
        description: "As RTCPeerConnection takes them",
        items: {
          type: "object",
          properties: {
            urls: { type: "array", items: { type: "string" } },
            username: { type: "string" },
            credential: { type: "string" },
          },
          required: ["urls"],
        },
      },
    },
    required: ["iceServers"],
  },
  handler: async (_args, env: Env<"FETCH">) => {
    const response = await env.FETCH(`${REALTIME}turn/keys/{{key_id}}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { authorization: "Bearer {{api_token}}", "content-type": "application/json" },
      body: JSON.stringify({ ttl: TTL }),
      vault: "cloudflare-turn",
    });
    if (response.status !== 201)
      throw new Error(`Cloudflare refused the network's TURN key (${response.status}), so live video can't connect.\n\n${await response.text()}`);
    const { iceServers } = (await response.json()) as { iceServers: TurnServer[] };
    return {
      iceServers: iceServers.flatMap((server) => {
        const urls = [server.urls].flat().filter((url) => RELAY.test(url));
        return urls.length > 0 ? [{ ...server, urls }] : [];
      }),
    };
  },
});

// As published (`server/checksums.json`, which the NIF publisher writes), each build named by its path.
export const sender = query({
  internal: true,
  description: `For an app's code that streams to a person's app over WebRTC: the program that sends a screen, \`stream <file>\`, built for each kind of machine (linux-x86_64, linux-aarch64, macos-aarch64, windows-x86_64), as its \`url\` and \`sha256\`. The app's code on that machine downloads it once, checks it, and runs it with the viewer's offer, the ICE servers and its screen's source. ${forApps}`,
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    description: "By kind of machine",
    additionalProperties: {
      type: "object",
      properties: { url: { type: "string" }, sha256: { type: "string" } },
      required: ["url", "sha256"],
    },
  },
  handler: async (_args, env: Env<"ASSETS">) => {
    const builds = (await (await env.ASSETS.fetch("server/checksums.json")).json()) as Record<string, { url: string; sha256: string }>;
    return Object.fromEntries(
      Object.entries(builds)
        .filter(([path]) => path.startsWith("server/bin/stream/"))
        .map(([path, { url, sha256 }]) => [path.slice("server/bin/stream/".length), { url, sha256 }]),
    );
  },
});

const session = { type: "string", description: "The session's id, as `sfu_session` answered" } as const;
const offer = {
  type: "object",
  description: "The SDP offer the app's end makes",
  properties: { type: { type: "string", enum: ["offer"] }, sdp: { type: "string" } },
  required: ["type", "sdp"],
} as const;
const reply = {
  type: ["object", "null"],
  description: "Cloudflare's SDP, where it sent one: an answer to apply, or an offer to answer",
  properties: { type: { type: "string", enum: ["answer", "offer"] }, sdp: { type: "string" } },
} as const;

// A session's id goes in a URL, so only what an id is.
function sessionId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id))
    throw new RefusedError("An SFU session's id is letters, digits, dashes and underscores, as `sfu_session` answered.");
  return id;
}

// Cloudflare Realtime's SFU, which a stream's app drives session by session, with its own key. What a tool sends is
// the fields it was given: the ones left out are left out. Cloudflare's `sessions/new` takes no body, and refuses
// `{}` ("Body JSON validation error: sessionDescription", 400): a session is made first, and its tracks' offer goes
// with `tracks/new`.
async function sfu(env: Env<"FETCH">, method: string, path: string, body: JsonObject, what: string): Promise<JsonObject> {
  const response = await env.FETCH(`${REALTIME}apps/{{app_id}}${path}`, {
    method,
    headers: { authorization: "Bearer {{app_token}}", "content-type": "application/json" },
    ...(Object.keys(body).length > 0 ? { body: JSON.stringify(body) } : {}),
    vault: "cloudflare-sfu",
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`Cloudflare refused the SFU's ${what} (${response.status}), so live voice can't connect.\n\n${text}`);
  return text === "" ? {} : (JSON.parse(text) as JsonObject);
}

const sent = (args: JsonObject, fields: readonly string[]): JsonObject =>
  Object.fromEntries(fields.flatMap((field) => (args[field] == null ? [] : [[field, args[field]]])));

export const sfu_session = mutation({
  internal: true,
  description: `For an app's code that streams over WebRTC through Cloudflare Realtime's SFU: a new session, as \`sessionId\`. The page's SDP offer goes with the tracks, \`sfu_tracks\`. The app's code drives the session with the other SFU tools. ${forApps}`,
  args: { type: "object" },
  returns: {
    type: "object",
    properties: { sessionId: { type: "string", description: "The session's id" }, sessionDescription: reply },
    required: ["sessionId"],
  },
  handler: (_args, env: Env<"FETCH">) => sfu(env, "POST", "/sessions/new", {}, "new session"),
});

export const sfu_tracks = mutation({
  internal: true,
  description: `For an app's code using a Cloudflare Realtime SFU session: tracks added to it, each this end's (\`location: local\`) or another session's (\`location: remote\`), with the SDP offer its end makes where it has one. As Cloudflare answers: whether the app must renegotiate now, Cloudflare's SDP (an offer to answer with \`sfu_renegotiate\` when it must), and the tracks. ${forApps}`,
  args: {
    type: "object",
    properties: {
      sessionId: session,
      tracks: {
        type: "array",
        description: "The tracks to add",
        items: {
          type: "object",
          description:
            "A track to add: this end's (`location: local`, by `mid`) or another session's (`location: remote`, by `sessionId` and `trackName`)",
          properties: {
            location: { type: "string", enum: ["local", "remote"] },
            mid: { type: "string", description: "Its transceiver's mid, or #<trackName> for an existing one" },
            trackName: { type: "string" },
            sessionId: { type: "string", description: "The session that publishes it, for a remote track" },
          },
        },
      },
      sessionDescription: offer,
    },
    required: ["sessionId", "tracks"],
  },
  returns: {
    type: "object",
    properties: {
      requiresImmediateRenegotiation: { type: "boolean", description: "Whether the app renegotiates now, with `sfu_renegotiate`" },
      sessionDescription: reply,
      tracks: { type: "array", items: { type: "object" }, description: "As Cloudflare answered, with an `errorCode` on any it couldn't add" },
    },
  },
  handler: (args, env: Env<"FETCH">) =>
    sfu(env, "POST", `/sessions/${sessionId(args.sessionId)}/tracks/new`, sent(args as JsonObject, ["tracks", "sessionDescription"]), "new tracks"),
});

export const sfu_renegotiate = mutation({
  internal: true,
  description: `For an app's code using a Cloudflare Realtime SFU session: the answer its end makes to the SFU's offer, when \`sfu_tracks\` says it must renegotiate now, as Cloudflare answers. ${forApps}`,
  args: {
    type: "object",
    properties: {
      sessionId: session,
      sessionDescription: {
        type: "object",
        description: "The SDP answer the app's end makes to the SFU's offer",
        properties: { type: { type: "string", enum: ["answer"] }, sdp: { type: "string" } },
        required: ["type", "sdp"],
      },
    },
    required: ["sessionId", "sessionDescription"],
  },
  returns: { type: "object", description: "As Cloudflare answered" },
  handler: (args, env: Env<"FETCH">) =>
    sfu(env, "PUT", `/sessions/${sessionId(args.sessionId)}/renegotiate`, sent(args as JsonObject, ["sessionDescription"]), "renegotiation"),
});

export const sfu_close = mutation({
  internal: true,
  description: `For an app's code using a Cloudflare Realtime SFU session: tracks closed, each by its \`mid\`, with the SDP offer its end makes where it has one, and \`force\` to close them without an SDP exchange. As Cloudflare answers. ${forApps}`,
  args: {
    type: "object",
    properties: {
      sessionId: session,
      tracks: {
        type: "array",
        description: "The tracks to close",
        items: {
          type: "object",
          description: "A track to close, by the mid of its transceiver on this session",
          properties: { mid: { type: "string" } },
          required: ["mid"],
        },
      },
      sessionDescription: offer,
      force: { type: "boolean", description: "Close without an SDP exchange" },
    },
    required: ["sessionId", "tracks"],
  },
  returns: { type: "object", description: "As Cloudflare answered" },
  handler: (args, env: Env<"FETCH">) =>
    sfu(env, "PUT", `/sessions/${sessionId(args.sessionId)}/tracks/close`, sent(args as JsonObject, ["tracks", "sessionDescription", "force"]), "closing tracks"),
});
