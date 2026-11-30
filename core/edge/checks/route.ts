// Which server a call goes to first, in every order: `bun tooling/explore/states.ts core/edge/checks/route.ts`.
//
// It runs the real decisions (`relay/route.ts`) for one person's calls of one app, with their own server and their
// laptop, which run the app for them (`OneCore.Apps.first?/3`), and two of the network's, while the world turns any of them off (not
// ready), puts one to sleep (still ready, its connection not yet ended, never answering a ping), slows one down
// (answering a ping only after `HEAD`) or brings it back, makes one busy or not, and has what a server said of that
// (`server_overloaded`, as the relay keeps it) be anything, stale or flapping, between any two calls. A call is passed
// as `forward` in `relay/relay.ts` passes it, and runs where a server passes it (`OneCore.Apps.Calls`): the first by
// rank of those up (`OneCore.Apps.rank/2`), as its database's lease goes: one whose machine doesn't sleep before a
// laptop, then one that says it isn't overloaded, then the person's own before the network's; a server knows whether
// it's busy itself, and goes by what the others said.
// After each call:
// - the server it pinged first, alone, is a ready one;
// - where nothing changed since the last call, it isn't passed on in a second hop where that one ran on a server that
//   answers its ping at once: it went there;
// - where nothing changed since the last call, it doesn't wait `HEAD` for the server the last call waited for;
// - it went to a ready server, if one answers;
// - it wasn't given to a server that said it's overloaded where another that's ready said it isn't, ranks above it,
//   and answers at once;
// - it ran on a server that ranks first of those up, as it is and says (where its database's lease goes, so it isn't
//   passed on again to the server holding it).
import type { Machine } from "../../../tooling/explore/states.ts";
import { order, learned, routeOf, type Kept } from "../relay/route.ts";

type Up = "prompt" | "slow" | "asleep" | "off";
const SERVERS = ["own", "laptop", "net1", "net2"] as const;
/** Whose each server is, the person's own or the network's, and whether its machine sleeps, as a laptop does. */
const OWN = new Set(["own", "laptop"]);
const SLEEPS = new Set(["laptop"]);

type World = {
  up: Record<string, Up>;
  /** Whether each server is busy, as it knows, and whether it said it's overloaded, as the relay and the others have it. */
  busy: Record<string, boolean>;
  said: Record<string, boolean>;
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
  head?: string[];
  late?: boolean;
  reached?: string;
};

type Order = typeof order;

/** How a server ranks to run a call, as `OneCore.Apps.rank/2` does, the lower the sooner, by whether it's `overloaded`. */
const rank = (server: string, overloaded: boolean) => [SLEEPS.has(server), overloaded, !OWN.has(server)].map(Number).join("");

/** Where a server that took a call runs it: the first by rank of those that are up, as it knows itself and the others said. */
function runs(world: World, at: string): string {
  const up = SERVERS.filter((server) => server === at || world.up[server] === "prompt" || world.up[server] === "slow");
  const ranked = (server: string) => rank(server, server === at ? world.busy[server] : world.said[server]);
  const first = up.map(ranked).sort()[0];
  const takers = up.filter((server) => ranked(server) === first);
  return takers.includes(at) ? at : takers[0];
}

/** One call, as `forward` passes it, with `pick` and `learn` as what the relay pings in turn and keeps after it. */
function call(world: World, pick: Order, learn: typeof learned, run: (world: World, at: string) => string): World {
  const ready = SERVERS.filter((server) => world.up[server] !== "off");
  const said = (server: string) => world.said[server];
  const groups = pick(ready, world.ran, said);
  const prompt = (server: string) => world.up[server] === "prompt";
  const slow = (server: string) => world.up[server] === "slow";
  // Each group but the last is given `HEAD`, in which a prompt one pinged answers, or a slow one pinged in a group
  // before; the last is waited for, a prompt one answering before a slow one.
  let reached: string | undefined;
  let late = false;
  const pinged: string[] = [];
  for (const [at, group] of groups.entries()) {
    const earlier = [...pinged];
    pinged.push(...group);
    if (at === groups.length - 1) break;
    reached = pinged.find(prompt) ?? earlier.find(slow);
    if (reached) break;
    if (at === 0 && group.length === 1 && group[0] === world.ran?.server) late = true;
  }
  reached ??= pinged.find(prompt) ?? pinged.find(slow);
  const head = groups[0];
  const next: World = { ...world, calls: world.calls - 1, waited: late ? head[0] : undefined, head, late, hop: false, reached };
  if (!reached) return { ...next, ranOn: undefined, ran: learn(world.ran, late, undefined, undefined, said) ?? world.ran };
  const ranOn = run(world, reached);
  return { ...next, ranOn, hop: ranOn !== reached, ran: learn(world.ran, late, reached, ranOn, said) ?? world.ran };
}

