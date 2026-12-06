// Which server is the network's active one, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/active.ts`.
//
// It runs the real choice (`relay/holder.ts`'s `active`) as `Presence.active` makes it, each time the edge looks: a
// home server and the network's Cloudflare server, each of which may become ready, step aside (the Cloudflare server, once
// the home server is ready, `core/runtime/src/serve/presence.rs`'s `look_others`), restart onto an update by the same key (taken for restarting for
// a while, then for stopped), stop, or die, and come back, with the edge looking between any two of those. Each does
// a few things at most; then everything settles and the edge looks once more.
//
// Invariants: an epoch names one server at most, ever, and goes up each time the active server changes, so a server
// that hears a newer epoch than the one it was active in knows it isn't any more, and what it writes under the old one
// is fenced; it's always one of the network's own servers that's ready or restarting by the same key as it's chosen;
// it doesn't move from one that's ready or restarting by the same key, so what it holds moves only when it has to;
// and once it settles with a server ready, the active server is a ready one.
import type { Machine } from "../../../tooling/explore/states.ts";
import { active, type Active } from "../relay/holder.ts";

const SERVERS = ["home", "cloudflare"] as const;
type Server = (typeof SERVERS)[number];
/** How many things each server does, besides settling at the end. */
const DOES = 3;

type Is = "ready" | "aside" | "restarting" | "stopped";
type State = { active: Active; is: Record<Server, Is>; does: Record<Server, number>; named: Record<number, string | null>; ending: boolean };

/** The edge looks, as `Presence.active` does. */
function look(state: State, choose: typeof active): State {
  const { key } = state.active;
  const stays = key !== null && (state.is[key as Server] === "ready" || state.is[key as Server] === "restarting");
  const now = choose(state.active, stays, SERVERS.filter((server) => state.is[server] === "ready"));
  return { ...state, active: now, named: { ...state.named, [now.epoch]: state.named[now.epoch] === undefined ? now.key : state.named[now.epoch] } };
}

function machine(name: string, choose: typeof active, breaks = false): Machine<State> {
  return {
    name,
    breaks,
    init: [{ active: { key: null, epoch: 0 }, is: { home: "stopped", cloudflare: "stopped" }, does: { home: DOES, cloudflare: DOES }, named: { 0: null }, ending: false }],
    moves: (state) => {
      const looked = look(state, choose);
      // Settled, the edge looks till nothing changes, which is where the run ends.
      if (state.ending) return JSON.stringify(looked) === JSON.stringify(state) ? [] : [["the edge looks", looked]];
      const moves: [string, State][] = [["the edge looks", looked]];
      for (const server of SERVERS) {
        if (state.does[server] === 0) continue;
        const to = (is: Is): State => {
          // The Cloudflare server steps aside while the home server is ready, and back in as it isn't.
          const cloudflare = server === "home" && state.is.cloudflare !== "stopped" ? (is === "ready" ? "aside" : "ready") : state.is.cloudflare;
          return { ...state, is: { ...state.is, [server]: is, ...(server === "home" && { cloudflare }) }, does: { ...state.does, [server]: state.does[server] - 1 } };
        };
        const is = state.is[server];
        if (is === "stopped") moves.push([`${server} starts and is ready`, to(server === "cloudflare" && state.is.home === "ready" ? "aside" : "ready")]);
        if (is === "ready" || is === "aside") moves.push([`${server} restarts onto an update`, to("restarting")]);
        if (is === "restarting") moves.push([`${server} is back on its update`, to(server === "cloudflare" && state.is.home === "ready" ? "aside" : "ready")]);
        if (is === "restarting") moves.push([`${server} hasn't come back, and is taken for stopped`, to("stopped")]);
        if (is !== "stopped") moves.push([`${server} stops or dies`, to("stopped")]);
      }
      // Everything settles: a server restarting is back, and the edge looks once more.
      const settled = SERVERS.reduce((after, server) => (after.is[server] === "restarting" ? { ...after, is: { ...after.is, [server]: "ready" as Is } } : after), state);
      const cloudflare: Is = settled.is.home === "ready" && settled.is.cloudflare !== "stopped" ? "aside" : settled.is.cloudflare;
      moves.push(["everything settles", { ...settled, is: { ...settled.is, cloudflare }, ending: true }]);
      return moves;
    },
    always: (before, label, after) => {
      const [was, now] = [before.active, after.active];
      if (now.epoch < was.epoch) return `${label}: the epoch went back from ${was.epoch} to ${now.epoch}`;
      if (now.key !== was.key && now.epoch === was.epoch) return `${label}: the active server moved from ${was.key} to ${now.key} in the same epoch ${now.epoch}, so ${was.key} can't tell it's not active any more`;
      if (after.named[now.epoch] !== now.key) return `${label}: epoch ${now.epoch} named ${after.named[now.epoch]} and then ${now.key}`;
      if (now.key !== was.key && now.key !== null && before.is[now.key as Server] !== "ready")
        return `${label}: ${now.key} became the active server while it was ${before.is[now.key as Server]}`;
      if (label === "the edge looks" && now.key !== was.key && was.key !== null && ["ready", "restarting"].includes(before.is[was.key as Server]))
        return `${label}: the active server moved from ${was.key}, which was ${before.is[was.key as Server]}, so everything it held moved for nothing`;
      return null;
    },
    end: (state) => {
      if (!state.ending) return null;
      const ready = SERVERS.filter((server) => state.is[server] === "ready");
      if (ready.length && (state.active.key === null || !ready.includes(state.active.key as Server)))
        return `settled with ${ready.join(", ")} ready, the active server is ${state.active.key ?? "none"}`;
      return null;
    },
  };
}

export const machines: Machine<State>[] = [
  machine("the network's active server, as the edge names it", active),
  // Mutants: each must break an invariant.
  machine("mutant: the active server moves without a new epoch", (was, stays, ready) => (was.key !== null && stays ? was : { key: ready[0] ?? null, epoch: was.epoch }), true),
  machine("mutant: the first ready server is always the active one", (was, _stays, ready) => ((ready[0] ?? null) === was.key ? was : { key: ready[0] ?? null, epoch: was.epoch + 1 }), true),
  machine("mutant: the active server stays once it's gone", (was, _stays, ready) => (was.key !== null ? was : active(was, false, ready)), true),
  machine("mutant: one restarting onto an update loses it", (was, stays, ready) => active(was, stays && ready.includes(was.key ?? ""), ready), true),
];
