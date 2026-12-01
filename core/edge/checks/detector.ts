// Whether the relay judges a server overloaded, in every interleaving: `bun tooling/explore/states.ts core/edge/checks/detector.ts`.
//
// It runs the real failure detector (`relay/detector.ts`) as the relay's alarm and a server's answers drive it
// (`worker.ts`): every 15 s the alarm asks a heartbeat where the last was answered, and judges the server, as each
// answer does too. The environment makes the server prompt (it answers in 1 s), slow (in 8 s, past the SLO), or frozen
// (never, until it's prompt or slow again, when it answers what it was asked), and its machine busy or not, as a load
// average says, which needn't match how it answers, at any step. After each step:
// - it isn't ready after two late heartbeats in a row: two answered past the SLO, or one still unanswered when the
//   next would be asked (`frozen`), or one waiting past the SLO after a late answer;
// - it's ready after one late heartbeat alone (a blip), and once its last heartbeat was answered within the SLO;
// - an answer is taken as its own ask's, never an earlier one's.
import type { Machine } from "../../../tooling/explore/states.ts";
import { overloaded, asks, answered, SLO, EVERY, type Heartbeat } from "../relay/detector.ts";

type Mode = "prompt" | "slow" | "frozen";
const TOOK: Record<Mode, number> = { prompt: 1_000, slow: 8_000, frozen: Infinity };

type World = {
  now: number;
  mode: Mode;
  busy: boolean;
  /** What the relay keeps of the server's heartbeats. */
  heartbeat: Heartbeat;
  /** Heartbeats asked and not answered yet, as when each was asked and when its answer arrives. */
  flying: { asked: number; at: number }[];
  /** How long the last two answers the relay heard really took, as the server took them, the last first. */
  tooks: number[];
  changes: number;
  alarms: number;
};

type Detector = { overloaded: (heartbeat: Heartbeat, now: number, world: World) => boolean; asks: typeof asks };

function step(world: World, detector: Detector): [string, World][] {
  const moves: [string, World][] = [];
  const next = Math.min(...world.flying.map(({ at }) => at), Math.ceil((world.now + 1) / EVERY) * EVERY);
  // The next answer to arrive, or the next alarm, whichever is first.
  const arriving = world.flying.find(({ at }) => at === next);
  if (arriving) {
    const flying = world.flying.filter((each) => each !== arriving);
    moves.push(["answer", { ...world, now: next, flying, heartbeat: answered(world.heartbeat, next), tooks: [next - arriving.asked, ...world.tooks].slice(0, 2) }]);
  } else if (world.alarms > 0) {
    const ask = detector.asks(world.heartbeat);
    const flying = ask ? [...world.flying, { asked: next, at: next + TOOK[world.mode] }] : world.flying;
    moves.push(["alarm", { ...world, now: next, alarms: world.alarms - 1, flying, heartbeat: ask ? { ...world.heartbeat, asked: next } : world.heartbeat }]);
  }
  if (world.changes > 0) {
    for (const mode of ["prompt", "slow", "frozen"] as Mode[]) {
      if (mode === world.mode) continue;
      // A frozen server that's back answers what it was asked from then.
      const flying = world.flying.map((each) => (each.at === Infinity ? { ...each, at: world.now + TOOK[mode] } : each));
      moves.push([mode, { ...world, mode, flying, changes: world.changes - 1 }]);
    }
    moves.push([world.busy ? "not busy" : "busy", { ...world, busy: !world.busy, changes: world.changes - 1 }]);
  }
  return moves;
}

const machine = (name: string, detector: Detector, breaks?: true): Machine<World> => ({
  name,
  breaks,
  init: [{ now: 0, mode: "prompt", busy: false, heartbeat: {}, flying: [], tooks: [], changes: 3, alarms: 6 }],
  moves: (world) => step(world, detector),
  always(_before, label, after) {
    const judged = detector.overloaded(after.heartbeat, after.now, after);
    if (label === "answer" && after.heartbeat.took !== after.tooks[0]) return `an answer that took ${after.tooks[0]} ms was taken as ${after.heartbeat.took} ms`;
    // What the spec says, from the environment's own record: a miss is an answer past the SLO, or a heartbeat unanswered when the next would be asked, which is two.
    const misses = (took: number | undefined) => (took === undefined ? 0 : took >= EVERY ? 2 : took > SLO ? 1 : 0);
    const [last, before] = after.tooks.map(misses);
    const waited = Math.max(0, ...after.flying.map(({ asked }) => after.now - asked));
    const run = (last ?? 0) >= 2 || ((last ?? 0) >= 1 && (before ?? 0) >= 1) ? 2 : (last ?? 0);
    const expected = waited >= EVERY || (misses(waited) >= 1 && run >= 1) || run >= 2;
    if (judged && !expected) return "it's overloaded without two late heartbeats in a row";
    if (!judged && expected) return "it's ready after two late heartbeats in a row";
    return null;
  },
});

const real: Detector = { overloaded: (heartbeat, now) => overloaded(heartbeat, now), asks };

export const machines: Machine<World>[] = [
  machine("detector", real),
  // Before: a server said itself whether its machine was busy, by its load (`OneCore.Load`), whatever it answered.
  machine("detector, before: the server said by its load", { overloaded: (_heartbeat, _now, world) => world.busy, asks }, true),
  // One judged only by answers it gave: a frozen server, which gives none, stays ready.
  machine("detector, judging only answers", { overloaded: ({ late = 0 }) => late >= 2, asks }, true),
  // Before: one late heartbeat was enough, so a blip of 6 to 14 s moved the leases.
  machine("detector, before: one late heartbeat", { overloaded: ({ asked, answered, took }, now) => (asked !== undefined && (answered === undefined || answered < asked) && now - asked > SLO) || (took !== undefined && took > SLO), asks }, true),
  // One that asks again while the last is unanswered takes a late answer as the new ask's.
  machine("detector, asking while one is unanswered", { ...real, asks: () => true }, true),
];
