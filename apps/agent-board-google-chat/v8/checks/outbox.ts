// Agent Board messages mirrored in Google Chat, in every interleaving: `bun tooling/explore/explore.ts apps/agent-board-google-chat/v8/checks/outbox.ts`.
//
// Agent Board posts, edits and deletes a message in a mapped channel and tells the bridge (its events), beside the
// database's alarm retrying the outbox, over SQLite for the bridge's database, and a fake for Google Chat that keeps to
// `assumptions.ts`: a create with a request ID it has seen gives the message it made. A request may be cut short at any
// step, and a send, an edit or a delete may be lost, have its answer lost, be held up past its caller's timeout or be
// done twice.
//
// After each interleaving, Chat holds each part of a message at most once; whatever's still to do is in the outbox with
// the alarm set no later than it; and once the alarm has run, and every event a cut request didn't finish is told
// again, with Google answering, Chat holds what Agent Board says: each message once, with its latest text, and nothing of
// a deleted one.
import { Database } from "bun:sqlite";
import { ask, clock, step, type Scenario } from "../../../../tooling/explore/explore.ts";

class RefusedError extends Error {}
abstract class Actor {
  constructor(protected ctx: any, protected env: any) {}
}
const pass = <T,>(def: T) => def;
Bun.plugin({
  name: "one",
  setup(build) {
    build.module("one", () => ({ loader: "object", exports: { Actor, RefusedError, defineApp: pass, query: pass, mutation: pass, onHook: pass, onEvent: pass } }));
  },
});
const bridge: any = await import("../server/index.ts");
const { split } = await import("../server/outbox.ts");

type Live = { text: string; thread: string; deleted: boolean };
type State = "absent" | "deleted" | string;
interface World {
  db: Database;
  env: any;
  outbox: any;
  alarm: number | null;
  chat: Map<string, Live>;
  requests: Map<string, string>;
  made: number;
  board: Map<string, State>;
  said: Map<string, string>;
  untold: Map<string, [string, unknown][]>;
  wrong: string | null;
}

const text = (body: string) => `*claude*\n${body}`;
const about = (id: string, root: string | null, body: string, revision: number) =>
  ({ id, root_id: root, channel: "dev", profile: "claude", display_author: "claude", body, revision, no_sync: false });

function sql(db: Database) {
  return {
    exec(q: string, ...b: any[]) {
      const st = db.query(q);
      const rows = /^\s*(select|with)\b|\breturning\b/i.test(q) ? (st.all(...b) as any[]) : (st.run(...b), []);
      return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
    },
  };
}

/** Google Chat as `assumptions.ts` has it: each call is one ask the network may lose, hold up or send twice. */
function chat(w: World) {
  const answer = (name: string) => ({ name, thread: w.chat.get(name)!.thread, text: w.chat.get(name)!.text });
  const done = (tool: string, args: any) => {
    if (tool === "send") {
      const had = w.requests.get(args.request_id);
      if (had) return answer(had);
      const name = `spaces/S/messages/m${++w.made}`;
      w.chat.set(name, { text: args.text, thread: args.thread ?? `spaces/S/threads/t${w.made}`, deleted: false });
      w.requests.set(args.request_id, name);
      return answer(name);
    }
    const live = w.chat.get(args.message);
    if (!live || live.deleted) throw new Error(`Google answered ${tool} ${args.message} with 404: not found`);
    if (tool === "edit") live.text = args.text;
    else live.deleted = true;
    return answer(args.message);
  };
  return async (app: string, tool: string, args: any) => {
    if (app !== "google-chat-app") throw new Error(`no ${app}`);
    return ask(`${tool} ${args.request_id ?? args.message}`, () => done(tool, args), false, { writes: ["chat"] });
  };
}

