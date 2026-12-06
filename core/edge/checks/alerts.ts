// The edge's own alert reaching each webhook subscribed to it when it's raised (`relay/outage.ts`, `recipients`), in
// every interleaving of someone subscribing to the network's alerts, stopping, a subscription running out, a server
// being there or not, and the edge raising an alert: the webhooks the network's servers hold for that alert at that
// moment, and no other, each once (`Presence.alerted`).
//
// The list the edge holds is told as one subscribes or stops (`events_subscribe`), and by a server each minute only
// while one is there, so the mutant that's told only at the minute is the design 6 Dec's missed alerts came of: a
// webhook subscribed since the last minute a server was there heard nothing.
import type { Machine } from "../../../tooling/explore/states.ts";
import { recipients, type Hook } from "../relay/outage.ts";

type Sub = { id: string; name: string; expires: number };
type State = {
  now: number;
  /** What the network's servers hold. */
  held: Sub[];
  /** What the edge holds. */
  edge: Sub[];
  server: boolean;
  /** The webhooks the last alert went to, and which alert it was, or null. */
  sent: { event: string; to: string[]; truth: string[] } | null;
  ticks: number;
};

const TTL = 3;
const EVENTS = ["greptimedb.alert_firing", "greptimedb.alert_resolved"];

function machine(name: string, told: "at change and each minute" | "each minute only" | "nothing", pick: typeof recipients = recipients, breaks = false): Machine<State> {
  return {
    name,
    breaks,
    init: [{ now: 0, held: [], edge: [], server: true, sent: null, ticks: 7 }],
    moves: (state) => {
      if (state.ticks === 0) return [];
      const tick = { ticks: state.ticks - 1, sent: null };
      const live = (list: Sub[], now: number) => list.filter((one) => one.expires > now);
      const change = (held: Sub[]): State => ({ ...state, ...tick, held, edge: told === "at change and each minute" ? held : state.edge });
      const moves: [string, State][] = [];
      const now = state.now + 1;
      moves.push(["a minute passes", { ...state, ...tick, now, edge: state.server && told !== "nothing" ? state.held : state.edge }]);
      for (const [id, event] of [["a", EVENTS[0]], ["b", EVENTS[1]]] as const)
        if (!state.held.some((one) => one.id === id)) moves.push([`${id} subscribes to ${event}`, change([...state.held, { id, name: event, expires: state.now + TTL }])]);
        else moves.push([`${id} stops`, change(state.held.filter((one) => one.id !== id))]);
      moves.push([state.server ? "no server is there" : "a server is there", { ...state, ...tick, server: !state.server }]);
      for (const event of EVENTS) {
        const to = pick(state.edge, event, {}, state.now).map((one) => one.id);
        moves.push([`the edge raises ${event}`, { ...state, ...tick, sent: { event, to, truth: live(state.held, state.now).filter((one) => one.name === event).map((one) => one.id) } }]);
      }
      return moves;
    },
    always: (_, label, after) => {
      if (!after.sent) return null;
      const { to, truth, event } = after.sent;
      if (to.length !== new Set(to).size) return `${label}: it went twice to the same webhook`;
      const missed = truth.filter((id) => !to.includes(id));
      if (missed.length) return `${label}: ${event} didn't reach ${missed.join(", ")}, subscribed to it at that moment`;
      const extra = to.filter((id) => !truth.includes(id));
      if (extra.length) return `${label}: ${event} reached ${extra.join(", ")}, which wasn't subscribed to it then`;
      return null;
    },
  };
}

export const machines: Machine<any>[] = [
  machine("an alert reaching the webhooks subscribed to it", "at change and each minute"),
  // Mutants: each must break an invariant.
  machine("mutant: the edge is told only at the minute a server is there", "each minute only", recipients, true),
  machine("mutant: the edge ignores which event a webhook is subscribed to", "at change and each minute", (list, _event, data, now) => recipients(list as Hook[], list[0]?.name ?? "", data, now) as any, true),
  machine("mutant: the edge sends to a subscription that ended", "at change and each minute", (list, event) => list.filter((one) => one.name === event), true),
];
