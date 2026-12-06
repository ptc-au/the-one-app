// The alert for the edge's Worker failing most of its requests (`relay/outage.ts`, `failing`), in every interleaving of
// an isolate reporting that it fails (`Presence.failed`) and time passing, a minute at a time, with `Presence` looking
// after each (it looks at each report and at its alarm, set for when the answer next can change while it keeps an outage).
//
// Invariants: it fires only once reports have come for `FAILING`, each within `FAILING_HOLD` of the one before, and only
// once for such a run; it resolves once, and only what fired; and once reports stop for `FAILING_HOLD` it isn't firing.
import type { Machine } from "../../../tooling/explore/states.ts";
import { FAILING, FAILING_HOLD, failing, tallied, type Outage, type Tally } from "../relay/outage.ts";

const MINUTE = 60_000;
const START = 1_000_000_000;

type State = {
  now: number;
  /** When a report last came, as `Presence` keeps it. */
  failed: number | null;
  outage: Outage | null;
  firing: boolean;
  sent: "edge_failing" | "edge_failing_resolved" | null;
  /** Since when reports have come, each within `FAILING_HOLD` of the last: the invariants' own count. */
  run: number | null;
  ticks: number;
};

function machine(name: string, step: typeof failing, breaks = false): Machine<State> {
  const look = (state: State): State => {
    const { kept, send } = step(state.outage, { now: state.now, failed: state.failed });
    const run = state.failed !== null && state.now - state.failed < FAILING_HOLD ? state.run : null;
    return { ...state, outage: kept, sent: send, firing: send === "edge_failing" ? true : send === "edge_failing_resolved" ? false : state.firing, run };
  };
  return {
    name,
    breaks,
    init: [{ now: START, failed: null, outage: null, firing: false, sent: null, run: null, ticks: 26 }],
    moves: (state) => {
      if (state.ticks === 0) return [];
      const moves: [string, State][] = [];
      moves.push(["a minute passes", look({ ...state, now: state.now + MINUTE, ticks: state.ticks - 1 })]);
      moves.push(["an isolate reports failing", look({ ...state, failed: state.now, run: state.run ?? state.now, ticks: state.ticks - 1 })]);
      return moves;
    },
    always: (before, label, after) => {
      if (after.sent === "edge_failing") {
        if (before.firing) return `${label}: it fired again, having fired already`;
        if (after.run === null || after.now - after.run < FAILING) return `${label}: it fired with reports for ${after.run === null ? "no time" : (after.now - after.run) / MINUTE + " min"}, short of ${FAILING / MINUTE}`;
      }
      if (after.sent === "edge_failing_resolved" && !before.firing) return `${label}: it resolved what never fired`;
      if (after.firing && (after.failed === null || after.now - after.failed >= FAILING_HOLD)) return `${label}: reports stopped for ${FAILING_HOLD / MINUTE} min and it's still firing`;
      return null;
    },
  };
}

/** An isolate counts its requests (`tallied`): it reports only a failure, while it has failed more than it answered, and not within `REPORT` of the last. */
const counting: Machine<{ now: number; tally: Tally; reported: number[]; ticks: number }> = {
  name: "an isolate's count of failing requests",
  init: [{ now: START, tally: { from: 0, ok: 0, failed: 0, reported: 0 }, reported: [], ticks: 14 }],
  moves: (state) => {
    if (state.ticks === 0) return [];
    return (["fails", "answers"] as const).map((what): [string, typeof state] => {
      const { kept, report } = tallied(state.tally, state.now, what === "fails");
      return [`a request ${what}${report ? " and it reports" : ""}`, { ...state, now: state.now + 20_000, tally: kept, reported: report ? [...state.reported, state.now] : state.reported, ticks: state.ticks - 1 }];
    });
  },
  always: (before, label, after) => {
    if (after.reported.length > before.reported.length) {
      if (!label.includes("fails")) return `${label}: it reported on a request that was answered`;
      if (after.tally.failed <= after.tally.ok) return `${label}: it reported with ${after.tally.failed} failed and ${after.tally.ok} answered in its window`;
      const last = before.reported.at(-1);
      if (last !== undefined && before.now - last < 30_000) return `${label}: it reported again within 30 s`;
    }
    return null;
  },
};

export const machines: Machine<any>[] = [
  machine("the edge's Worker failing most of its requests", failing),
  counting,
  // Mutants: each must break an invariant.
  machine("mutant: it fires at the first report", (was, { now, failed }) => {
    if (failed === null || now - failed >= FAILING_HOLD) return { kept: null, send: was?.fired ? "edge_failing_resolved" : null };
    return was?.fired ? { kept: was, send: null } : { kept: { since: failed, fired: true }, send: "edge_failing" };
  }, true),
  machine("mutant: it never resolves", (was, seen) => {
    const next = failing(was, seen);
    return next.send === "edge_failing_resolved" ? { kept: was, send: null } : next;
  }, true),
  machine("mutant: it fires again each look", (was, seen) => {
    const next = failing(was, seen);
    return was?.fired && next.kept ? { kept: { ...next.kept, fired: false }, send: null } : next;
  }, true),
];
