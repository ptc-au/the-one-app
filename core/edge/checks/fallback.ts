// When the network's fallback server runs, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/fallback.ts`.
//
// It runs the real step (`fallback/decide.ts`) as its Durable Object does (`fallback/worker.ts`), each time it looks,
// against the network's one other server, which may crash or lose its power, restart onto an update and be back, or
// come back; callers, whose call the edge holds while no server takes it, which tells `Presence` it found none
// (`origin.ts`); a person's alarm set for later; and time, which passes a look at a time, or the longer spans the
// fallback waits for at once (`IDLE`, `COVERED`, `WAKE`), with a look at the end of each. A container that's started
// answers by its next look, within `HOLD` (`origin.ts`) of a call it was started for.
//
// Invariants: it starts only while no other server is ready or restarting onto an update, so a release doesn't start
// it; a call that found no server, while none is restarting, has it running by the next look, so the edge's hold
// covers it; an alarm that's due while every server is off has it running by the next look; and it stops only once it
// has taken no call for `IDLE`, with no alarm due within it, or once another has been ready for `COVERED`.
import type { Machine } from "../../../tooling/explore/states.ts";
import { COVERED, decide, HOLD, IDLE, LOOK, WAKE, type Kept } from "../fallback/decide.ts";

type Server = "ready" | "restarting" | "off";
type State = {
  now: number;
  server: Server;
  running: boolean;
  kept: Kept;
  /** When a call last found no server, as `Presence` keeps it. */
  unserved: number | null;
  /** When the fallback last took a call. */
  called: number | null;
  alarm: number | null;
  /** How many more things the environment does, and how many more times time passes, which bound the search. */
  left: number;
  ticks: number;
};

const AFTER = [LOOK * 3, IDLE * 2];

function machine(name: string, step: typeof decide, breaks = false): Machine<State> {
  /** Its Durable Object looks, as it does every `LOOK`. */
  const look = (state: State): State => {
    const { act, kept } = step(
      {
        now: state.now,
        running: state.running,
        ready: state.server === "ready",
        restarting: state.server === "restarting",
        unserved: state.unserved,
        called: state.called,
        alarms: state.alarm === null ? [] : [state.alarm],
      },
      state.kept,
    );
    return { ...state, kept, running: act === "start" ? true : act === "stop" ? false : state.running };
  };
  const passes = (state: State, by: number) => look({ ...state, now: state.now + by });
  return {
    name,
    breaks,
    init: [
      { now: WAKE, server: "ready", running: false, kept: { started: null, covered: null, slept: null }, unserved: null, called: null, alarm: null, left: 4, ticks: 7 },
      { now: WAKE, server: "off", running: false, kept: { started: null, covered: null, slept: 0 }, unserved: null, called: null, alarm: null, left: 4, ticks: 7 },
    ],
    moves: (state) => {
      const moves: [string, State][] = [];
      const env = (label: string, after: Partial<State>) => state.left > 0 && moves.push([label, { ...state, ...after, left: state.left - 1 }]);
      // A call reaches whichever server is on, or finds none and is held.
      if (state.server === "ready") env("the server takes a call", {});
      if (state.running) env("the fallback takes a call", { called: state.now });
      if (state.server !== "ready" && !state.running) env("a call finds no server", { unserved: state.now });
      if (state.server === "ready") {
        env("the server crashes", { server: "off" });
        env("the server restarts onto an update", { server: "restarting" });
      }
      if (state.server === "restarting") {
        env("the server is back on its update", { server: "ready" });
        env("the server's update doesn't start, and it stays off", { server: "off" });
      }
      if (state.server === "off") env("the server comes back", { server: "ready" });
      for (const after of AFTER) if (state.alarm === null) env(`an alarm is set for in ${after / 1000} s`, { alarm: state.now + after });
      // Time passes, with a look at the end.
      if (state.ticks > 0) for (const by of [LOOK, IDLE / 2, IDLE, COVERED, WAKE]) moves.push([`${by / 1000} s pass`, passes({ ...state, ticks: state.ticks - 1 }, by)]);
      return moves;
    },
    // Times as how long ago they were, where all the step compares them with is at most `WAKE`.
    key: (state) => {
      const ago = (at: number | null) => (at === null ? null : Math.min(state.now - at, WAKE + 1));
      const kept = { started: ago(state.kept.started), covered: ago(state.kept.covered), slept: ago(state.kept.slept) };
      return JSON.stringify({ ...state, now: 0, kept, unserved: ago(state.unserved), called: ago(state.called), alarm: state.alarm === null ? null : Math.max(state.alarm - state.now, -WAKE - 1) });
    },
    always: (before, label, after) => {
      const looked = after.now > before.now;
      const blip = before.server !== "off";
      if (!before.running && after.running && blip) return `${label}: it started while the other server was ${before.server}`;
      // What came while it was running, it ran for.
      if (looked && !before.running && !after.running && after.server === "off") {
        const unserved = after.unserved;
        if (unserved !== null && after.now - unserved < HOLD && unserved > (before.kept.slept ?? 0)) return `${label}: a call held since ${unserved} found no server, and it isn't running at ${after.now}`;
        if (after.alarm !== null && after.alarm <= after.now && after.alarm > (before.kept.slept ?? 0)) return `${label}: an alarm due at ${after.alarm} has no server to run it at ${after.now}`;
      }
      if (before.running && !after.running) {
        const covered = before.server === "ready" && before.kept.covered !== null && after.now - before.kept.covered >= COVERED;
        const idle = after.now - Math.max(before.called ?? 0, before.kept.started ?? after.now) >= IDLE;
        const soon = after.alarm !== null && after.alarm > after.now && after.alarm - after.now < IDLE;
        if (!covered && (!idle || soon)) return `${label}: it stopped at ${after.now}, having last taken a call at ${before.called}${soon ? `, with an alarm due at ${after.alarm}` : ""}`;
      }
      return null;
    },
  };
}

export const machines: Machine<State>[] = [
  machine("the network's fallback server, run while it's used", decide),
  // Mutants: each must break an invariant.
  machine("mutant: it starts whenever no server is ready, as one restarting onto an update isn't", (seen, kept) => decide({ ...seen, restarting: false }, kept), true),
  machine("mutant: it waits 30 s with no server before a call starts it", (seen, kept) => decide({ ...seen, unserved: seen.unserved !== null && seen.now - seen.unserved >= 30_000 ? seen.unserved : null }, kept), true),
  machine("mutant: it stops once it has run for 5 min, whatever it was asked", (seen, kept) => decide({ ...seen, called: null }, kept), true),
  machine("mutant: alarms don't wake it", (seen, kept) => decide({ ...seen, alarms: [] }, kept), true),
];
