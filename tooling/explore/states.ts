// Runs a pure machine (state and what happened in, new state out) through every state it can reach, and checks what
// must hold of each step and of each state where nothing more can happen: an explicit-state model checker. Where
// `explore.ts` replays requests from scratch for each interleaving of their steps, this keeps each state it has seen,
// as TLC and Stateright do: two interleavings that end in the same state go on as one, so a machine whose steps are
// messages, many of which commute, stays small. It keeps only a 64-bit hash of each state seen, so a check of millions
// of states fits in a few hundred MB (a collision, about 1 in 10^5 at 20 million states, would leave one state's moves
// unexplored). A check gives the machine's first states, what can happen in each (`moves`: its own messages and the
// environment's, each a label and the state after), and the invariants.
//
// It goes depth first on every core, as TLC's and Stateright's workers do: each worker thread goes depth first from
// the states it was given, all of them sharing one table of the states seen (a lock-free hash set in shared memory),
// and a worker with nothing left is given the moves not yet tried nearest the start of another's path, as work
// stealing does. Which states it reaches doesn't depend on the order they're found in, so a run counts the same states
// on any number of threads (`EXPLORE_THREADS`, every core by default).
//
//   bun tooling/explore/states.ts core/edge/checks/update.ts [more checks…]
//
// `EXPLORE_FILTER=<words>` runs only the machines whose names have them, as `cargo test <filter>` does.
// `EXPLORE_SIMULATE=<runs>` runs a quick pass instead, as TLC's `-simulate num=<runs>` does: that many runs of each
// machine, each from a first state with a random move at each step, until nothing more can happen or `DEPTH` steps,
// checking the invariants after each. It prints its seed, from which each machine's runs are drawn, and
// `EXPLORE_SEED=<seed>` runs the same runs again. A pass says only that no run violated an invariant: the full search is
// what runs before a release.
// Each checks file exports `machines`. It exits 1 if any invariant was violated, printing the shortest counterexample
// it found, or if a pure module of the area the checks are in does I/O (`impure` in `explore.ts`).
import { join, relative, dirname, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { impure, seeded } from "./explore.ts";

export type Machine<S> = {
  name: string;
  init: S[];
  /** Everything that can happen next, each as what it's called and the state after. */
  moves: (state: S) => [string, S][];
  /** What of a state decides what can happen next, by which two states are one: all of it, where left out. A value, whose fields count whatever order they were set in. */
  key?: (state: S) => unknown;
  /** The invariant, which must hold of each step: a sentence saying how it was violated, or null. */
  always: (before: S, label: string, after: S) => string | null;
  /** The invariant that must hold where nothing more can happen. */
  end?: (state: S) => string | null;
  /** The most states to look at before it says it stopped short. */
  most?: number;
  /**
   * That it's a mutant, which must violate an invariant (be killed): a machine that leaves out an assumption the code
   * relies on, or a fix undone, which shows the invariants would see it violated, or the check couldn't tell.
   */
  breaks?: boolean;
};

/** A state and the moves from it, the next to try being `at`, up to `end`: those after were given to another worker. */
type Frame<S> = { state: S; moves: [string, S][]; at: number; end: number };

/** What the workers share: the states seen, how many, how many are busy, whether to stop, and which are idle. */
type Shared = { table: SharedArrayBuffer; counts: SharedArrayBuffer };
const COUNT = 0;
const BUSY = 1;
const STOP = 2;
const IDLE = 3;
const idle = (worker: number) => 4 + worker;

/** Every state the machine at `index` of `file` reaches: how many, whether it stopped short, and each invariant violated, once, with the shortest counterexample found. */
export async function search(file: string, index: number, threads = Number(process.env.EXPLORE_THREADS) || availableParallelism()) {
  const { machines } = (await import(Bun.pathToFileURL(file).href)) as { machines: Machine<unknown>[] };
  const most = machines[index].most ?? 20_000_000;
  // A slot for each state, at most 60% full, so a probe for one is short.
  const slots = 2 ** Math.ceil(Math.log2(most / 0.6));
  const shared: Shared = { table: new SharedArrayBuffer(slots * 8), counts: new SharedArrayBuffer((4 + threads) * 4) };
  Atomics.store(new Int32Array(shared.counts), BUSY, threads);
  const workers = Array.from({ length: threads }, (_, worker) => new Worker(new URL(import.meta.url), { workerData: { file, index, worker, shared } }));
  const violated = new Map<string, string[]>();
  let reported = 0;
  await new Promise<void>((done, fail) => {
    for (const worker of workers) {
      worker.on("error", fail);
      worker.on("message", (message) => {
        if (message.give) workers[message.to].postMessage({ give: message.give });
        else if (message.idle) for (const each of workers) each.postMessage({ report: true });
        else if (message.violated) {
          for (const [invariant, trace] of message.violated as [string, string[]][]) if (!violated.has(invariant) || violated.get(invariant)!.length > trace.length) violated.set(invariant, trace);
          if (++reported === threads) done();
        }
      });
    }
  });
  await Promise.all(workers.map((worker) => worker.terminate()));
  const counts = new Int32Array(shared.counts);
  const states = Atomics.load(counts, COUNT);
  return { states: Math.min(states, most), short: states > most, violated };
}

// A state's key is hashed field by field as it's walked, in two 32-bit lanes, rather than written out as a string and
// hashed: a field's hash doesn't depend on the order of the others (an object's is the sum of its fields' hashes), so
// nothing is sorted or copied. Two keys are one state where their hashes (64 bits, as before) are, the collision
// chance the head of this file gives.
const scratch = new Float64Array(1);
const bits = new Uint32Array(scratch.buffer);
const mix = (h: number) => {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return h ^ (h >>> 16);
};
const names = new Map<string, [number, number]>();
let low = 0;
let high = 0;
/** Sets `low` and `high` to the hash of `value`, as JSON would write it: `undefined` fields left out, and in an array as null. */
function walk(value: unknown): void {
  switch (typeof value) {
    case "string": {
      let a = 0x811c9dc5 ^ value.length;
      let b = 0x9e3779b9;
      for (let at = 0; at < value.length; at++) {
        const code = value.charCodeAt(at);
        a = Math.imul(a ^ code, 0x01000193);
        b = Math.imul(b + code, 0x85ebca6b) ^ (b >>> 11);
      }
      low = mix(a ^ 1);
      high = mix(b ^ a ^ 2);
      return;
    }
    case "number":
      if (!Number.isFinite(value)) break;
      scratch[0] = value === 0 ? 0 : value;
      low = mix(bits[0] ^ mix(bits[1] ^ 3));
      high = mix(bits[1] + 4 + Math.imul(bits[0], 0x9e3779b1));
      return;
    case "boolean":
      low = value ? 5 : 6;
      high = value ? 7 : 8;
      return;
    case "object":
      if (value === null) break;
      if (Array.isArray(value)) {
        let a = value.length + 9;
        let b = 10;
        for (const each of value) {
          walk(each);
          a = mix(Math.imul(a, 31) + low);
          b = mix(Math.imul(b, 37) ^ high);
        }
        low = a;
        high = b;
        return;
      }
      {
        let a = 11;
        let b = 12;
        for (const name in value) {
          const each = (value as Record<string, unknown>)[name];
          if (each === undefined) continue;
          let named = names.get(name);
          if (!named) {
            walk(name);
            names.set(name, (named = [low, high]));
          }
          const [nameLow, nameHigh] = named;
          walk(each);
          a = (a + mix(nameLow + Math.imul(low, 0x9e3779b1))) | 0;
          b = (b + mix(nameHigh ^ Math.imul(high, 0x85ebca6b))) | 0;
        }
        low = mix(a);
        high = mix(b);
        return;
      }
  }
  low = 13;
  high = 14;
}
/** The hash of a state's key, 64 bits, never 0. */
const hashed = (key: unknown) => {
  walk(key);
  return (BigInt.asIntN(32, BigInt(high)) << 32n) | BigInt(low >>> 0) || 1n;
};

/** One worker: depth first from what it's given, giving away the moves nearest the start of its path to one that's idle. */
async function work<S>(machine: Machine<S>, worker: number, { table: buffer, counts: countsBuffer }: Shared) {
  const table = new BigInt64Array(buffer);
  const counts = new Int32Array(countsBuffer);
  const mask = table.length - 1;
  const most = machine.most ?? 20_000_000;
  const key = machine.key ?? ((state: S) => state);
  /** Whether the state is new, entering its hash in the table if so: linear probing, by compare-and-swap. */
  const enters = (state: S) => {
    const hash = hashed(key(state));
    for (let at = Number(hash & BigInt(mask)); ; at = (at + 1) & mask) {
      const there = Atomics.compareExchange(table, at, 0n, hash);
      if (there === 0n) return Atomics.add(counts, COUNT, 1) < most || (Atomics.store(counts, STOP, 1), false);
      if (there === hash) return false;
    }
  };
  const violated = new Map<string, string[]>();
  const breaks = (invariant: string | null, trace: () => string[]) => {
    if (!invariant) return;
    if (!violated.has(invariant) || violated.get(invariant)!.length > trace().length) violated.set(invariant, trace());
    // A mutant is killed by its first violation, so nothing more is looked at.
    if (machine.breaks) Atomics.store(counts, STOP, 1);
  };
  // The path to where it is: the steps to the first state on it, and each state on it with its moves. A machine's
  // first states are each on the stack from the start, under the one being explored, with no move taken yet: they
  // aren't on its path.
  let start: string[] = [];
  let stack: Frame<S>[] = [];
  const path = (frames: number) => [...start, ...stack.slice(0, frames).flatMap(({ moves, at }) => (at > 0 ? [moves[at - 1][0]] : []))];
  const enter = (state: S) => {
    const moves = machine.moves(state);
    if (!moves.length) breaks(machine.end?.(state) ?? null, () => path(stack.length));
    stack.push({ state, moves, at: 0, end: moves.length });
  };
  // Idle, it's given moves from another worker's path, or told to report once every worker is idle.
  let wake = () => {};
  parentPort!.on("message", (message) => {
    if (message.report) parentPort!.postMessage({ violated: [...violated] });
    else if (message.give) {
      ({ start, frame: stack[0] } = message.give);
      wake();
    }
  });
  /** Gives the moves not yet tried nearest the start of its path to a worker that's idle, if it has any. */
  const give = () => {
    const from = stack.findIndex(({ at, end }) => at < end);
    if (from < 0) return;
    for (let other = 0; other < counts.length - 4; other++) {
      if (Atomics.compareExchange(counts, idle(other), 1, 0) !== 1) continue;
      Atomics.sub(counts, IDLE, 1);
      Atomics.add(counts, BUSY, 1);
      const frame = stack[from];
      const moves = frame.moves.slice(frame.at, frame.end);
      parentPort!.postMessage({ to: other, give: { start: path(from), frame: { state: frame.state, moves, at: 0, end: moves.length } } });
      frame.end = frame.at;
      return;
    }
  };
  if (worker === 0) for (const state of machine.init) if (enters(state)) enter(state);
  for (;;) {
    while (stack.length && !Atomics.load(counts, STOP)) {
      const top = stack[stack.length - 1];
      if (top.at === top.end) {
        stack.pop();
        continue;
      }
      const [label, after] = top.moves[top.at++];
      breaks(machine.always(top.state, label, after), () => path(stack.length));
      if (enters(after)) enter(after);
      if (Atomics.load(counts, IDLE)) give();
    }
    // Idle: it says so, and the last to be says every worker is.
    stack = [];
    const given = new Promise<void>((resolve) => (wake = resolve));
    Atomics.store(counts, idle(worker), 1);
    Atomics.add(counts, IDLE, 1);
    if (Atomics.sub(counts, BUSY, 1) === 1) parentPort!.postMessage({ idle: true });
    await given;
  }
}

/** The most steps a simulation's run takes, as TLC's `-depth`: every machine here ends well before. */
const DEPTH = 1000;

/**
 * `runs` random runs of `machine`, as TLC's simulation does: each from a first state, a random move at each step, up to
 * `DEPTH`. Each invariant violated, once, with the first counterexample found, and the run that first violated one.
 */
export function simulate<S>(machine: Machine<S>, runs: number, random: () => number) {
  const violated = new Map<string, string[]>();
  let first: number | undefined;
  let steps = 0;
  for (let run = 1; run <= runs; run++) {
    let state = machine.init[Math.floor(random() * machine.init.length)];
    const trace: string[] = [];
    const breaks = (invariant: string | null) => {
      if (!invariant) return;
      first ??= run;
      if (!violated.has(invariant)) violated.set(invariant, [...trace]);
    };
    for (let depth = 0; depth < DEPTH; depth++) {
      const moves = machine.moves(state);
      if (!moves.length) {
        breaks(machine.end?.(state) ?? null);
        break;
      }
      const [label, after] = moves[Math.floor(random() * moves.length)];
      trace.push(label);
      steps++;
      breaks(machine.always(state, label, after));
      state = after;
    }
  }
  return { steps, first, violated };
}

/** Whether `file` is a pure module: one that starts with a `// @pure` line. */
const pure = (file: string) => existsSync(file) && /^(\/\/.*\n)*\/\/ @pure\n/.test(readFileSync(file, "utf8"));

if (!isMainThread) {
  const { file, index, worker, shared } = workerData as { file: string; index: number; worker: number; shared: Shared };
  const { machines } = (await import(Bun.pathToFileURL(file).href)) as { machines: Machine<unknown>[] };
  await work(machines[index], worker, shared);
} else if (import.meta.main) {
  let failed = false;
  for (const area of new Set(process.argv.slice(2).map((file) => dirname(dirname(resolve(file)))))) {
    for (const path of new Bun.Glob("**/*.{ts,tsx}").scanSync(area)) {
      if (path.includes("node_modules") || !pure(join(area, path))) continue;
      const found = impure(join(area, path));
      failed ||= found.length > 0;
      console.log(found.length ? `IMPURE ${relative(process.cwd(), join(area, path))}:\n  ${found.join("\n  ")}` : `ok     ${relative(process.cwd(), join(area, path))} does no I/O`);
    }
  }
  const runs = Number(process.env.EXPLORE_SIMULATE);
  const seed = Number(process.env.EXPLORE_SEED ?? Math.floor(Math.random() * 2 ** 32));
  if (runs) console.log(`simulating ${runs} runs of each, seed ${seed} (EXPLORE_SEED=${seed} runs them again)`);
  for (const file of process.argv.slice(2).map((file) => resolve(file))) {
    const { machines } = (await import(Bun.pathToFileURL(file).href)) as { machines: Machine<unknown>[] };
    for (const [index, machine] of machines.entries()) {
      if (process.env.EXPLORE_FILTER && !machine.name.includes(process.env.EXPLORE_FILTER)) continue;
      const started = performance.now();
      if (runs) {
        // A mutant that survives a simulation says only that it ran too few runs, so only a violation fails it.
        const { steps, first, violated } = simulate(machine, runs, seeded(seed));
        const took = ((performance.now() - started) / 1000).toFixed(1);
        const wrong = !machine.breaks && violated.size > 0;
        failed ||= wrong;
        const what = machine.breaks ? (first ? `, killed in run ${first}` : ", survived") : violated.size ? `, ${violated.size} invariant(s) violated, first in run ${first}` : "";
        console.log(`${wrong ? "BROKEN" : "ok    "} ${machine.name}: ${runs} runs, ${steps} steps, ${took} s${what}`);
        if (!machine.breaks) for (const [invariant, trace] of violated) console.log(`  ${invariant}\n  counterexample:\n    ${trace.join("\n    ")}\n`);
        continue;
      }
      const { states, short, violated } = await search(file, index);
      const took = Math.round((performance.now() - started) / 1000);
      const wrong = short || (machine.breaks ? !violated.size : violated.size > 0);
      failed ||= wrong;
      const what = machine.breaks ? (violated.size ? ", killed, as it must" : ", survived, where it must be killed") : violated.size ? `, ${violated.size} invariant(s) violated` : "";
      console.log(`${wrong ? "BROKEN" : "ok    "} ${machine.name}: ${states} states, ${took} s${short ? ", stopped short" : ""}${what}`);
      for (const [invariant, trace] of violated) console.log(`  ${invariant}\n  counterexample:\n    ${trace.join("\n    ")}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}
