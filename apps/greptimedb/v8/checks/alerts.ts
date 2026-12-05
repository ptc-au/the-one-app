// Alert rules firing and resolving, in every interleaving: `bun tooling/explore/explore.ts apps/greptimedb/v8/checks/alerts.ts`.
//
// Two servers evaluate one rule at once, as each minute's job does on the server holding the app's database lease while
// the lease moves (`rules.ts`): each reads the rule's rows from GreptimeDB, moves its alerts on in one transaction of the
// app's database (`evaluate`, which keeps the resolved events with them), asks the model about each candidate, and takes
// the verdict in another transaction with the firing event (`judged`). Either server may stop at any step, and a
// transaction's or the model's answer may be lost: one the model doesn't answer is sent unjudged (`judge.ts`). The minute
// passes between any two steps.
//
// After each interleaving, the evaluations that would follow (the minutes after, past a stale claim), with the row still
// there and then gone. The invariants: an incident fires once and resolves once, in that order, however the servers
// interleave, stop or lose answers; and a judge that says no keeps it quiet, never firing. `MUTANT=any` takes a verdict
// for whatever the alert is now, which must fail: a verdict that comes back after another server's fired the same
// incident fires it again.
import { ask, clock, Unanswered, type Scenario } from "../../../../tooling/explore/explore.ts";
import { type Alert, evaluate, judged, JUDGING, type Row, type Verdict } from "../server/alerts.ts";

type Event = { did: "fired" | "resolved"; key: string };
type World = { alerts: Record<string, Alert>; events: Event[]; row: boolean; send: boolean; claims: number; releases: number[] };

const world = (row: boolean, send: boolean, releases: number[] = []): World => ({ alerts: {}, events: [], row, send, claims: 0, releases });
const rule = { for: 60, keep_firing_for: 120 };
const seconds = () => Math.floor(Date.now() / 1000);

const rows = (w: World): Row[] => (w.row ? [{ labels: { host: "james" }, value: 10, detail: null }] : []);

/** The verdict taken, as now or, with `MUTANT=any`, whatever the alert is now. */
const taken: typeof judged =
  process.env.MUTANT === "any"
    ? (alerts, key, claim, verdict, at) =>
        alerts[key] ? judged({ ...alerts, [key]: { ...alerts[key]!, state: "judging", claim } }, key, claim, verdict, at) : { alerts, action: null }
    : judged;

/** A transaction, or GreptimeDB or the model, as one step the network may lose: what it answered, or null. */
type Asked = <T>(label: string, reads: boolean, answer: () => T) => Promise<T | null>;

/** One evaluation, as `rules.ts` makes it: the rows read, the alerts moved on, each candidate judged. */
async function evaluation(w: World, now: () => number, asked: Asked) {
  const read = await asked("greptimedb", true, () => rows(w));
  if (!read) return;
  const judging = await asked("transaction", false, () => {
    const at = now();
    const moved = evaluate(w.alerts, read, rule, at, () => `c${++w.claims}`, w.releases);
    w.alerts = moved.alerts;
    for (const action of moved.actions) if (action.do === "resolve") w.events.push({ did: "resolved", key: action.key });
    return moved.actions.filter((action) => action.do === "judge");
  });
  for (const { key, alert } of judging ?? []) {
    const verdict: Verdict =
      (await asked("model", true, () => ({ send: w.send, kind: null, reason: "judged" }))) ?? { send: true, kind: null, reason: "sent unjudged" };
    const at = now();
    await asked("transaction", false, () => {
      const result = taken(w.alerts, key, alert.claim, verdict, at);
      w.alerts = result.alerts;
      if (result.action?.do === "fire") w.events.push({ did: "fired", key });
    });
  }
}

/** Asks the network, which may lose it: null where it did. */
const network: Asked = async (label, reads, answer) => {
  try {
    return await ask(label, answer, reads, { reads: [label], writes: reads ? [] : ["database"] });
  } catch (error) {
    if (error instanceof Unanswered) return null;
    throw error;
  }
};

/** A server's minute, twice, the clock moving a minute before each. */
const server = async (w: World) => {
  for (let minute = 0; minute < 2; minute++) {
    clock.jump(60_000);
    await evaluation(w, seconds, network);
  }
};

/** The incident's row goes. */
const clears = async (w: World) => {
  await ask("cleared", () => void (w.row = false), false, { writes: ["row"] });
};

/** The minutes after the run, every step done, well after its clock: past a stale claim with the row still there, if it is, and then gone past `keep_firing_for`. */
async function settle(w: World) {
  const plain: Asked = async (_label, _reads, answer) => answer();
  const row = w.row;
  for (const [at, shown] of [
    [1_800_000_000, row],
    [1_800_000_000 + JUDGING, row],
    [1_800_001_000, false],
    [1_800_002_000, false],
  ] as const) {
    w.row = shown;
    await evaluation(w, () => at, plain);
  }
}

/** `expect` is how many times the incident fires: once, or never where the judge keeps it quiet, or at most once where it clears meanwhile. */
const always = (expect: "once" | "never" | "at most once"): Scenario<World>["always"] => ({ world: w, results }) => {
  const threw = Object.entries(results).find(([, result]) => result?.threw);
  if (threw) return `a request threw: ${JSON.stringify(threw)}`;
  const fired = w.events.filter((event) => event.did === "fired").length;
  const resolved = w.events.filter((event) => event.did === "resolved").length;
  const events = JSON.stringify(w.events);
  if (fired > 1) return `fired ${fired} times: ${events}`;
  if (fired !== resolved) return `fired ${fired} and resolved ${resolved} times: ${events}`;
  if (w.events[0]?.did === "resolved") return `resolved before it fired: ${events}`;
  if (expect === "once" && fired !== 1) return `an incident the judge sends never fired: ${events}`;
  if (expect === "never" && fired !== 0) return `an incident the judge keeps quiet fired: ${events}`;
  return null;
};

const scenario = (name: string, start: () => World, requests: Scenario<World>["requests"], extra: Partial<Scenario<World>>, expect: "once" | "never" | "at most once"): Scenario<World> => ({
  name,
  world: async () => start(),
  requests,
  after: settle,
  crashes: 1,
  always: always(expect),
  ...extra,
});

export const scenarios: Scenario<World>[] = [
  scenario("an incident fires once and resolves once, with two servers evaluating, one stopping", () => world(true, true), { a: server, b: server }, { loses: 1, preemptions: 3 }, "once"),
  scenario("an incident that begins as a release settles is held, then fires once and resolves once", () => world(true, true, [Math.floor(Date.now() / 1000) + 30]), { a: server, b: server }, { loses: 1, preemptions: 2 }, "once"),
  scenario("an incident that clears while it's judged fires and resolves at most once", () => world(true, true), { a: server, b: server, cleared: clears }, { preemptions: 2 }, "at most once"),
  scenario("an incident the judge keeps quiet never fires", () => world(true, false), { a: server, b: server }, { preemptions: 2 }, "never"),
];
