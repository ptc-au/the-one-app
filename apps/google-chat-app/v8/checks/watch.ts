// Watching a space as Google Chat App, in every interleaving: `bun tooling/explore/explore.ts apps/google-chat-app/v8/checks/watch.ts`.
//
// Port of `apps/google-chat-app/server/checks/watch.exs`, running Google Chat App on the runtime, its Actor real, with
// Google Workspace Events, Google Chat and Pub/Sub as the scenario answers its requests.
import { ask, clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { runtime, type Asker } from "../../../../tooling/explore/runtime.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);

// A real RS256 PKCS#8 service-account key, made once, so the app signs its token request as it does.
const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
let bin = "";
for (let i = 0; i < pkcs8.length; i++) bin += String.fromCharCode(pkcs8[i]);
const PEM = `-----BEGIN PRIVATE KEY-----\n${btoa(bin)}\n-----END PRIVATE KEY-----`;
const CREDENTIALS = JSON.stringify({ client_email: "chat@example.iam.gserviceaccount.com", private_key: PEM });

const TOPIC = "projects/p/topics/t";
const SPACE = "spaces/S";
const HOUR = 3600 * 1000;

interface Sub {
  name: string;
  space: string;
  topic: string;
  expire: number;
}
interface Msg {
  name: string;
  space: string;
  text: string;
  at: number;
}
interface Push {
  id: string;
  body: string;
  acked: boolean;
}
interface KeptEvent {
  subject: string;
  event: string;
  payload: any;
  idempotencyKey?: string;
}

interface World {
  subs: Map<string, Sub>;
  msgs: Map<string, Msg>;
  pushes: Push[];
  events: KeptEvent[];
  seenEventKeys: Set<string>;
  seq: { made: number; posted: number; published: number };
  wrong?: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const liveSubs = (w: World) => [...w.subs.values()].filter((s) => s.expire > Date.now());
const liveSpaceSubs = (w: World, space: string) => liveSubs(w).filter((s) => s.space === space);

function subJson(s: Sub) {
  return {
    name: s.name,
    targetResource: `//chat.googleapis.com/${s.space}`,
    expireTime: iso(s.expire),
    state: "ACTIVE",
    notificationEndpoint: { pubsubTopic: s.topic },
  };
}

function msgJson(m: Msg) {
  return {
    name: m.name,
    text: m.text,
    createTime: iso(m.at),
    sender: { name: "users/1", type: "HUMAN" },
    space: { name: m.space },
    thread: { name: `${m.space}/threads/${m.name}` },
  };
}

function googleDone(w: World, method: string, url: URL, bodyText?: string): { status: number; body: any } {
  const path = url.pathname;
  const body = bodyText ? JSON.parse(bodyText) : undefined;

  if (method === "POST" && path === "/v1/subscriptions") {
    const n = ++w.seq.made;
    const name = `subscriptions/s${n}`;
    const space = String(body.targetResource).replace(/^\/\/chat\.googleapis\.com\//, "");
    const sub: Sub = { name, space, topic: body.notificationEndpoint.pubsubTopic, expire: Date.now() + 4 * HOUR };
    w.subs.set(name, sub);
    return { status: 200, body: { done: true, response: subJson(sub) } };
  }
  if (method === "PATCH" && path.startsWith("/v1/subscriptions/")) {
    const name = path.slice("/v1/".length);
    const sub = w.subs.get(name);
    if (!sub || sub.expire <= Date.now()) {
      return { status: 404, body: { error: { message: "Requested entity was not found." } } };
    }
    sub.expire = Date.now() + 4 * HOUR;
    return { status: 200, body: { done: true, response: subJson(sub) } };
  }
  if (method === "DELETE" && path.startsWith("/v1/subscriptions/")) {
    const name = path.slice("/v1/".length);
    const sub = w.subs.get(name);
    if (sub && sub.expire > Date.now()) {
      w.subs.delete(name);
      return { status: 200, body: { done: true } };
    }
    if (url.searchParams.get("allowMissing") === "true") return { status: 200, body: { done: true } };
    return { status: 404, body: { error: { message: "Requested entity was not found." } } };
  }
  if (method === "GET" && path === "/v1/subscriptions") {
    const filter = url.searchParams.get("filter") ?? "";
    if (!filter.includes('event_types:"google.workspace.chat.message.v1.created"')) {
      throw new Error(`a list's filter names no event type: ${filter}`);
    }
    const m = /target_resource="\/\/chat\.googleapis\.com\/([^"]+)"/.exec(filter);
    const subs = m ? liveSpaceSubs(w, m[1]) : liveSubs(w);
    return { status: 200, body: { subscriptions: subs.map(subJson) } };
  }
  if (method === "GET" && path.endsWith("/messages")) {
    const space = path.slice("/v1/".length, -"/messages".length);
    const filter = url.searchParams.get("filter") ?? "";
    const sm = /createTime > "([^"]+)"/.exec(filter);
    const since = sm ? Date.parse(sm[1]) : null;
    const msgs = [...w.msgs.values()]
      .filter((m) => m.space === space && (since === null || m.at > since))
      .sort((a, b) => a.at - b.at)
      .map(msgJson);
    if (url.searchParams.get("orderBy") === "createTime desc") msgs.reverse();
    return { status: 200, body: { messages: msgs } };
  }
  throw new Error(`Unexpected Google request: ${method} ${url}`);
}

