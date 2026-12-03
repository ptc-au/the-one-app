// When the network's fallback server runs, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/fallback.ts`.
//
// It runs the real step (`fallback/decide.ts`) as its Durable Object does (`fallback/worker.ts`), each time it looks,
// against the network's one other server, which may crash, restart onto an update and be back, or come back, or go
// without a word (its power or its network), which `Presence` notices only later, or whose network comes back; clients
// making any request the edge passes to the servers (`REQUESTS`), a call of which the edge holds while no server takes
// it, trying again, each telling `Presence` as it finds none (`origin.ts`), and the edge's own notifications; the
// relay's tunnel, run by one server, having none while the relay moves to another; a person's alarm set for later; and time, which passes a look at a time, or the longer spans the
// fallback waits for at once (`BLIP`, `IDLE`, `WAKE`), with a look at the end of each. A container that's started
// answers by its next look, within `HOLD` (`origin.ts`) of a call it was started for. The fallback steps aside while
// the server is ready as `Presence` has it, and back once it isn't (`OneCore.Servers.Aside`), as it looks, by `ASIDE`,
// or sooner as it hears the server came or went; aside, it takes no call.
//
// Invariants: it starts only while no other server is ready or restarting onto an update, so a release doesn't start
// it, nor a blip of a server's network shorter than `BLIP`, nor the relay moving, and only for a client's request, an
// alarm or its timed jobs; any request a client made that found no server, while none is restarting, has it running
// by the next look, so the edge's hold covers it, and by the look after `BLIP` where the server went without
// a word; an alarm that's due while every server is off has it running by the next look; it stops only once it
// has taken no call for `IDLE`, with no alarm due within it that no other server is ready for; and once it has
// stepped aside for a server that's ready, it has stopped by the first look `IDLE` after its last call.
import type { Machine } from "../../../tooling/explore/states.ts";
import { BLIP, decide, HOLD, IDLE, LOOK, REQUESTS, unserved as missed, WAKE, type Kept, type Request, type Unserved } from "../fallback/decide.ts";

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
  /** When a client's request last found no server, whatever it was. */
  asked: number | null;
  /** When the call the edge holds, if any, first found no server. */
  held: number | null;
  /** A request the app tries again every 250 ms, as long as it finds no server, for up to `HOLD`, and since when. */
  retrying: { request: Request; since: number } | null;
  /** Whether the relay's tunnel has a server: none while it moves to another. */
  relay: boolean;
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
/** How long `Presence` takes to notice a server that went without a word: it says nothing for 45 s, and it looks every 15 s. */
const NOTICED = 60_000;
/** How often the fallback looks whether to step aside (`OneCore.Servers.Aside`'s `@every`). */
const ASIDE = 15_000;

/** Whether `Presence` has the server as ready. */
const said = (state: State) => state.server === "ready" || state.server === "gone";
/** Whether a call is taken: by the server, or the fallback. */
const serving = (state: State) => state.server === "ready" || (state.running && !state.aside);
/** Whether `request` finds no server: the relay's have none while it moves, too. */
const none = (state: State, request: Request) => !serving(state) || ((request === "relay" || request === "ping") && !state.relay);
/** How often the app tries a request again. */
const AGAIN = 250;

