// Which server runs the network's relay, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/relay.ts`.
//
// It runs the real choice (`relay/holder.ts`) as `Presence` makes it (`relay/presence.ts`): each time a server says
// what it is, the edge names the relay's server, which the server takes from the answer and runs the relay or stops it
// (`core/runtime/src/serve/tunnel.rs`'s `relay`). Two network servers and a person's computer, which is on the network's list of servers but not
// one of its own, each of which may say what it is, stall (alive, saying nothing, as one whose liveness check fails
// does, still running what it ran), die (its relay with it), be taken for gone by the edge once it's said nothing for
// 45 s, and come back; or stop for good, saying so first, as `one serve run` does as its machine stops it. Each says what it is a few times at most; then 45 s pass, so the edge takes one that's dead for
// gone, and each that's alive says what it is once more, as one does every 15 s.
//
// Invariants: the relay's server is always one of the network's own; it's another only once the one before isn't
// here or said it's stopping for good, so whoever is connected stays while it can; it isn't one that said it's stopping
// for good once another of the network's own has said what it is; and once every server that's alive has said what it
// is again, exactly one runs the relay where one of the network's own is alive, and it's the one the edge names.
import type { Machine } from "../../../tooling/explore/states.ts";
import { holder } from "../relay/holder.ts";

const SERVERS = ["a", "b", "laptop"] as const;
type Server = (typeof SERVERS)[number];
const OWN: string[] = ["a", "b"];
/** How many times each says what it is, besides at the end. */
const SAYS = 2;

type Of = { alive: boolean; stalled: boolean; here: boolean; runs: boolean; says: number; died: boolean; leaving: boolean };
type State = { named: string | null; of: Record<Server, Of>; ending: boolean };

const set = (state: State, server: Server, change: Partial<Of>, more: Partial<State> = {}): State => ({ ...state, ...more, of: { ...state.of, [server]: { ...state.of[server], ...change } } });

/** `server` says what it is, and runs the relay or stops it as the edge's answer names. */
function says(state: State, server: Server, choose: typeof holder): State {
  const here = (key: string) => (key === server ? true : state.of[key as Server].here);
  // As `Presence.relay` has it: one whose last word was that it's stopping for good isn't one to run the relay.
  const own = OWN.filter((key) => key === server || !state.of[key as Server].leaving);
  const named = choose(state.named, server, here, own) ?? state.named;
  const answer = choose(state.named, server, here, own);
  return set(state, server, { here: true, leaving: false, runs: answer === server, says: state.of[server].says - (state.ending ? 0 : 1) }, { named });
}

function machine(name: string, choose: typeof holder, breaks = false): Machine<State> {
  const first: Of = { alive: true, stalled: false, here: false, runs: false, says: SAYS, died: false, leaving: false };
  return {
    name,
    breaks,
    init: [{ named: null, of: { a: first, b: first, laptop: first }, ending: false }],
    moves: (state) => {
      const moves: [string, State][] = [];
      for (const server of SERVERS) {
        const it = state.of[server];
        if (state.ending) {
          // At the end each alive server says what it is once more, and one stalled has passed its check again.
          if (it.alive && it.says >= 0) moves.push([`${server} says what it is, at the end`, set(says(state, server, choose), server, { says: -1, stalled: false })]);
          continue;
        }
        if (it.alive && !it.stalled && it.says > 0) moves.push([`${server} says what it is`, says(state, server, choose)]);
        if (it.alive && !it.stalled) moves.push([`${server} stalls`, set(state, server, { stalled: true })]);
        if (it.alive && it.stalled) moves.push([`${server} passes its liveness check again`, set(state, server, { stalled: false })]);
        if (it.alive && !it.died) moves.push([`${server} dies`, set(state, server, { alive: false, stalled: false, runs: false, died: true })]);
        if (!it.alive) moves.push([`${server} comes back`, set(state, server, { alive: true })]);
        // It says it's stopping for good, and its relay stops with it; the edge names no relay for it, as it answers
        // what it said, and the edge's word for it is that it's stopping till it says what it is again.
        if (it.alive && !it.stalled && !it.died)
          moves.push([`${server} stops for good, saying so`, set(state, server, { alive: false, runs: false, died: true, leaving: true })]);
        if (it.here && (!it.alive || it.stalled)) moves.push([`the edge takes ${server} for gone`, set(state, server, { here: false })]);
      }
      // At the end, 45 s pass, so the edge takes every server that's dead for gone, and each alive says what it is.
      if (!state.ending) {
        const passed = SERVERS.reduce((after, server) => (state.of[server].alive ? after : set(after, server, { here: false })), state);
        moves.push(["45 s pass, and every server says what it is once more", { ...passed, ending: true }]);
      }
      return moves;
    },
    always: (before, label, after) => {
      if (after.named !== null && !OWN.includes(after.named)) return `${label}: the edge named ${after.named}, which isn't one of the network's own, to run the relay`;
      if (before.named !== null && after.named !== before.named && before.of[before.named as Server].here && !before.of[before.named as Server].leaving)
        return `${label}: the relay moved from ${before.named}, which was here, to ${after.named}, so whoever was connected to it was cut off`;
      const sayer = OWN.find((server) => label.startsWith(`${server} says what it is`));
      if (sayer && after.named !== null && after.of[after.named as Server].leaving)
        return `${label}: the relay stayed with ${after.named}, which said it's stopping for good, so nobody could reach a server through it`;
      return null;
    },
    end: (state) => {
      if (!state.ending) return null;
      const alive = SERVERS.filter((server) => state.of[server].alive);
      if (alive.some((server) => state.of[server].says >= 0)) return null;
      const running = alive.filter((server) => state.of[server].runs);
      const wanted = alive.some((server) => OWN.includes(server)) ? 1 : 0;
      if (running.length !== wanted) return `once every alive server said what it is, ${running.length} ran the relay (${running.join(", ") || "none"}), not ${wanted}`;
      if (wanted && running[0] !== state.named) return `${running[0]} ran the relay where the edge named ${state.named}`;
      return null;
    },
  };
}

export const machines: Machine<State>[] = [
  machine("the network's relay, as the edge names its server", holder),
  // Mutants: each must break an invariant.
  machine("mutant: the last of the network's servers to say what it is runs the relay", (was, key, _here, own) => (own.includes(key) ? key : was), true),
  machine("mutant: the relay stays with its server once it's gone", (was, key, _here, own) => (was !== null ? was : own.includes(key) ? key : null), true),
  machine("mutant: whoever says what it is first runs the relay, one of the network's own or not", (was, key, here) => (was !== null && here(was) ? was : key), true),
  machine("mutant: one stopping for good keeps the relay till the edge takes it for gone", (was, key, here) => holder(was, key, here, OWN), true),
];