const TOKEN = "https://oauth2.googleapis.com/token";

/** What the server answers Google Chat App's bindings with, Google's answers as `googleDone` gives them. */
function answers(w: World) {
  return {
    fetch: {
      answer: ({ url, method, body }: { url: string; method: string; body?: string }) => {
        if (url === TOKEN) return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ access_token: "t", expires_in: 3600 }) };
        const res = googleDone(w, method.toUpperCase(), new URL(url), body);
        return { status: res.status, headers: { "content-type": "application/json" }, body: JSON.stringify(res.body) };
      },
      label: ({ url, method }: { url: string; method: string }) => `${method.toUpperCase()} ${new URL(url).pathname}`,
      touches: ({ method }: { method: string }) => (method.toUpperCase() === "GET" ? { reads: ["google"] } : { writes: ["google"] }),
      // Google's token endpoint changes nothing, and a token not given fails the call before it asks Google anything.
      now: ({ url }: { url: string }) => url === TOKEN,
    },
    "events.emit": {
      answer: ({ event, payload, idempotencyKey, subject }: { event: string; payload: any; idempotencyKey?: string; subject?: string }, asker: Asker) => {
        const target = subject ?? asker.subject!;
        const key = idempotencyKey ? `${target}:${event}:${idempotencyKey}` : null;
        if (key && w.seenEventKeys.has(key)) return null;
        if (key) w.seenEventKeys.add(key);
        w.events.push({ subject: target, event, payload, idempotencyKey });
        return null;
      },
      label: ({ event }: { event: string }) => `emit ${event}`,
      touches: () => ({ writes: ["events"] }),
    },
  };
}

/** A person's call through Agent Board Google Chat Sync, or the network's own. */
const as = (who: string, app?: string) => ({ subject: "network", caller: { kind: "person", user: who.startsWith("users/") ? who : "users/alice", app } });

function postMessage(w: World, space: string, text: string): Push[] {
  const n = ++w.seq.posted;
  const name = `${space}/messages/m${n}`;
  const m: Msg = { name, space, text, at: Date.now() + n };
  w.msgs.set(name, m);
  const made: Push[] = [];
  for (const sub of liveSpaceSubs(w, space)) {
    const id = `e${++w.seq.published}`;
    const data = btoa(JSON.stringify({ message: msgJson(m) }));
    const body = JSON.stringify({
      message: {
        data,
        messageId: id,
        attributes: {
          "ce-type": "google.workspace.chat.message.v1.created",
          "ce-id": id,
          "ce-source": `//workspaceevents.googleapis.com/${sub.name}`,
        },
      },
    });
    const push: Push = { id, body, acked: false };
    w.pushes.push(push);
    made.push(push);
  }
  return made;
}

async function deliverPush(w: World, push: Push) {
  // As the server hands a webhook its request, as the network's.
  const request = { url: "https://one.example/webhooks/network/google-chat-app/events", method: "POST", headers: {}, body: push.body };
  const res = await rt.call("events", request, { subject: "network", caller: { kind: "housekeeping", permissions: [] } });
  if (res.$response.status === 200) push.acked = true;
  return res;
}