function machine(name: string, step: typeof decide, unserved: typeof missed = missed, breaks = false): Machine<State> {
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
    const { held } = state;
    const tried = held !== null && state.unserved !== null && !serving(state) && state.now - held < HOLD;
    const at = tried ? Math.min(now, held + HOLD) : null;
    // `Presence` notices a server that went without a word by `NOTICED`.
    const noticed = state.went !== null && now - state.went >= NOTICED;
    const server = noticed ? "off" : state.server;
    // The fallback looks whether to step aside within `ASIDE`.
    const aside = by >= ASIDE ? state.running && (server === "ready" || server === "gone") : state.aside;
    // Each try, 250 ms after the last, finds none as the one before did, so `Presence` keeps one span of them.
    const trying = at === null ? {} : { unserved: { ...state.unserved!, at }, asked: at };
    // The app tries its request again every `AGAIN` meanwhile, each telling `Presence`.
    let again: Partial<State> = {};
    const { retrying } = state;
    if (retrying !== null && none(state, retrying.request)) {
      let told = { unserved: trying.unserved ?? state.unserved, asked: trying.asked ?? state.asked };
      for (let at = state.now + AGAIN; at <= Math.min(now, retrying.since + HOLD); at += AGAIN) told = { unserved: unserved(told.unserved, at, retrying.request), asked: at };
      again = { ...told, retrying: now - retrying.since < HOLD ? retrying : null };
    } else again = { retrying: null };
    return look({ ...state, now, server, aside, went: noticed ? null : state.went, held: tried && now - held! < HOLD ? held : null, ...trying, ...again });
  };
  return {
    name,
    breaks,
    // A mutant that wakes for fewer requests runs on further: one took more than 20 million states.
    most: 40_000_000,
    init: [
      { now: WAKE, server: "ready", running: false, aside: false, kept: { started: null, slept: null }, unserved: null, asked: null, held: null, retrying: null, relay: true, called: null, alarm: null, went: null, left: 4, ticks: 6 },
      { now: WAKE, server: "off", running: false, aside: false, kept: { started: null, slept: 0 }, unserved: null, asked: null, held: null, retrying: null, relay: true, called: null, alarm: null, went: null, left: 4, ticks: 6 },
    ],
    moves: (state) => {
      const moves: [string, State][] = [];
      const env = (label: string, after: Partial<State>) => state.left > 0 && moves.push([label, { ...state, ...after, left: state.left - 1 }]);
      // A call reaches whichever server is on, or finds none and is held.
      if (state.server === "ready") env("the server takes a call", {});
      if (state.running && !state.aside) env("the fallback takes a call", { called: state.now });
      // It hears the server came or went, and looks.
      if (state.running && state.aside !== said(state)) env(said(state) ? "the fallback steps aside" : "the fallback steps back", { aside: said(state) });
      // A client's request finds no server, whichever it is, or the edge's own notification does. The relay's do while
      // its tunnel has none, as it moves.
      for (const request of REQUESTS) {
        if (!none(state, request)) continue;
        const found = { unserved: unserved(state.unserved, state.now, request), ...(request !== "notification" && { asked: state.now }) };
        const held = request === "call" ? { held: state.held !== null && state.now - state.held < HOLD ? state.held : state.now } : {};
        env(`a ${request} finds no server`, { ...found, ...held });
        // The edge holds a call itself; the app tries its other requests again itself.
        if (request !== "call" && request !== "notification" && state.retrying === null) env(`the app tries a ${request} again every ${AGAIN} ms`, { ...found, retrying: { request, since: state.now } });
      }
      if (serving(state) && state.relay) env("the relay moves to another server", { relay: false });
      if (!state.relay) env("the relay's server runs it", { relay: true });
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
      return { ...state, now: 0, kept, unserved, asked: ago(state.asked), held: ago(state.held), retrying: state.retrying && { ...state.retrying, since: ago(state.retrying.since) }, went: ago(state.went), called: ago(state.called), alarm: state.alarm === null ? null : Math.max(state.alarm - state.now, -WAKE - 1) };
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
        const slept = before.kept.slept ?? 0;
        const asked = after.asked !== null && after.asked > slept && after.now - after.asked < HOLD;
        const alarmed = after.alarm !== null && after.alarm > slept && after.alarm <= after.now;
        if (!asked && !alarmed && after.now - slept < WAKE) return `${label}: it started with no request, alarm or timed jobs to start for`;
      }
      if (looked && !after.running && after.server === "gone" && long) return `${label}: calls found no server from ${unserved.since} to ${unserved.at}, and it isn't running`;
      // What came while it was running, it ran for.
      if (looked && !before.running && !after.running && after.server === "off") {
        if (after.asked !== null && after.now - after.asked < HOLD && after.asked > (before.kept.slept ?? 0)) return `${label}: a request at ${after.asked} found no server, and it isn't running at ${after.now}`;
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
  machine("mutant: it starts whenever no server is ready, as one restarting onto an update isn't", (seen, kept) => decide({ ...seen, restarting: false }, kept), missed, true),
  machine("mutant: it waits 30 s with no server before a call starts it", (seen, kept) => decide({ ...seen, unserved: seen.unserved !== null && seen.now - seen.unserved.since >= 30_000 ? seen.unserved : null }, kept), missed, true),
  machine("mutant: it stops once it has run for 5 min, whatever it was asked", (seen, kept) => decide({ ...seen, called: null }, kept), missed, true),
  machine("mutant: alarms don't wake it", (seen, kept) => decide({ ...seen, alarms: [] }, kept), missed, true),
  machine("mutant: calls that find no server don't tell it one that's ready is gone", (seen, kept) => decide({ ...seen, unserved: seen.ready ? null : seen.unserved }, kept), missed, true),
  machine("mutant: one call that finds no server tells it one that's ready is gone", (seen, kept) => decide({ ...seen, unserved: seen.unserved && { ...seen.unserved, since: seen.unserved.at - BLIP } }, kept), missed, true),
  machine("mutant: an alarm the server that's ready runs keeps it running", (seen, kept) => decide(seen.running ? { ...seen, ready: false } : seen, kept), missed, true),
  machine("mutant: only calls wake it, as before 3 Dec, not the app's relay or its probe, nor listening", decide, (was, now, request) => (request === "call" ? missed(was, now, request) : was), true),
  machine("mutant: the relay's requests wake it, but not the app's probe", decide, (was, now, request) => (request === "ping" ? was : missed(was, now, request)), true),
  machine("mutant: the edge's own notification wakes it too", decide, (was, now, request) => missed(was, now, request === "notification" ? "listen" : request), true),
  machine("mutant: every request that finds no server makes a span, as a held call does", decide, (was, now, request) => missed(was, now, request === "notification" ? request : "call"), true),
];
