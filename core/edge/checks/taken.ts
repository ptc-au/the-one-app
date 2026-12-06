// The alert for the network's telemetry not being taken (`relay/outage.ts`, `taken`), in every interleaving of telemetry
// waiting in the bucket, a server taking it, a server being ready or not, and time passing, with `Presence` looking
// every `TAKING` (5 minutes, `taking`).
//
// Invariants: it fires only with a server ready, the oldest telemetry waiting `UNTAKEN` or more, and that so for
// `CATCHING_UP` at the looks; only once for such a run; it resolves once, and only what fired; and with a server ready
// and nothing waiting that long, it isn't firing. With no server ready it decides nothing.
import type { Machine } from "../../../tooling/explore/states.ts";
import { CATCHING_UP, UNTAKEN, taken, type Outage } from "../relay/outage.ts";

const MINUTE = 60_000;
const TAKING = 5 * MINUTE;
const START = 1_000_000_000;

type State = {
  now: number;
  /** When the oldest telemetry waiting was made, or null for none. */
  oldest: number | null;
  served: boolean;
  outage: Outage | null;
  firing: boolean;
  sent: "telemetry_untaken" | "telemetry_untaken_resolved" | null;
  /** Since when a server has been ready with that much waiting, at every look: the invariants' own count. */
  run: number | null;
  ticks: number;
};

function machine(name: string, step: typeof taken, breaks = false): Machine<State> {
  const look = (state: State): State => {
    const waiting = state.oldest === null ? null : state.now - state.oldest;
    const { kept, send } = step(state.outage, { now: state.now, waiting, served: state.served });
    const late = state.served && waiting !== null && waiting >= UNTAKEN;
    const run = !state.served ? state.run : late ? (state.run ?? state.now) : null;
    return { ...state, outage: kept, sent: send, firing: send === "telemetry_untaken" ? true : send === "telemetry_untaken_resolved" ? false : state.firing, run };
  };
  return {
    name,
    breaks,
    init: [{ now: START, oldest: null, served: false, outage: null, firing: false, sent: null, run: null, ticks: 14 }],
    moves: (state) => {
      if (state.ticks === 0) return [];
      const tick = { ticks: state.ticks - 1 };
      const moves: [string, State][] = [["five minutes pass", look({ ...state, ...tick, now: state.now + TAKING })]];
      if (state.oldest === null) moves.push(["telemetry is made", look({ ...state, ...tick, oldest: state.now })]);
      else moves.push(["a server takes what waits", look({ ...state, ...tick, oldest: null })]);
      moves.push([state.served ? "no server is ready" : "a server is ready", look({ ...state, ...tick, served: !state.served })]);
      return moves;
    },
    always: (before, label, after) => {
      if (after.sent === "telemetry_untaken") {
        if (before.firing) return `${label}: it fired again, having fired already`;
        if (!after.served) return `${label}: it fired with no server ready`;
        if (after.run === null || after.now - after.run < CATCHING_UP) return `${label}: it fired with a server ready and that much waiting for ${after.run === null ? "no time" : (after.now - after.run) / MINUTE + " min"}, short of ${CATCHING_UP / MINUTE}`;
      }
      if (after.sent === "telemetry_untaken_resolved") {
        if (!before.firing) return `${label}: it resolved what never fired`;
        if (!after.served) return `${label}: it resolved with no server ready`;
      }
      if (after.firing && after.served && (after.oldest === null || after.now - after.oldest < UNTAKEN)) return `${label}: telemetry is taken and it's still firing`;
      return null;
    },
  };
}

export const machines: Machine<any>[] = [
  machine("the network's telemetry not being taken", taken),
  // Mutants: each must break an invariant.
  machine("mutant: it fires with no server ready", (was, { now, waiting }) => {
    if (waiting === null || waiting < UNTAKEN) return { kept: null, send: was?.fired ? "telemetry_untaken_resolved" : null };
    return was?.fired ? { kept: was, send: null } : { kept: { since: now, fired: true }, send: "telemetry_untaken" };
  }, true),
  machine("mutant: it never resolves", (was, seen) => {
    const next = taken(was, seen);
    return next.send === "telemetry_untaken_resolved" ? { kept: was, send: null } : next;
  }, true),
  machine("mutant: it fires again each look", (was, seen) => {
    const next = taken(was, seen);
    return was?.fired && next.kept ? { kept: { ...next.kept, fired: false }, send: null } : next;
  }, true),
];
