// Whether the relay judges a server overloaded, in every order: `bun tooling/explore/states.ts core/edge/checks/detector.ts`.
//
// It runs the real failure detector (`relay/detector.ts`) as the relay's alarm and a server's answers drive it
// (`worker.ts`): every 15 s the alarm asks a heartbeat where the last was answered, and judges the server, as each
// answer does too. The world makes the server prompt (it answers in 1 s), slow (in 8 s, past the SLO), or frozen
// (never, until it's prompt or slow again, when it answers what it was asked), and its machine busy or not, as a load
// average says, which needn't match how it answers, at any step. After each step:
// - it isn't ready while a heartbeat waits past the SLO for its answer (`frozen`), or its last answer was late;
// - it's ready once its last heartbeat was answered within the SLO and none waits past it;
// - an answer is taken as its own ask's, never an earlier one's.
import type { Machine } from "../../../tooling/explore/states.ts";
import { overloaded, asks, answered, SLO, type Heartbeat } from "../relay/detector.ts";

type Mode = "prompt" | "slow" | "frozen";
const EVERY = 15_000;
const TOOK: Record<Mode, number> = { prompt: 1_000, slow: 8_000, frozen: Infinity };

type World = {
  now: number;
  mode: Mode;
  busy: boolean;
  /** What the relay keeps of the server's heartbeats. */
  heartbeat: Heartbeat;
  /** Heartbeats asked and not answered yet, as when each was asked and when its answer arrives. */
  flying: { asked: number; at: number }[];
  /** How long the last answer the relay heard really took, as the server took it. */
  took?: number;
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
    moves.push(["answer", { ...world, now: next, flying, heartbeat: answered(world.heartbeat, next), took: next - arriving.asked }]);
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
  init: [{ now: 0, mode: "prompt", busy: false, heartbeat: {}, flying: [], changes: 3, alarms: 6 }],
  moves: (world) => step(world, detector),
  always(_before, label, after) {
    const judged = detector.overloaded(after.heartbeat, after.now, after);
    const waiting = after.flying.some(({ asked }) => after.now - asked > SLO);
    if (label === "answer" && after.heartbeat.took !== after.took) return `an answer that took ${after.took} ms was taken as ${after.heartbeat.took} ms`;
    if (!judged && waiting) return "it's ready while a heartbeat waits past the SLO";
    if (!judged && after.took !== undefined && after.took > SLO && !after.flying.length) return "it's ready though its last answer was late";
    if (judged && !waiting && after.took !== undefined && after.took <= SLO && !after.flying.length) return "it's overloaded though its last heartbeat was answered within the SLO and none waits";
    return null;
  },
});

const real: Detector = { overloaded: (heartbeat, now) => overloaded(heartbeat, now), asks };

export const machines: Machine<World>[] = [
  machine("detector", real),
  // Before: a server said itself whether its machine was busy, by its load (`OneCore.Load`), whatever it answered.
  machine("detector, before: the server said by its load", { overloaded: (_heartbeat, _now, world) => world.busy, asks }, true),
  // One judged only by answers it gave: a frozen server, which gives none, stays ready.
  machine("detector, judging only answers", { overloaded: ({ took }) => took !== undefined && took > SLO, asks }, true),
  // One that asks again while the last is unanswered takes a late answer as the new ask's.
  machine("detector, asking while one is unanswered", { ...real, asks: () => true }, true),
];
