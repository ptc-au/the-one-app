// When the network's fallback server runs, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/fallback.ts`.
//
// It runs the real step (`fallback/decide.ts`) as its Durable Object does (`fallback/worker.ts`), each time it looks,
// against the network's one other server, which may crash, restart onto an update and be back, or come back, or go
// without a word (its power or its network), which `Presence` notices only later, or whose network comes back; callers,
// whose call the edge holds while no server takes it, trying again, which tells `Presence` each time it found none
// (`origin.ts`); a person's alarm set for later; and time, which passes a look at a time, or the longer spans the
// fallback waits for at once (`BLIP`, `IDLE`, `WAKE`), with a look at the end of each. A container that's started
// answers by its next look, within `HOLD` (`origin.ts`) of a call it was started for. The fallback steps aside while
// the server is ready as `Presence` has it, and back once it isn't (`OneCore.Servers.Aside`), as it looks, by `ASIDE`,
// or sooner as it hears the server came or went; aside, it takes no call.
//
// Invariants: it starts only while no other server is ready or restarting onto an update, so a release doesn't start
// it, nor a blip of a server's network shorter than `BLIP`; a call that found no server, while none is restarting, has
// it running by the next look, so the edge's hold covers it, and by the look after `BLIP` where the server went without
// a word; an alarm that's due while every server is off has it running by the next look; it stops only once it
// has taken no call for `IDLE`, with no alarm due within it that no other server is ready for; and once it has
// stepped aside for a server that's ready, it has stopped by the first look `IDLE` after its last call.
import type { Machine } from "../../../tooling/explore/states.ts";
import { BLIP, decide, HOLD, IDLE, LOOK, WAKE, type Kept, type Unserved } from "../fallback/decide.ts";

/** `gone`: it went without a word, so it takes no call, but `Presence` has it as ready still. */
type Server = "ready" | "restarting" | "gone" | "off";
type State = {
  now: number;
  server: Server;
  running: boolean;
  /** Whether the fallback has stepped aside. */
  aside: boolean;
  kept: Kept;
  /** When calls began to find no server, and when one last did, as `Presence` keeps it. */
  unserved: Unserved | null;
  /** When the fallback last took a call. */
  called: number | null;
  alarm: number | null;
  /** When the server went without a word. */
  went: number | null;
  /** How many more things the environment does, and how many more times time passes, which bound the search. */
  left: number;
  ticks: number;
};

const AFTER = [LOOK * 3, IDLE * 2];
/** As `Presence` has it: how long after a call found no server another that does is the same span of it. */
const STILL = 1_000;
/** How long `Presence` takes to notice a server that went without a word: it says nothing for 45 s, and it looks every 15 s. */
const NOTICED = 60_000;
/** How often the fallback looks whether to step aside (`OneCore.Servers.Aside`'s `@every`). */
const ASIDE = 15_000;

/** Whether `Presence` has the server as ready. */
const said = (state: State) => state.server === "ready" || state.server === "gone";
/** Whether a call is taken: by the server, or the fallback. */
const serving = (state: State) => state.server === "ready" || (state.running && !state.aside);

