// No two servers run writes at once, as the network's active server moves, in every interleaving:
// `bun tooling/explore/states.ts core/edge/checks/keepalive.ts`.
//
// The home server is the network's active one, with its WebSocket open at the edge (`relay/presence.ts`), and the
// Cloudflare server is ready to take over. The home server's network may drop and come back without a word, Cloudflare
// may end the WebSocket on the edge's side (an idle close) whether or not the home server hears of it, or reset the
// edge's object, which then knows of no ping it answered; the home server may die, stop on purpose, find its keepalive
// failed or open its WebSocket again, and the edge may look at any time, as time passes in steps of a third of
// `KEEPALIVE`, at which the home server sends `ping` and, where its WebSocket is open at both ends, the edge answers.
//
// It runs the edge's real rule for whether a server is here (`relay/holder.ts`'s `here`). The home server's rule is
// `core/runtime/src/serve/writes.rs`'s: it runs writes only while the edge last told it it's active and a ping it sent
// within `KEEPALIVE` was answered. The Cloudflare server runs writes from the moment the edge makes it active.
//
// Invariant: the home server never runs writes while the Cloudflare server is the active one. And in the end, one the
// edge hasn't answered within `KEEPALIVE` is replaced.
import type { Machine } from "../../../tooling/explore/states.ts";
import { here, KEEPALIVE } from "../relay/holder.ts";

/** How often the home server sends `ping`: a third of `KEEPALIVE`, as `presence.rs` does. */
const STEP = KEEPALIVE / 3;
/** How long it runs for. */
const END = 9 * STEP;
/** How many things of each kind happen at most. */
const DOES = 2;

/** The home server: whether it's alive, its WebSocket open, when it sent the last ping answered, and what it was told. */
type Home = { alive: boolean; open: boolean; pong: number; active: boolean };
/** The edge: whether the WebSocket is open there, when it last answered it, if it knows, and which server is active. */
type Edge = { open: boolean; answered: number | undefined; active: "home" | "cloudflare" };
type State = { now: number; up: boolean; home: Home; edge: Edge; does: number };

type Here = typeof here;

/** Whether the home server runs writes, as `writes.rs` has it. */
const writes = (state: State, deadline: boolean) =>
  state.home.alive && state.home.active && state.home.open && (!deadline || state.now - state.home.pong < KEEPALIVE);

/** What the edge tells the home server where its WebSocket is open at both ends. */
const told = (state: State): State =>
  state.up && state.home.open && state.edge.open ? { ...state, home: { ...state.home, active: state.edge.active === "home" } } : state;

/** Whether the edge's WebSocket answered `answered` counts, as `presence.ts` has it, or, for a mutant, only while it's open. */
type Counts = (edge: Edge) => number | undefined;

function machine(name: string, isHere: Here, counts: Counts, deadline: boolean, breaks = false): Machine<State> {
  return {
    name,
    breaks,
    init: [{ now: 0, up: true, home: { alive: true, open: true, pong: 0, active: true }, edge: { open: true, answered: 0, active: "home" }, does: DOES * 4 }],
    moves: (s) => {
      const moves: [string, State][] = [];
      const did = (state: State): State => ({ ...state, does: state.does - 1 });
      // The edge looks: one not here any more is replaced by the Cloudflare server.
      if (s.edge.active === "home" && !isHere(counts(s.edge), undefined, s.now, KEEPALIVE, Infinity))
        moves.push(["the edge looks and makes the Cloudflare server active", told({ ...s, edge: { ...s.edge, active: "cloudflare" } })]);
      if (s.now < END) {
        const now = s.now + STEP;
        const answered = s.up && s.home.alive && s.home.open && s.edge.open;
        moves.push([
          "time passes, and the home server sends ping",
          told({ ...s, now, home: { ...s.home, pong: answered ? now : s.home.pong }, edge: { ...s.edge, answered: answered ? now : s.edge.answered } }),
        ]);
      }
      if (s.does === 0) return moves;
      if (s.up) moves.push(["the home server's network drops without a word", did({ ...s, up: false })]);
      else moves.push(["the home server's network comes back", did(told({ ...s, up: true }))]);
      if (s.edge.open) moves.push(["Cloudflare ends the WebSocket at the edge", did({ ...s, edge: { ...s.edge, open: false }, home: { ...s.home, open: s.up ? false : s.home.open } })]);
      // Its WebSockets end, and it knows of no ping it answered: it takes the last as now (`Presence`'s constructor).
      moves.push(["Cloudflare resets the edge's object", did({ ...s, edge: { ...s.edge, open: false, answered: s.edge.open || s.edge.answered !== undefined ? s.now : undefined }, home: { ...s.home, open: s.up ? false : s.home.open } })]);
      if (s.home.alive) {
        const reaches = s.up && s.edge.open;
        moves.push(["the home server dies", did({ ...s, home: { ...s.home, alive: false, open: false }, edge: reaches ? { ...s.edge, open: false } : s.edge })]);
        // It stops writing, then closes saying it's stopping, which the edge hears only where its network is up.
        moves.push(["the home server stops", did({ ...s, home: { ...s.home, alive: false, open: false, active: false }, edge: reaches ? { ...s.edge, open: false, answered: undefined } : s.edge })]);
      }
      if (s.home.alive && s.home.open && s.now - s.home.pong >= KEEPALIVE) {
        const reaches = s.up && s.edge.open;
        moves.push(["the home server's keepalive fails and it closes", did({ ...s, home: { ...s.home, open: false }, edge: reaches ? { ...s.edge, open: false } : s.edge })]);
      }
      // It's accepted after it asks, and its writes count from when it asked.
      if (s.home.alive && !s.home.open && s.up)
        moves.push(["the home server opens its WebSocket again", did(told({ ...s, home: { ...s.home, open: true, pong: s.now }, edge: { ...s.edge, open: true, answered: s.now } }))]);
      return moves;
    },
    always: (_before, label, after) =>
      writes(after, deadline) && after.edge.active === "cloudflare" ? `${label}: at ${after.now} ms the home server runs writes while the Cloudflare server is active` : null,
    // Where nothing more happens, one the edge hasn't answered within `KEEPALIVE` isn't the active one.
    end: (s) =>
      s.edge.active === "home" && !(s.edge.answered !== undefined && s.now - s.edge.answered < KEEPALIVE) ? `at ${s.now} ms the edge last answered the home server at ${s.edge.answered} ms, and it's still the active one` : null,
  };
}

const answered: Counts = (edge) => edge.answered;

export const machines: Machine<State>[] = [
  machine("no two servers run writes as the active one moves", here, answered, true),
  // Mutants: each must break the invariant.
  machine("mutant: a WebSocket that ended is gone at once", here, (edge) => (edge.open ? edge.answered : undefined), true, true),
  machine("mutant: one is here while its WebSocket is open, answered or not", (answered, heard, now, keepalive, silent) => answered !== undefined || here(answered, heard, now, keepalive, silent), answered, true, true),
  machine("mutant: the home server writes while its WebSocket seems open", here, answered, false, true),
];
