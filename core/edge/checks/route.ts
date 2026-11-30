// Which server a call goes to first, in every order: `bun tooling/explore/states.ts core/edge/checks/route.ts`.
//
// It runs the real decisions (`relay/route.ts`) for one person's calls of one app, with their own server, which runs
// the app for them (`OneCore.Apps.first?/3`), and two of the network's, while the world turns any of them off (not
// ready), puts one to sleep (still ready, its connection not yet ended, never answering a ping), slows one down
// (answering a ping only after `HEAD`) or brings it back, between any two calls. A call is passed as `forward` in
// `relay/relay.ts` passes it, and runs where a server passes it (`OneCore.Apps.Calls`): on the person's own server
// while that's up, which a second hop reaches where another took it, or else where it landed.
// After each call:
// - the server it pinged first, alone, is a ready one;
// - where nothing changed since the last call, it isn't passed on in a second hop where that one ran on a server that
//   answers its ping at once: it went there;
// - where nothing changed since the last call, it doesn't wait `HEAD` for the server the last call waited for.
import type { Machine } from "../../../tooling/explore/states.ts";
import { first, learned, routeOf, type Kept } from "../relay/route.ts";

type Up = "prompt" | "slow" | "asleep" | "off";
const SERVERS = ["own", "net1", "net2"] as const;
const OWN = "own";

type World = {
  up: Record<string, Up>;
  /** What the relay keeps for the route. */
  ran?: Kept;
  /** The world's changes left, and the calls left. */
  changes: number;
  calls: number;
  /** What the last call did, since nothing changed: the server it waited `HEAD` for, and where it ran. */
  waited?: string;
  ranOn?: string;
  /** What this call did. */
  hop?: boolean;
  head?: string;
  late?: boolean;
};

/** One call, as `forward` passes it, with `learn` as what the relay keeps after it. */
function call(world: World, learn: typeof learned): World {
  const ready = SERVERS.filter((server) => world.up[server] !== "off");
  const head = first(ready, world.ran);
  const answers = (server: string, within: boolean) => world.up[server] === "prompt" || (!within && world.up[server] === "slow");
  const late = head !== undefined && !answers(head, true);
  // The first to answer its ping: the one pinged alone, or of all of them, a prompt one before a slow one.
  const reached = head && !late ? head : (ready.find((server) => answers(server, true)) ?? ready.find((server) => answers(server, false)));
  const next: World = { ...world, calls: world.calls - 1, waited: late ? head : undefined, head, late, hop: false };
  if (!reached) return { ...next, ranOn: undefined, ran: learn(world.ran, late, undefined, undefined) ?? world.ran };
  const own = world.up[OWN] === "prompt" || world.up[OWN] === "slow";
  const ranOn = own ? OWN : reached;
  return { ...next, ranOn, hop: ranOn !== reached, ran: learn(world.ran, late, reached, ranOn) ?? world.ran };
}

const machine = (name: string, learn: typeof learned, breaks?: true): Machine<World> => ({
  name,
  breaks,
  init: [{ up: { own: "prompt", net1: "prompt", net2: "prompt" }, changes: 3, calls: 5 }],
  moves(world) {
    const moves: [string, World][] = [];
    if (world.calls > 0) moves.push(["call", call(world, learn)]);
    if (world.changes > 0)
      for (const server of SERVERS)
        for (const up of ["prompt", "slow", "asleep", "off"] as Up[])
          if (world.up[server] !== up)
            moves.push([`${server} ${up}`, { ...world, up: { ...world.up, [server]: up }, changes: world.changes - 1, waited: undefined, ranOn: undefined, head: undefined, late: undefined, hop: undefined }]);
    return moves;
  },
  always(before, label, after) {
    if (label !== "call") return null;
    if (after.head !== undefined && before.up[after.head] === "off") return `it pinged ${after.head} first, which isn't ready`;
    if (before.ranOn !== undefined && before.up[before.ranOn] === "prompt" && after.hop) return `it was passed on in a second hop, where the last call ran on ${before.ranOn}, which answers at once, and nothing changed`;
    if (before.waited !== undefined && after.late && after.head === before.waited) return `it waited for ${before.waited} again, which the last call waited for and nothing changed`;
    return null;
  },
});

// A route is whoever it's for, whose data, and the tool's app; anything but a tool's call has none.
if (routeOf("users/andre/", undefined, { method: "tools/call", params: { name: "claims_draft" } }) !== "users/andre/  claims") throw new Error("a tool's call's route");
if (routeOf("users/andre/", undefined, { method: "resources/list" }) !== undefined) throw new Error("a listing has no route");

export const machines: Machine<World>[] = [
  machine("route", learned),
  // A relay that kept a server that missed `HEAD` would have the next call wait for it again.
  machine("route, keeping one that missed", (kept, _late, reached, said) => learned(kept, false, reached, said), true),
];