const machine = (name: string, pick: Order, learn: typeof learned, run: (world: World, at: string) => string, breaks?: true): Machine<World> => ({
  name,
  breaks,
  init: [{ up: { own: "prompt", laptop: "prompt", net1: "prompt", net2: "prompt" }, busy: { own: false, laptop: false, net1: false, net2: false }, said: { own: false, laptop: false, net1: false, net2: false }, changes: 4, calls: 4 }],
  moves(world) {
    const moves: [string, World][] = [];
    if (world.calls > 0) moves.push(["call", call(world, pick, learn, run)]);
    const changed = { waited: undefined, ranOn: undefined, head: undefined, late: undefined, hop: undefined, reached: undefined };
    if (world.changes > 0)
      for (const server of SERVERS) {
        for (const up of ["prompt", "slow", "asleep", "off"] as Up[])
          if (world.up[server] !== up) moves.push([`${server} ${up}`, { ...world, ...changed, up: { ...world.up, [server]: up }, changes: world.changes - 1 }]);
        moves.push([`${server} ${world.busy[server] ? "not busy" : "busy"}`, { ...world, ...changed, busy: { ...world.busy, [server]: !world.busy[server] }, changes: world.changes - 1 }]);
        moves.push([`${server} said ${world.said[server] ? "not overloaded" : "overloaded"}`, { ...world, ...changed, said: { ...world.said, [server]: !world.said[server] }, changes: world.changes - 1 }]);
      }
    return moves;
  },
  always(before, label, after) {
    if (label !== "call") return null;
    const ready = SERVERS.filter((server) => before.up[server] !== "off");
    // What a server says of its load is a hint: where any says other than it is, it's only to be answered.
    const true_ = SERVERS.every((server) => before.said[server] === before.busy[server]);
    if (after.head?.length === 1 && before.up[after.head[0]] === "off") return `it pinged ${after.head[0]} first, which isn't ready`;
    if (after.reached === undefined && ready.some((server) => before.up[server] === "prompt" || before.up[server] === "slow")) return "it reached no server, where a ready one answers";
    if (before.waited !== undefined && after.late && after.head?.[0] === before.waited) return `it waited for ${before.waited} again, which the last call waited for and nothing changed`;
    if (!true_) return null;
    if (before.ranOn !== undefined && before.up[before.ranOn] === "prompt" && after.hop) return `it was passed on in a second hop, where the last call ran on ${before.ranOn}, which answers at once, and nothing changed`;
    const reached = after.reached;
    const free = reached !== undefined && ready.find((server) => !before.said[server] && before.up[server] === "prompt" && rank(server, false) < rank(reached, true));
    if (reached !== undefined && before.said[reached] && free) return `it was given to ${reached}, which said it's overloaded, where ${free}, ready, said it isn't, ranks above it and answers at once`;
    const up = SERVERS.filter((server) => before.up[server] === "prompt" || before.up[server] === "slow");
    const above = after.ranOn !== undefined && up.find((server) => rank(server, before.busy[server]) < rank(after.ranOn!, before.busy[after.ranOn!]));
    if (above) return `it ran on ${after.ranOn}, where ${above}, which is up, ranks above it`;
    return null;
  },
});

// A route is whoever it's for, whose data, and the tool's app; anything but a tool's call has none.
if (routeOf("users/andre/", undefined, { method: "tools/call", params: { name: "claims_draft" } }) !== "users/andre/  claims") throw new Error("a tool's call's route");
if (routeOf("users/andre/", undefined, { method: "resources/list" }) !== undefined) throw new Error("a listing has no route");

// Before load counted: the relay pinged the server that last ran the app, and a server passed a call to the person's own.
const unloaded: Order = (ready, kept) => (kept && !kept.slow && ready.includes(kept.server) ? [[kept.server], ready.filter((server) => server !== kept.server)] : [ready]);
const own = (world: World, at: string) => (world.up.own === "prompt" || world.up.own === "slow" ? "own" : at);

/** Where a server ran a call before servers ranked like the lease: the narrowest that's up and says it isn't overloaded, or of all. */
function narrowest(world: World, at: string): string {
  const up = SERVERS.filter((server) => server === at || world.up[server] === "prompt" || world.up[server] === "slow");
  const overloaded = (server: string) => (server === at ? world.busy[server] : world.said[server]);
  const free = up.filter((server) => !overloaded(server));
  const takers = free.length ? free : up;
  const scope = takers.some((server) => OWN.has(server)) ? takers.filter((server) => OWN.has(server)) : takers;
  return scope.includes(at) ? at : scope[0];
}

export const machines: Machine<World>[] = [
  machine("route", order, learned, runs),
  // A relay that kept a server that missed `HEAD` would have the next call wait for it again.
  machine("route, keeping one that missed", order, (kept, _late, reached, said, overloaded) => learned(kept, false, reached, said, overloaded), runs, true),
  // A relay that pinged the server that last ran the app whatever it said, as before, gave calls to one overloaded.
  machine("route, before load counted at the edge", unloaded, learned, runs, true),
  // Servers that passed every call to the person's own server ran them there however busy it was.
  machine("route, before load counted on servers", order, learned, own, true),
  // Servers that ran a call on the narrowest that isn't overloaded ran it on a laptop, which passed it to the
  // network's server holding its database's lease.
  machine("route, before servers ranked like the lease", order, learned, narrowest, true),
  // A relay that pinged first those that don't say they're overloaded, whatever servers ran the last call on, had a
  // laptop pass every call to the person's own server where it ranks first though it's overloaded.
  machine("route, before the relay kept that servers ran it on one overloaded", order, (kept, late, reached, said) => learned(kept, late, reached, said, () => false), runs, true),
];
