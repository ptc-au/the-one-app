// No two servers run writes at once, as the network's active server moves, in every interleaving:
// `bun tooling/explore/states.ts core/edge/checks/keepalive.ts`.
//
// The home server is the network's active one, with its WebSocket open at the edge (`relay/presence.ts`), and the
// Cloudflare server is ready to take over. The home server's network may drop and come back without a word, Cloudflare
// may end the WebSocket (a reset, an idle close) on the edge's side whether or not the home server hears of it, the home
// server may die, stop on purpose, find its keepalive failed or open its WebSocket again, and the edge may look at any
// time, as time passes in steps of a third of `KEEPALIVE`, at which the home server pings and, where its WebSocket is
// open at both ends, is answered.
//
// It runs the edge's real rule for whether a server is here (`relay/holder.ts`'s `here`). The home server's rule is
// `core/runtime/src/serve/writes.rs`'s: it runs writes only while the edge last told it it's active and a pong came
// within `KEEPALIVE`. The Cloudflare server runs writes from the moment the edge makes it active.
//
// Invariant: the home server never runs writes while the Cloudflare server is the active one.
import type { Machine } from "../../../tooling/explore/states.ts";
import { here, KEEPALIVE } from "../relay/holder.ts";

/** How often the home server pings: a third of `KEEPALIVE`, as `presence.rs` does. */
const STEP = KEEPALIVE / 3;
/** How long it runs for. */
const END = 9 * STEP;
/** How many things of each kind happen at most. */
const DOES = 2;

type Home = { alive: boolean; open: boolean; pong: number; active: boolean };
type Edge = { open: boolean; closed: number | undefined; active: "home" | "cloudflare" };
type State = { now: number; up: boolean; home: Home; edge: Edge; does: number };

type Here = typeof here;

/** Whether the home server runs writes, as `writes.rs` has it. */
const writes = (state: State, deadline: boolean) =>
  state.home.alive && state.home.active && state.home.open && (!deadline || state.now - state.home.pong < KEEPALIVE);

/** What the edge tells the home server where its WebSocket is open at both ends. */
const told = (state: State): State =>
  state.up && state.home.open && state.edge.open ? { ...state, home: { ...state.home, active: state.edge.active === "home" } } : state;

function machine(name: string, isHere: Here, deadline: boolean, breaks = false): Machine<State> {
  return {
    name,
    breaks,
    init: [{ now: 0, up: true, home: { alive: true, open: true, pong: 0, active: true }, edge: { open: true, closed: undefined, active: "home" }, does: DOES * 4 }],
    moves: (s) => {
      const moves: [string, State][] = [];
      const did = (state: State): State => ({ ...state, does: state.does - 1 });
      // The edge looks: one not here any more is replaced by the Cloudflare server.
      const present = isHere(s.edge.open, s.edge.closed, undefined, s.now, KEEPALIVE, Infinity);
      if (s.edge.active === "home" && !present) moves.push(["the edge looks and makes the Cloudflare server active", told({ ...s, edge: { ...s.edge, active: "cloudflare" } })]);
      if (s.now < END) {
        const answered = s.up && s.home.alive && s.home.open && s.edge.open;
        moves.push(["time passes, and the home server pings", told({ ...s, now: s.now + STEP, home: { ...s.home, pong: answered ? s.now + STEP : s.home.pong } })]);
      }
      if (s.does === 0) return moves;
      if (s.up) moves.push(["the home server's network drops without a word", did({ ...s, up: false })]);
      else moves.push(["the home server's network comes back", did(told({ ...s, up: true }))]);
      if (s.edge.open)
        moves.push(["Cloudflare ends the WebSocket at the edge", did({ ...s, edge: { ...s.edge, open: false, closed: s.now }, home: { ...s.home, open: s.up ? false : s.home.open } })]);
      if (s.home.alive) {
        const reaches = s.up && s.edge.open;
        moves.push(["the home server dies", did({ ...s, home: { ...s.home, alive: false, open: false }, edge: reaches ? { ...s.edge, open: false, closed: s.now } : s.edge })]);
        // It stops writing, then closes saying it's stopping, which the edge hears only where its network is up.
        moves.push(["the home server stops", did({ ...s, home: { ...s.home, alive: false, open: false, active: false }, edge: reaches ? { ...s.edge, open: false, closed: undefined } : s.edge })]);
      }
      if (s.home.alive && s.home.open && s.now - s.home.pong >= KEEPALIVE) {
        const reaches = s.up && s.edge.open;
        moves.push(["the home server's keepalive fails and it closes", did({ ...s, home: { ...s.home, open: false }, edge: reaches ? { ...s.edge, open: false, closed: s.now } : s.edge })]);
      }
      if (s.home.alive && !s.home.open && s.up)
        moves.push(["the home server opens its WebSocket again", did(told({ ...s, home: { ...s.home, open: true, pong: s.now }, edge: { ...s.edge, open: true, closed: undefined } }))]);
      return moves;
    },
    always: (_before, label, after) =>
      writes(after, deadline) && after.edge.active === "cloudflare" ? `${label}: at ${after.now} ms the home server runs writes while the Cloudflare server is active` : null,
    end: () => null,
  };
}

export const machines: Machine<State>[] = [
  machine("no two servers run writes as the active one moves", here, true),
  // Mutants: each must break the invariant.
  machine("mutant: a WebSocket that ended is gone at once", (open, _closed, heard, now, keepalive, silent) => here(open, undefined, heard, now, keepalive, silent), true, true),
  machine("mutant: the home server writes while its WebSocket seems open", here, false, true),
];