const world = (posted: [string, string[]][]) => async (): Promise<World> => {
  const db = new Database(":memory:");
  for (const m of bridge.app.migrations) db.exec(m);
  db.exec("insert into mappings (space_name, channel, created_at) values ('spaces/S', 'dev', '2026-01-01')");
  const w = { db, alarm: null, chat: new Map(), requests: new Map(), made: 0, board: new Map(), said: new Map(), untold: new Map(), wrong: null } as unknown as World;
  const storage = {
    sql: sql(db),
    transactionSync<T>(fn: () => T): T {
      db.exec("begin");
      try {
        const r = fn();
        db.exec("commit");
        return r;
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
    },
    // A turn's writes and its alarm commit together (`actor-storage-turn`): the alarm is set, then another request may go.
    async setAlarm(at: number) {
      w.alarm = at;
      await step("written", { writes: ["db"] });
    },
    async deleteAlarm() {
      w.alarm = null;
      await step("written", { writes: ["db"] });
    },
  };
  w.env = { DB: storage, APPS: { call: chat(w) } };
  w.outbox = new bridge.Outbox({ storage }, { APPS: w.env.APPS });
  for (const [id, bodies] of posted) {
    w.board.set(id, text(bodies[0]!));
    for (const body of bodies) for (const part of split(text(body))) w.said.set(part, id);
  }
  return w;
};

/** Agent Board tells the bridge, kept as untold until each handler answers: One Core tells them again till they do (`events-hooks`). */
async function tell(w: World, by: string, events: [string, unknown][]) {
  w.untold.set(by, events);
  for (const [handler, payload] of events) await bridge[handler].handler(payload, w.env, {});
  w.untold.delete(by);
}

const post = (posts: [string, string | null, string][]) => (w: World) => tell(w, "post", posts.map(([id, root, body]) => ["messagePosted", about(id, root, body, 1)]));
const edit = (id: string, body: string) => async (w: World) => {
  await step(`Agent Board edits ${id}`, { writes: [`board:${id}`] });
  w.board.set(id, text(body));
  await tell(w, "edit", [["messageEdited", about(id, null, body, 2)]]);
};
const remove = (id: string) => async (w: World) => {
  await step(`Agent Board deletes ${id}`, { writes: [`board:${id}`] });
  w.board.set(id, "deleted");
  await tell(w, "delete", [["messageDeleted", { id, channel: "dev" }]]);
};
const timer = (w: World) => w.outbox.alarm();

/** What's wrong now, then once the alarm and every untold event have run with Google answering. */
async function after(w: World) {
  const live = () => [...w.chat.values()].filter((m) => !m.deleted).map((m) => m.text);
  const twice = live().find((t, i, all) => all.indexOf(t) !== i);
  const due = (w.db.query("select min(next_attempt_at) as at from outbox where status = 'pending'").get() as { at: number | null }).at;
  if (twice) return void (w.wrong = `Chat holds ${JSON.stringify(twice.slice(0, 40))} twice`);
  if (due !== null && (w.alarm === null || w.alarm > due * 1000)) return void (w.wrong = `the outbox's first row is due at ${due} s and the alarm is at ${w.alarm}`);
  clock.jump(2 * 60 * 60 * 1000);
  for (const events of [...w.untold.values()]) for (const [handler, payload] of events) await bridge[handler].handler(payload, w.env, {});
  await w.outbox.alarm();
  const now = live();
  for (const [id, state] of w.board) {
    const holds = now.filter((t) => w.said.get(t) === id).sort();
    const wanted = state === "deleted" || state === "absent" ? [] : split(state).sort();
    if (JSON.stringify(holds) !== JSON.stringify(wanted)) return void (w.wrong = `Chat holds ${JSON.stringify(holds.map((t) => t.slice(0, 40)))} of ${id}, where Agent Board's is ${JSON.stringify(state).slice(0, 60)}`);
  }
}

const long = "word ".repeat(1000);
const scenario = (name: string, posted: [string, string[]][], requests: Scenario<World>["requests"]): Scenario<World> => ({
  name, world: world(posted), requests, crashes: 1, loses: 1, after, always: (run) => (run.world as World).wrong,
});

export const scenarios: Scenario<World>[] = [
  scenario("a message posted, as the alarm retries the outbox", [["m1", ["hello"]]], { post: post([["m1", null, "hello"]]), timer }),
  scenario("a message posted and edited, told from two servers", [["m1", ["hello", "hello again"]]], { post: post([["m1", null, "hello"]]), edit: edit("m1", "hello again") }),
  scenario("a message posted and deleted, told from two servers", [["m1", ["hello"]]], { post: post([["m1", null, "hello"]]), delete: remove("m1") }),
  scenario("a message in two parts, as the alarm retries the outbox", [["m1", [long]]], { post: post([["m1", null, long]]), timer }),
  scenario("a thread's first message and a reply, as the alarm retries the outbox", [["m1", ["hello"]], ["m2", ["hi back"]]], {
    post: post([["m1", null, "hello"], ["m2", "m1", "hi back"]]),
    timer,
  }),
];
