// Which server a call goes to first, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/route.ts`.
//
// It runs the real decisions (`relay/route.ts`) for one person's calls of one app, which four servers may run, while the
// environment turns any of them off or overloaded (not ready, as the relay judges it: `detector.ts`), puts one to sleep
// (still ready, its connection not yet ended, never answering a ping), slows one down (answering a ping only after
// `HEAD`) or brings it back, between any two calls. A call is passed as `forward` in `relay/relay.ts` passes it, and
// runs where its database's lease is (`OneCore.Placement`): on the holder while it's up, and otherwise on the
// server that took the call, which takes the lease.
// After each call:
// - the server it pinged first, alone, is a ready one;
// - it went to a ready server, if one answers;
// - where nothing changed since the last call, it doesn't wait `HEAD` for the server the last call waited for;
// - where nothing changed since the last call, it isn't passed on in a second hop where that one ran on a server that
//   answers its ping at once: it went there.
import type { Machine } from "../../../tooling/explore/states.ts";
import { order, learned, routeOf, type Kept } from "../relay/route.ts";

type Up = "prompt" | "slow" | "asleep" | "overloaded" | "off";
const SERVERS = ["own", "laptop", "net1", "net2"] as const;

type World = {
  up: Record<string, Up>;
  /** The server holding the call's database's lease. */
  holder: string;
  /** What the relay keeps for the route. */
  ran?: Kept;
  /** The environment's changes left, and the calls left. */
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

const ready = (world: World) => SERVERS.filter((server) => world.up[server] !== "off" && world.up[server] !== "overloaded");
const answers = (up: Up) => up === "prompt" || up === "slow";

/** One call, as `forward` passes it, with `pick` and `learn` as what the relay pings in turn and keeps after it. */
function call(world: World, pick: typeof order, learn: typeof learned): World {
  const groups = pick(ready(world), world.ran);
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
  if (!reached) return { ...next, ranOn: undefined, ran: learn(world.ran, late, undefined, undefined) ?? world.ran };
  // It runs on the lease's holder while that's up, and otherwise where it landed, which takes the lease.
  const ranOn = answers(world.up[world.holder]) ? world.holder : reached;
  return { ...next, holder: ranOn, ranOn, hop: ranOn !== reached, ran: learn(world.ran, late, reached, ranOn) ?? world.ran };
}

const machine = (name: string, pick: typeof order, learn: typeof learned, breaks?: true): Machine<World> => ({
  name,
  breaks,
  init: [{ up: { own: "prompt", laptop: "prompt", net1: "prompt", net2: "prompt" }, holder: "net1", changes: 4, calls: 4 }],
  moves(world) {
    const moves: [string, World][] = [];
    if (world.calls > 0) moves.push(["call", call(world, pick, learn)]);
    const changed = { waited: undefined, ranOn: undefined, head: undefined, late: undefined, hop: undefined, reached: undefined };
    if (world.changes > 0)
      for (const server of SERVERS)
        for (const up of ["prompt", "slow", "asleep", "overloaded", "off"] as Up[])
          if (world.up[server] !== up) moves.push([`${server} ${up}`, { ...world, ...changed, up: { ...world.up, [server]: up }, changes: world.changes - 1 }]);
    return moves;
  },
  always(before, label, after) {
    if (label !== "call") return null;
    const up = ready(before);
    if (after.head?.length === 1 && !up.includes(after.head[0])) return `it pinged ${after.head[0]} first, which isn't ready`;
    if (after.reached !== undefined && !up.includes(after.reached)) return `it went to ${after.reached}, which isn't ready`;
    if (after.reached === undefined && up.some((server) => answers(before.up[server]))) return "it reached no server, where a ready one answers";
    if (before.waited !== undefined && after.late && after.head?.[0] === before.waited) return `it waited for ${before.waited} again, which the last call waited for and nothing changed`;
    if (before.ranOn !== undefined && before.up[before.ranOn] === "prompt" && after.hop) return `it was passed on in a second hop, where the last call ran on ${before.ranOn}, which answers at once, and nothing changed`;
    return null;
  },
});

// A route is whoever it's for, whose data, and the tool's app, or for anything but a tool's call, its method.
if (routeOf("users/andre/", undefined, { method: "tools/call", params: { name: "claims_draft" } }) !== "users/andre/  claims") throw new Error("a tool's call's route");
if (routeOf("users/andre/", "groups/ptc", { method: "resources/list" }) !== "users/andre/ groups/ptc resources/list") throw new Error("a listing's route");

export const machines: Machine<World>[] = [
  machine("route", order, learned),
  // A relay that kept a server that missed `HEAD` would have the next call wait for it again.
  machine("route, keeping one that missed", order, (kept, _late, reached, said) => learned(kept, false, reached, said), true),
  // A relay that pinged every ready server at once, as before it kept where a route's calls ran, had them hop.
  machine("route, before the relay kept where calls ran", (ready) => [ready], () => undefined, true),
  // A relay that pinged whatever it kept, ready or not, as one judged overloaded isn't.
  machine("route, pinging one that isn't ready", (ready, kept) => (kept && !kept.slow ? [[kept.server], ready.filter((server) => server !== kept.server)] : [ready]), learned, true),
];
