// Agent Board messages mirrored in Google Chat, in every interleaving: `bun tooling/explore/explore.ts apps/agent-board-google-chat/v8/checks/outbox.ts`.
//
// Agent Board posts, edits and deletes a message in a mapped channel and tells the bridge (its events), beside the
// database's alarm retrying the outbox, with the bridge on the runtime, and Google Chat as `assumptions.ts` has it: a create with a request ID it has seen gives the message it made. A request may be cut short at any
// step, and a send, an edit or a delete may be lost, have its answer lost, be held up past its caller's timeout or be
// done twice.
//
// After each interleaving, Chat holds each part of a message at most once; whatever's still to do is in the outbox with
// the alarm set no later than it; and once the alarm has run, and every event a cut request didn't finish is told
// again, with Google answering, Chat holds what Agent Board says: each message once, with its latest text, and nothing of
// a deleted one.
import { clock, step, type Scenario } from "../../../../tooling/explore/explore.ts";
import { runtime } from "../../../../tooling/explore/runtime.ts";
import { split } from "../server/outbox.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
/** Whose bridge it is: its database is theirs. */
const KEY = "users/alice";

type Live = { text: string; thread: string; deleted: boolean };
type State = "absent" | "deleted" | string;
interface World {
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
  return {
    answer: ({ app, tool, args }: { app: string; tool: string; args: any }) => {
      if (app !== "google-chat-app") throw new Error(`no ${app}`);
      return done(tool, args);
    },
    label: ({ tool, args }: { tool: string; args: any }) => `${tool} ${args.request_id ?? args.message}`,
    touches: () => ({ writes: ["chat"] }),
  };
}

const world = (posted: [string, string[]][]) => async (): Promise<World> => {
  const w: World = { chat: new Map(), requests: new Map(), made: 0, board: new Map(), said: new Map(), untold: new Map(), wrong: null };
  await rt.reset({ "apps.call": chat(w) });
  await rt.sql(KEY, "insert into mappings (space_name, channel, created_at) values ('spaces/S', 'dev', '2026-01-01')");
  for (const [id, bodies] of posted) {
    w.board.set(id, text(bodies[0]!));
    for (const body of bodies) for (const part of split(text(body))) w.said.set(part, id);
  }
  return w;
};

/** The bridge's handler of an Agent Board event, as One Core tells it. */
const handle = (handler: string, payload: unknown) => rt.call(handler, payload, { subject: KEY });

/** Agent Board tells the bridge, kept as untold until each handler answers: One Core tells them again till they do (`events-hooks`). */
async function tell(w: World, by: string, events: [string, unknown][]) {
  w.untold.set(by, events);
  for (const [handler, payload] of events) await handle(handler, payload);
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
/** The database's alarm, rung whether it's due or not. */
const timer = () => rt.message(KEY, "alarm");

/** What's wrong now, then once the alarm and every untold event have run with Google answering. */
async function after(w: World) {
  const live = () => [...w.chat.values()].filter((m) => !m.deleted).map((m) => m.text);
  const twice = live().find((t, i, all) => all.indexOf(t) !== i);
  const [{ at: due }] = await rt.sql<{ at: number | null }>(KEY, "select min(next_attempt_at) as at from outbox where status = 'pending'");
  const alarm = await rt.getAlarm(KEY);
  if (twice) return void (w.wrong = `Chat holds ${JSON.stringify(twice.slice(0, 40))} twice`);
  if (due !== null && (alarm === null || alarm > due * 1000)) return void (w.wrong = `the outbox's first row is due at ${due} s and the alarm is at ${alarm}`);
  clock.jump(2 * 60 * 60 * 1000);
  for (const events of [...w.untold.values()]) for (const [handler, payload] of events) await handle(handler, payload);
  await timer();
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
