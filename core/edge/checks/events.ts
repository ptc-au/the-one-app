// What an app's events promise, on Workers (`events/events.ts`): an event that was kept is told to each app that hooks into
// it, and sent to each webhook subscribed to it, at least once, and an event said again with the key it was said with
// is kept once, in every interleaving of the app saying events, its Actor's alarm, the Actor stopping (a deploy, an eviction)
// at any step, and the network losing what a hook or a receiver was asked, or its answer.
//
// What's told or sent is left to whoever is telling it for a while, so a second try doesn't take it too; the alarm gives
// it again, `CLAIMED` seconds on, where the first never finished, and what failed, on its own schedule. After each run
// time passes, as the alarm rings (`after`), until nothing is due: whatever was kept has then been told and sent, and
// nothing is left in the outbox.
import { Database } from "bun:sqlite";
import { ask, clock, type Run, type Scenario } from "../../../tooling/explore/explore.ts";
import { Events, type Host } from "../events/events.ts";

const SECRET = `whsec_${btoa("k".repeat(32))}`;
const DECLARED = { name: "created", delivery: ["poll", "webhook"] };
const WHO = { actor: "users/a", subject: "users/a", caller: { kind: "person", user: "users/a" } };

/** A Durable Object's storage as `Host` has it, over SQLite in memory; what the object kept is kept after it stops (`restart`). */
function storage(db: Database): Host["storage"] {
  return {
    sql: {
      exec: (query: string, ...params: any[]) => {
        const statement = db.query(query);
        const rows = /^\s*(select|with)|returning/i.test(query) ? statement.all(...params) : (statement.run(...params), []);
        return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
      },
    },
    transactionSync: (work: () => unknown) => db.transaction(work)(),
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  } as unknown as Host["storage"];
}

type World = { db: Database; told: string[]; sent: string[]; events: () => Events };

async function world(): Promise<World> {
  const db = new Database(":memory:");
  const w: World = {
    db,
    told: [],
    sent: [],
    // Each request has an object of its own over the same database: whatever one held in memory is its own.
    events: () =>
      new Events({
        storage: storage(db),
        invoke: (hook) => ask(`tell ${hook.app}`, () => (w.told.push(`${hook.app}:${JSON.stringify(hook.args)}`), true)),
        fetch: (request) =>
          ask("send", async () => {
            w.sent.push(`${request.headers.get("webhook-id")}:${await request.clone().text()}`);
            return new Response(null, { status: 204 });
          }),
      }),
  };
  const events = w.events();
  await events.subscribe({ name: "chat.created", delivery: { mode: "webhook", url: "https://example.com/hook", secret: SECRET }, ttlMs: null }, DECLARED, WHO);
  return w;
}

const say = (w: World, data: Record<string, unknown>, key?: string) =>
  w.events().emit({ app: "chat", event: "created", data, key, declared: DECLARED, hooks: [["notifier", "onCreated"]], who: WHO }).then(async (emitted) => void (await emitted.delivering));

const rows = (r: Run, query: string): any[] => (r.world as World).db.query(query).all();

/** Time passes as the alarm rings, until what's due has been told and sent. */
async function alarmed(w: World) {
  for (let ring = 0; ring < 6; ring++) {
    clock.jump(31 * 60_000);
    await w.events().redeliver();
  }
}

const delivered = (r: Run) => {
  const w = r.world as World;
  for (const { seq, occurrence } of rows(r, "select seq, occurrence from events_log")) {
    const data = JSON.stringify(JSON.parse(occurrence).data);
    if (!w.told.includes(`notifier:${data}`)) return `ev_${seq} (${data}) was kept and its hook was never told`;
    if (!w.sent.some((sent) => sent.endsWith(`:${occurrence}`))) return `ev_${seq} (${data}) was kept and its webhook was never sent it`;
  }
  const left = rows(r, "select (select count(*) from events_hooks) + (select count(*) from events_outbox) as left")[0].left;
  if (left !== 0) return `${left} told or sent were still kept after time passed, though each was answered`;
  const keys = rows(r, "select key, count(*) as n from events_log where key is not null group by key having n > 1");
  if (keys.length) return `the event with key ${keys[0].key} was kept ${keys[0].n} times`;
  return null;
};

export const scenarios: Scenario<World>[] = [
  {
    // Two events are said, one of them twice with one key, as an app retries its outbox, while the alarm rings; the Actor may stop at
    // any step, and the network may lose one ask or its answer.
    name: "an event kept is told and sent at least once, and one said twice is kept once",
    world,
    requests: {
      first: (w) => say(w, { n: 1 }, "k1"),
      again: (w) => say(w, { n: 1 }, "k1"),
      second: (w) => say(w, { n: 2 }),
      alarm: (w) => w.events().redeliver(),
    },
    after: alarmed,
    crashes: 1,
    loses: 1,
    preemptions: 3,
    always: delivered,
  },
];
