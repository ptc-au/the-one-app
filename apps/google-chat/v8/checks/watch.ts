// A person watching a space, in every interleaving: `bun tooling/explore/explore.ts apps/google-chat/v8/checks/watch.ts`.
//
// Port of `apps/google-chat/server/checks/watch.exs`, running Google Chat on the runtime, each subject's Actor real,
// with Google Workspace Events, Google Chat and Pub/Sub as the scenario answers its requests.
import { ask, clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { alone, runtime, type Asker } from "../../../../tooling/explore/runtime.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
const TOPIC = "projects/p/topics/t";
const SPACE = "spaces/S";
const ALICE = "users/alice" as const;
const HOUR = 3600 * 1000;

interface Sub {
  name: string;
  user: string;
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
const liveUserSubs = (w: World, user: string, space: string) => liveSubs(w).filter((s) => s.user === user && s.space === space);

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
  };
}

function googleDone(w: World, user: string, method: string, url: URL, bodyText?: string): { status: number; body: any } {
  const path = url.pathname;
  const body = bodyText ? JSON.parse(bodyText) : undefined;

  if (method === "POST" && path === "/v1/subscriptions") {
    const n = ++w.seq.made;
    const name = `subscriptions/s${n}`;
    const space = String(body.targetResource).replace(/^\/\/chat\.googleapis\.com\//, "");
    const sub: Sub = { name, user, space, topic: body.notificationEndpoint.pubsubTopic, expire: Date.now() + 4 * HOUR };
    w.subs.set(name, sub);
    return { status: 200, body: { done: true, response: subJson(sub) } };
  }
  if (method === "PATCH" && path.startsWith("/v1/subscriptions/")) {
    const name = path.slice("/v1/".length);
    const sub = w.subs.get(name);
    if (!sub || sub.user !== user || sub.expire <= Date.now()) {
      return { status: 404, body: { error: { message: "Requested entity was not found." } } };
    }
    sub.expire = Date.now() + 4 * HOUR;
    return { status: 200, body: { done: true, response: subJson(sub) } };
  }
  if (method === "DELETE" && path.startsWith("/v1/subscriptions/")) {
    const name = path.slice("/v1/".length);
    const sub = w.subs.get(name);
    if (sub && sub.user === user && sub.expire > Date.now()) {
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
    const space = m ? m[1] : "";
    return { status: 200, body: { subscriptions: liveUserSubs(w, user, space).map(subJson) } };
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

/** What the server answers Google Chat's bindings with, Google's answers as `googleDone` gives them. */
function answers(w: World) {
  return {
    fetch: {
      answer: ({ url, method, body }: { url: string; method: string; body?: string }, { subject }: Asker) => {
        const res = googleDone(w, subject!, method.toUpperCase(), new URL(url), body);
        return { status: res.status, headers: { "content-type": "application/json" }, body: JSON.stringify(res.body) };
      },
      label: ({ url, method }: { url: string; method: string }) => `${method.toUpperCase()} ${new URL(url).pathname}`,
      touches: ({ method }: { method: string }) => (method.toUpperCase() === "GET" ? { reads: ["google"] } : { writes: ["google"] }),
    },
    // The app's own tools, for another subject: as the server calls them.
    "apps.call": {
      answer: ({ tool, args, subject }: { tool: string; args: unknown; subject?: string }, asker: Asker) =>
        rt.call(tool, args, { subject: subject ?? asker.subject, caller: asker.caller }),
      label: ({ tool, subject }: { tool: string; subject?: string }) => `apps.${tool}(${subject ?? ""})`,
      touches: ({ subject }: { subject?: string }) => ({ writes: [`db:${subject}`] }),
      kept: true,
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
    "webhooks.create": alone(({ name }) => ({ url: `https://one.example/webhooks/network/google-chat/${name}` })),
    owns: alone(() => true),
  };
}

const as = (subject: string) => ({ subject, caller: { kind: "person", user: ALICE } });

function postMessage(w: World, space: string, text: string): Push[] {
  const n = ++w.seq.posted;
  const name = `${space}/messages/m${n}`;
  const m: Msg = { name, space, text, at: Date.now() + n };
  w.msgs.set(name, m);
  const made: Push[] = [];
  for (const sub of liveSubs(w)) {
    if (sub.space !== space) continue;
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
  const request = { url: "https://one.example/webhooks/network/google-chat/x", method: "POST", headers: {}, body: push.body };
  const res = await rt.call("events", request, { subject: "network", caller: { kind: "housekeeping", permissions: [] } });
  if (res.$response.status === 200) push.acked = true;
  return res;
}

async function runClock() {
  for (let tick = 0; tick < 2; tick++) {
    clock.jump(3 * HOUR);
    for (const subject of ["network", ALICE]) {
      try {
        await rt.alarm(subject);
      } catch {}
    }
  }
}

function makeWorld(mode: "nobody" | "watched" | "lapsed") {
  return async (): Promise<World> => {
    const w: World = { subs: new Map(), msgs: new Map(), pushes: [], events: [], seenEventKeys: new Set(), seq: { made: 0, posted: 0, published: 0 } };
    await rt.reset(answers(w));
    await rt.sql("network", "insert into config (name, value) values ('pubsub_topic', ?), ('webhook_path', '/webhooks/network/google-chat/x')", TOPIC);
    if (mode !== "nobody") await rt.call("watch_space", { space: SPACE }, as(ALICE));
    if (mode === "lapsed") {
      clock.jump(5 * HOUR);
      postMessage(w, SPACE, "in the lapse");
    }
    return w;
  };
}

async function isWatching(): Promise<boolean> {
  return (await rt.sql(ALICE, "select 1 from subscriptions where space = ? and watched = 1", SPACE)).length > 0;
}

async function checkSubscribed(w: World, moment: string): Promise<string | null> {
  const watching = await isWatching();
  const held = liveUserSubs(w, ALICE, SPACE).map((s) => s.name);
  const named = (await rt.sql<{ name: string }>(ALICE, "select name from subscriptions where space = ? and watched = 1 and name is not null", SPACE)).map((r) => r.name);
  const routed: string[] = [];
  for (const name of held) for (const r of await rt.sql<{ owner: string }>("network", "select owner from routes where subscription = ?", name)) routed.push(`${name}:${r.owner}`);
  if (watching && held.length !== 1) return `${moment}, alice watches ${SPACE}, and Google holds ${held.length} subscriptions of it`;
  if (watching && JSON.stringify(named) !== JSON.stringify(held)) return `${moment}, Google holds ${JSON.stringify(held)} of ${SPACE}, and the app says ${JSON.stringify(named)}`;
  if (watching && JSON.stringify(routed) !== JSON.stringify([`${held[0]}:${ALICE}`])) return `${moment}, Google holds ${JSON.stringify(held)} of ${SPACE}, and the network routes to ${JSON.stringify(routed)}`;
  if (!watching && held.length !== 0) return `${moment}, alice doesn't watch ${SPACE}, and Google holds ${held.length} subscriptions of it`;
  return null;
}

/** What's wrong, once every push not acknowledged is delivered again and the clock has run twice. */
async function wrong(w: World): Promise<string | null> {
  const subErr = await checkSubscribed(w, "once the clock ran twice, 3 h apart");
  if (subErr) return subErr;
  if (await isWatching()) {
    for (const msgName of w.msgs.keys()) {
      const count = w.events.filter((e) => e.subject === ALICE && e.event === "message_created" && e.payload?.message === msgName).length;
      if (count !== 1) return `${msgName} was kept as ${count} events, for alice who watches ${SPACE}`;
    }
  }
  return null;
}

const after = async (w: World) => {
  for (const push of w.pushes.filter((p) => !p.acked)) await deliverPush(w, push);
  await runClock();
  w.wrong = await wrong(w);
};

const always = ({ world }: { world: World }) => world.wrong ?? null;

const watch = () => rt.call("watch_space", { space: SPACE }, as(ALICE));
const unwatch = () => rt.call("unwatch_space", { space: SPACE }, as(ALICE));
const timer = () => rt.call("renew_subscriptions", {}, as(ALICE));
const post = async (w: World) => {
  const pushes = await ask("someone posts", () => postMessage(w, SPACE, "while watched"), false, { writes: ["google"] });
  for (const push of pushes) await deliverPush(w, push);
};

export const scenarios: Scenario<World>[] = [
  { name: "a person watches a space from two servers at once", world: makeWorld("nobody"), requests: { one: watch, two: watch }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "a person stops watching as they watch again", world: makeWorld("watched"), requests: { unwatch, watch }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "a person stops watching, as their timer renews", world: makeWorld("watched"), requests: { unwatch, timer }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "a lapse, then the timer, as someone posts", world: makeWorld("lapsed"), requests: { timer, post }, after, crashes: 1, loses: 1, preemptions: 1, always },
  { name: "a person's watch outlives 4 h", world: makeWorld("watched"), requests: { post }, after, crashes: 1, loses: 1, preemptions: 1, always },
];
