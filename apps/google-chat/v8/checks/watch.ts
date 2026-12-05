// A person watching a space, in every interleaving: `bun tooling/explore/explore.ts apps/google-chat/v8/checks/watch.ts`.
//
// Port of `apps/google-chat/server/checks/watch.exs`, driving the real `apps/google-chat/v8/server/index.ts` over
// real SQLite (`bun:sqlite`) and a fake of Google Workspace Events, Google Chat and Pub/Sub.
import { SqliteActorStorage } from "./shim.ts";
import { ask, clock, step, type Scenario } from "../../../../tooling/explore/explore.ts";

const chat = await import("../server/index.ts");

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
  dbs: Map<string, SqliteActorStorage>;
  subs: Map<string, Sub>;
  msgs: Map<string, Msg>;
  pushes: Push[];
  events: KeptEvent[];
  seenEventKeys: Set<string>;
  seq: { made: number; posted: number; published: number };
}

function getDb(w: World, subject: string): SqliteActorStorage {
  let db = w.dbs.get(subject);
  if (!db) {
    db = new SqliteActorStorage(chat.app.migrations ?? []);
    w.dbs.set(subject, db);
  }
  return db;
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

function makeEnv(w: World, subject: string) {
  const db = getDb(w, subject);
  const env: any = {
    DB: db,
    FETCH: async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const reads = method === "GET";
      const touches = reads ? { reads: ["google"] } : { writes: ["google"] };
      const bodyText = typeof init?.body === "string" ? init.body : undefined;
      const res = await ask(`${method} ${url.pathname}`, () => googleDone(w, subject, method, url, bodyText), reads, touches);
      return new Response(JSON.stringify(res.body), { status: res.status, headers: { "content-type": "application/json" } });
    },
    APPS: {
      call: async (_app: string, tool: string, args: any = {}, opts?: { subject?: string }) => {
        const target = opts?.subject ?? subject;
        await step(`apps.${tool}(${target})`, { writes: [`db:${target}`] });
        const fn = (chat as any)[tool];
        return await fn.handler(args, makeEnv(w, target), makeCtx(target));
      },
    },
    EVENTS: {
      emit: async (event: string, payload: any, opts?: { subject?: string; idempotencyKey?: string }) => {
        const target = opts?.subject ?? subject;
        await ask(
          `emit ${event}`,
          () => {
            const key = opts?.idempotencyKey ? `${target}:${event}:${opts.idempotencyKey}` : null;
            if (key && w.seenEventKeys.has(key)) return;
            if (key) w.seenEventKeys.add(key);
            w.events.push({ subject: target, event, payload, idempotencyKey: opts?.idempotencyKey });
          },
          false,
          { writes: ["events"] },
        );
      },
    },
    WEBHOOKS: {
      create: async (name: string) => ({ url: `https://one.test/webhooks/network/google-chat/${name}` }),
    },
  };
  return env;
}

function makeCtx(subject: string) {
  return {
    subject,
    caller: { kind: "person", user: ALICE },
    owns: async () => true,
  } as any;
}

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
  const res = await chat.events.handler(new Request("https://one.test/webhooks/network/google-chat/events", { method: "POST", body: push.body }), makeEnv(w, "network"), makeCtx("network"));
  if (res.status === 200) push.acked = true;
  return res;
}

async function runClock(w: World) {
  for (let tick = 0; tick < 2; tick++) {
    clock.jump(3 * HOUR);
    const now = Date.now();
    for (const [subject, db] of [...w.dbs.entries()]) {
      if (db.alarmAt !== null && db.alarmAt <= now) {
        const actor = new chat.GoogleChatActor({ id: { name: subject as any }, storage: db, blockConcurrencyWhile: (f: any) => f(), waitUntil: () => {} }, makeEnv(w, subject));
        try {
          await actor.alarm();
        } catch {}
      }
    }
  }
}

function makeWorld(mode: "nobody" | "watched" | "lapsed") {
  return async (): Promise<World> => {
    const w: World = { dbs: new Map(), subs: new Map(), msgs: new Map(), pushes: [], events: [], seenEventKeys: new Set(), seq: { made: 0, posted: 0, published: 0 } };
    getDb(w, "network").sql.exec("insert into config (name, value) values ('pubsub_topic', ?), ('webhook_path', '/webhooks/network/google-chat/x')", TOPIC);
    if (mode !== "nobody") {
      await chat.watch_space.handler({ space: SPACE }, makeEnv(w, ALICE), makeCtx(ALICE));
    }
    if (mode === "lapsed") {
      clock.jump(5 * HOUR);
      postMessage(w, SPACE, "in the lapse");
    }
    return w;
  };
}

function isWatching(w: World): boolean {
  return getDb(w, ALICE).sql.exec("select 1 from subscriptions where space = ? and watched = 1", SPACE).toArray().length > 0;
}

function checkSubscribed(w: World, moment: string): string | null {
  const watching = isWatching(w);
  const held = liveUserSubs(w, ALICE, SPACE).map((s) => s.name);
  const named = getDb(w, ALICE).sql
    .exec<{ name: string }>("select name from subscriptions where space = ? and watched = 1 and name is not null", SPACE)
    .toArray()
    .map((r) => r.name);
  const routed = held.flatMap((name) =>
    getDb(w, "network").sql.exec<{ owner: string }>("select owner from routes where subscription = ?", name).toArray().map((r) => `${name}:${r.owner}`),
  );
  if (watching && held.length !== 1) return `${moment}, alice watches ${SPACE}, and Google holds ${held.length} subscriptions of it`;
  if (watching && JSON.stringify(named) !== JSON.stringify(held)) return `${moment}, Google holds ${JSON.stringify(held)} of ${SPACE}, and the app says ${JSON.stringify(named)}`;
  if (watching && JSON.stringify(routed) !== JSON.stringify([`${held[0]}:${ALICE}`])) return `${moment}, Google holds ${JSON.stringify(held)} of ${SPACE}, and the network routes to ${JSON.stringify(routed)}`;
  if (!watching && held.length !== 0) return `${moment}, alice doesn't watch ${SPACE}, and Google holds ${held.length} subscriptions of it`;
  return null;
}

const after = async (w: World) => {
  for (const push of w.pushes.filter((p) => !p.acked)) await deliverPush(w, push);
  await runClock(w);
};

const always = (run: { trace: string[]; results: Record<string, any>; world: World }): string | null => {
  const w = run.world;
  const subErr = checkSubscribed(w, "once the clock ran twice, 3 h apart");
  if (subErr) return subErr;
  if (isWatching(w)) {
    for (const msgName of w.msgs.keys()) {
      const count = w.events.filter((e) => e.subject === ALICE && e.event === "message_created" && e.payload?.message === msgName).length;
      if (count !== 1) return `${msgName} was kept as ${count} events, for alice who watches ${SPACE}`;
    }
  }
  return null;
};

const watch = (w: World) => chat.watch_space.handler({ space: SPACE }, makeEnv(w, ALICE), makeCtx(ALICE));
const unwatch = (w: World) => chat.unwatch_space.handler({ space: SPACE }, makeEnv(w, ALICE), makeCtx(ALICE));
const timer = (w: World) => chat.renew_subscriptions.handler({}, makeEnv(w, ALICE), makeCtx(ALICE));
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