function makeWorld(mode: "nobody" | "watched" | "lapsed") {
  return async (): Promise<World> => {
    const w: World = { subs: new Map(), msgs: new Map(), pushes: [], events: [], seenEventKeys: new Set(), seq: { made: 0, posted: 0, published: 0 } };
    await rt.reset(answers(w), { GOOGLE_CHAT_APP_CREDENTIALS: CREDENTIALS });
    await rt.sql("network", "insert into config (name, value) values ('pubsub_topic', ?)", TOPIC);
    if (mode !== "nobody") await rt.call("watch_space", { space: SPACE }, as("users/alice", "agent-board-google-chat"));
    if (mode === "lapsed") {
      clock.jump(5 * HOUR);
      postMessage(w, SPACE, "in the lapse");
    }
    return w;
  };
}

async function checkSubscribed(w: World, moment: string): Promise<string | null> {
  const watchers = (await rt.sql<{ owner: string }>("network", "select owner from watchers where space = ?", SPACE)).map((r) => r.owner);
  const held = liveSpaceSubs(w, SPACE).map((s) => s.name);
  const named = (await rt.sql<{ name: string }>("network", "select name from subscriptions where space = ? and name is not null", SPACE)).map((r) => r.name);
  if (watchers.length > 0 && held.length !== 1) return `${moment}, ${watchers.join(", ")} watch ${SPACE}, and Google holds ${held.length} subscriptions of it`;
  if (watchers.length > 0 && JSON.stringify(named) !== JSON.stringify(held)) return `${moment}, Google holds ${JSON.stringify(held)} of ${SPACE}, and the app says ${JSON.stringify(named)}`;
  if (watchers.length === 0 && held.length !== 0) return `${moment}, nobody watches ${SPACE}, and Google holds ${held.length} subscriptions of it`;
  return null;
}

/** What's wrong, once every push not acknowledged is delivered again and the clock has run twice. */
async function wrong(w: World): Promise<string | null> {
  const subErr = await checkSubscribed(w, "once the clock ran");
  if (subErr) return subErr;
  const watchers = (await rt.sql<{ owner: string }>("network", "select owner from watchers where space = ?", SPACE)).map((r) => r.owner);
  if (watchers.length > 0) {
    for (const msgName of w.msgs.keys()) {
      const count = w.events.filter((e) => e.event === "message_created" && e.payload?.message === msgName).length;
      if (count !== watchers.length) return `${msgName} was kept as ${count} events, for ${watchers.length} watchers`;
    }
  }
  return null;
}

const after = async (w: World) => {
  for (const push of w.pushes.filter((p) => !p.acked)) await deliverPush(w, push);
  for (let i = 0; i < 2; i++) {
    clock.jump(3 * HOUR);
    await rt.call("renew", {}, as("network"));
  }
  w.wrong = await wrong(w);
};

const always = ({ world }: { world: World }) => world.wrong ?? null;

const watch = (who: string) => () => rt.call("watch_space", { space: SPACE }, as(who, "agent-board-google-chat"));
const unwatch = (who: string) => () => rt.call("unwatch_space", { space: SPACE }, as(who, "agent-board-google-chat"));
const renewClock = () => rt.call("renew_subscriptions", {}, as("network"));
const post = async (w: World) => {
  const pushes = await ask("a person posts", () => postMessage(w, SPACE, "while watched"), false, { writes: ["google"] });
  for (const push of pushes) await deliverPush(w, push);
};

export const scenarios: Scenario<World>[] = [
  { name: "two people watch a space at once", world: makeWorld("nobody"), requests: { alice: watch("users/alice"), bob: watch("users/bob") }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "the last watcher stops as another starts", world: makeWorld("watched"), requests: { alice: unwatch("users/alice"), bob: watch("users/bob") }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "the only watcher stops as they watch again", world: makeWorld("watched"), requests: { stop: unwatch("users/alice"), watch: watch("users/alice") }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "the last watcher stops, as the clock renews", world: makeWorld("watched"), requests: { alice: unwatch("users/alice"), clock: renewClock }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "a lapse, then the clock, as a person posts", world: makeWorld("lapsed"), requests: { clock: renewClock, post }, after, crashes: 1, loses: 1, preemptions: 1, always },
];