function machine(name: string, step: typeof decide, breaks = false): Machine<State> {
  /** Its Durable Object looks, as it does every `LOOK`. */
  const look = (state: State): State => {
    const { act, kept } = step(
      {
        now: state.now,
        running: state.running,
        ready: said(state),
        restarting: state.server === "restarting",
        unserved: state.unserved,
        called: state.called,
        alarms: state.alarm === null ? [] : [state.alarm],
      },
      state.kept,
    );
    const running = act === "start" ? true : act === "stop" ? false : state.running;
    return { ...state, kept, running, aside: running && state.aside };
  };
  // A call held for a server tries again as time passes, every 250 ms, until one takes it or its time is up.
  const passes = (state: State, by: number) => {
    const now = state.now + by;
    const { unserved } = state;
    const held = unserved !== null && state.now - unserved.at < STILL && !serving(state) && state.now - unserved.since < HOLD;
    // `Presence` notices a server that went without a word by `NOTICED`.
    const noticed = state.went !== null && now - state.went >= NOTICED;
    const server = noticed ? "off" : state.server;
    // The fallback looks whether to step aside within `ASIDE`.
    const aside = by >= ASIDE ? state.running && (server === "ready" || server === "gone") : state.aside;
    return look({ ...state, now, server, aside, went: noticed ? null : state.went, unserved: held ? { ...unserved, at: Math.min(now, unserved.since + HOLD) } : unserved });
  };
  return {
    name,
    breaks,
    init: [
      { now: WAKE, server: "ready", running: false, aside: false, kept: { started: null, slept: null }, unserved: null, called: null, alarm: null, went: null, left: 4, ticks: 6 },
      { now: WAKE, server: "off", running: false, aside: false, kept: { started: null, slept: 0 }, unserved: null, called: null, alarm: null, went: null, left: 4, ticks: 6 },
    ],
    moves: (state) => {
      const moves: [string, State][] = [];
      const env = (label: string, after: Partial<State>) => state.left > 0 && moves.push([label, { ...state, ...after, left: state.left - 1 }]);
      // A call reaches whichever server is on, or finds none and is held.
      if (state.server === "ready") env("the server takes a call", {});
      if (state.running && !state.aside) env("the fallback takes a call", { called: state.now });
      // It hears the server came or went, and looks.
      if (state.running && state.aside !== said(state)) env(said(state) ? "the fallback steps aside" : "the fallback steps back", { aside: said(state) });
      if (!serving(state)) {
        const { unserved, now } = state;
        env("a call finds no server", { unserved: { since: unserved !== null && now - unserved.at < STILL ? unserved.since : now, at: now } });
      }
      if (state.server === "ready") {
        env("the server crashes", { server: "off" });
        env("the server goes without a word", { server: "gone", went: state.now });
        env("the server restarts onto an update", { server: "restarting" });
      }
      if (state.server === "gone") {
        env("its network comes back", { server: "ready", went: null });
        env("Presence notices it's gone", { server: "off", went: null });
      }
      if (state.server === "restarting") {
        env("the server is back on its update", { server: "ready" });
        env("the server's update doesn't start, and it stays off", { server: "off" });
      }
      if (state.server === "off") env("the server comes back", { server: "ready" });
      for (const after of AFTER) if (state.alarm === null) env(`an alarm is set for in ${after / 1000} s`, { alarm: state.now + after });
      // Time passes, with a look at the end.
      if (state.ticks > 0) for (const by of [LOOK, BLIP, IDLE / 2, IDLE, WAKE]) moves.push([`${by / 1000} s pass`, passes({ ...state, ticks: state.ticks - 1 }, by)]);
      return moves;
    },
    // Times as how long ago they were, where all the step compares them with is at most `WAKE`.
    key: (state) => {
      const ago = (at: number | null) => (at === null ? null : Math.min(state.now - at, WAKE + 1));
      const kept = { started: ago(state.kept.started), slept: ago(state.kept.slept) };
      const unserved = state.unserved && { since: ago(state.unserved.since), at: ago(state.unserved.at) };
      return JSON.stringify({ ...state, now: 0, kept, unserved, went: ago(state.went), called: ago(state.called), alarm: state.alarm === null ? null : Math.max(state.alarm - state.now, -WAKE - 1) });
    },
    always: (before, label, after) => {
      const looked = after.now > before.now;
      const { unserved } = after;
      // Calls find no server still, and have for `BLIP`.
      const ongoing = unserved !== null && after.now - unserved.at < LOOK;
      const long = ongoing && unserved.at - unserved.since >= BLIP;
      if (!before.running && after.running) {
        // As its look saw the server.
        if (after.server === "ready" || after.server === "restarting") return `${label}: it started while the other server was ${after.server}`;
        if (after.server === "gone" && !long) return `${label}: it started for a blip shorter than ${BLIP} ms`;
      }
      if (looked && !after.running && after.server === "gone" && long) return `${label}: calls found no server from ${unserved.since} to ${unserved.at}, and it isn't running`;
      // What came while it was running, it ran for.
      if (looked && !before.running && !after.running && after.server === "off") {
        if (unserved !== null && after.now - unserved.at < HOLD && unserved.at > (before.kept.slept ?? 0)) return `${label}: a call held since ${unserved.at} found no server, and it isn't running at ${after.now}`;
        if (after.alarm !== null && after.alarm <= after.now && after.alarm > (before.kept.slept ?? 0)) return `${label}: an alarm due at ${after.alarm} has no server to run it at ${after.now}`;
      }
      if (before.running && !after.running) {
        const idle = after.now - Math.max(before.called ?? 0, before.kept.started ?? after.now) >= IDLE;
        const soon = !said(after) && after.alarm !== null && after.alarm > after.now && after.alarm - after.now < IDLE;
        if (!idle || soon) return `${label}: it stopped at ${after.now}, having last taken a call at ${before.called}${soon ? `, with an alarm due at ${after.alarm}` : ""}`;
      }
      // Aside for a server that's ready, it takes no call, and the same rule stops it.
      if (looked && after.running && after.aside && after.server === "ready" && after.now - Math.max(after.called ?? 0, after.kept.started ?? after.now) >= IDLE)
        return `${label}: it still runs at ${after.now}, aside while the server is ready, having last taken a call at ${after.called}`;
      return null;
    },
  };
}

export const machines: Machine<State>[] = [
  machine("the network's fallback server, run while it's used", decide),
  // Mutants: each must break an invariant.
  machine("mutant: it starts whenever no server is ready, as one restarting onto an update isn't", (seen, kept) => decide({ ...seen, restarting: false }, kept), true),
  machine("mutant: it waits 30 s with no server before a call starts it", (seen, kept) => decide({ ...seen, unserved: seen.unserved !== null && seen.now - seen.unserved.since >= 30_000 ? seen.unserved : null }, kept), true),
  machine("mutant: it stops once it has run for 5 min, whatever it was asked", (seen, kept) => decide({ ...seen, called: null }, kept), true),
  machine("mutant: alarms don't wake it", (seen, kept) => decide({ ...seen, alarms: [] }, kept), true),
  machine("mutant: calls that find no server don't tell it one that's ready is gone", (seen, kept) => decide({ ...seen, unserved: seen.ready ? null : seen.unserved }, kept), true),
  machine("mutant: one call that finds no server tells it one that's ready is gone", (seen, kept) => decide({ ...seen, unserved: seen.unserved && { ...seen.unserved, since: seen.unserved.at - BLIP } }, kept), true),
  machine("mutant: an alarm the server that's ready runs keeps it running", (seen, kept) => decide(seen.running ? { ...seen, ready: false } : seen, kept), true),
];
