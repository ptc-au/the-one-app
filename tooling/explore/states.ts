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
// Each checks file exports `machines`. It exits 1 if any invariant was violated, printing the shortest counterexample
// it found, or if a pure module of the area the checks are in does I/O (`impure` in `explore.ts`).
import { join, relative, dirname, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { impure } from "./explore.ts";

export type Machine<S> = {
  name: string;
  init: S[];
  /** Everything that can happen next, each as what it's called and the state after. */
  moves: (state: S) => [string, S][];
  /** What of a state decides what can happen next, by which two states are one: all of it, where left out, whatever order its fields were set in. */
  key?: (state: S) => string;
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
  return { states: Math.min(Atomics.load(counts, COUNT), most), short: Atomics.load(counts, STOP) === 1, violated };
}

/** A state as its key, all of it, whatever order its fields were set in. */
const canonical = (state: unknown) =>
  JSON.stringify(state, (_, value) => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : value));

/** One worker: depth first from what it's given, giving away the moves nearest the start of its path to one that's idle. */
async function work<S>(machine: Machine<S>, worker: number, { table: buffer, counts: countsBuffer }: Shared) {
  const table = new BigInt64Array(buffer);
  const counts = new Int32Array(countsBuffer);
  const mask = table.length - 1;
  const most = machine.most ?? 20_000_000;
  const key = machine.key ?? canonical;
  /** Whether the state is new, entering its hash in the table if so: linear probing, by compare-and-swap. */
  const enters = (state: S) => {
    const hash = BigInt.asIntN(64, Bun.hash.xxHash64(key(state))) || 1n;
    for (let at = Number(hash & BigInt(mask)); ; at = (at + 1) & mask) {
      const there = Atomics.compareExchange(table, at, 0n, hash);
      if (there === 0n) return Atomics.add(counts, COUNT, 1) < most || (Atomics.store(counts, STOP, 1), false);
      if (there === hash) return false;
    }
  };
  const violated = new Map<string, string[]>();
  const breaks = (invariant: string | null, trace: () => string[]) => {
    if (invariant && (!violated.has(invariant) || violated.get(invariant)!.length > trace().length)) violated.set(invariant, trace());
  };
  // The path to where it is: the steps to the first state on it, and each state on it with its moves.
  let start: string[] = [];
  let stack: Frame<S>[] = [];
  const path = (frames: number) => [...start, ...stack.slice(0, frames).map(({ moves, at }) => moves[at - 1][0])];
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
  for (const file of process.argv.slice(2).map((file) => resolve(file))) {
    const { machines } = (await import(Bun.pathToFileURL(file).href)) as { machines: Machine<unknown>[] };
    for (const [index, machine] of machines.entries()) {
      if (process.env.EXPLORE_FILTER && !machine.name.includes(process.env.EXPLORE_FILTER)) continue;
      const started = performance.now();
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
