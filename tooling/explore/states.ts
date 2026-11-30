// Runs a pure machine (state and what happened in, new state out) through every state it can reach, and checks what
// must hold of each step and of each state where nothing more can happen. Where `explore.ts` replays requests from
// scratch for each order of their steps, this keeps each state it has seen, as TLC and Stateright do: two orders that
// end in the same state go on as one, so a machine whose steps are messages, many of which commute, stays small. It
// goes depth first and keeps only a 53-bit hash of each state seen, so a check of millions of states fits in a few
// hundred MB (a collision, about 1 in 10^4 at 10 million states, would leave one state's moves unexplored). A check
// gives the machine's first states, what can happen in each (`moves`: its own messages and the world's, each a label
// and the state after), and the rules.
//
//   bun tooling/explore/states.ts core/edge/checks/update.ts [more checks…]
//
// Each checks file exports `machines`. It exits 1 if any rule broke, printing the shortest steps it found that broke
// it, or if a pure module of the area the checks are in reaches the world (`impure` in `explore.ts`).
import { join, relative, dirname, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { impure } from "./explore.ts";

export type Machine<S> = {
  name: string;
  init: S[];
  /** Everything that can happen next, each as what it's called and the state after. */
  moves: (state: S) => [string, S][];
  /** What of a state decides what can happen next, by which two states are one: all of it, where left out. */
  key?: (state: S) => string;
  /** What must hold of each step: a sentence saying what broke, or null. */
  always: (before: S, label: string, after: S) => string | null;
  /** What must hold where nothing more can happen. */
  end?: (state: S) => string | null;
  /** The most states to look at before it says it stopped short. */
  most?: number;
  /**
   * That it must break a rule: a machine that leaves out a promise the code relies on, which shows the rules would
   * see it broken, or the check couldn't tell.
   */
  breaks?: boolean;
};

/** A state's key as a number: 53 bits of its 64-bit hash. */
const hash = (key: string) => Number(Bun.hash.xxHash64(key) & 0x1fffffffffffffn);

/** Every state `machine` reaches: how many, whether it stopped short, and each rule that broke, once, with the shortest steps found that broke it. */
export function search<S>(machine: Machine<S>) {
  const key = machine.key ?? ((state: S) => JSON.stringify(state));
  const seen = new Set<number>();
  const broken = new Map<string, string[]>();
  const most = machine.most ?? 20_000_000;
  const breaks = (rule: string | null, trace: string[]) => {
    if (rule && (!broken.has(rule) || broken.get(rule)!.length > trace.length)) broken.set(rule, trace);
  };
  // The path to where it is: each state on it, its moves, which it's at, and the label that reached the next.
  const stack: { state: S; moves: [string, S][]; at: number }[] = [];
  const labels = () => stack.map(({ moves, at }) => moves[at - 1][0]);
  const enter = (state: S, hashed = hash(key(state))) => {
    seen.add(hashed);
    const moves = machine.moves(state);
    if (!moves.length) breaks(machine.end?.(state) ?? null, labels());
    stack.push({ state, moves, at: 0 });
  };
  for (const state of machine.init) if (!seen.has(hash(key(state)))) enter(state);
  let short = false;
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.at === top.moves.length) {
      stack.pop();
      continue;
    }
    const [label, after] = top.moves[top.at++];
    breaks(machine.always(top.state, label, after), labels());
    const hashed = hash(key(after));
    if (seen.has(hashed)) continue;
    if (seen.size >= most) {
      short = true;
      break;
    }
    enter(after, hashed);
  }
  return { states: seen.size, short, broken };
}

/** Whether `file` is a pure module: one that starts with a `// @pure` line. */
const pure = (file: string) => existsSync(file) && /^(\/\/.*\n)*\/\/ @pure\n/.test(readFileSync(file, "utf8"));

if (import.meta.main) {
  let failed = false;
  for (const area of new Set(process.argv.slice(2).map((file) => dirname(dirname(resolve(file)))))) {
    for (const path of new Bun.Glob("**/*.{ts,tsx}").scanSync(area)) {
      if (path.includes("node_modules") || !pure(join(area, path))) continue;
      const found = impure(join(area, path));
      failed ||= found.length > 0;
      console.log(found.length ? `IMPURE ${relative(process.cwd(), join(area, path))}:\n  ${found.join("\n  ")}` : `ok     ${relative(process.cwd(), join(area, path))} does no I/O`);
    }
  }
  for (const file of process.argv.slice(2)) {
    const { machines } = (await import(Bun.pathToFileURL(file).href)) as { machines: Machine<unknown>[] };
    for (const machine of machines) {
      const { states, short, broken } = search(machine);
      const wrong = short || (machine.breaks ? !broken.size : broken.size > 0);
      failed ||= wrong;
      const what = machine.breaks ? (broken.size ? ", broke as it must" : ", broke nothing, which it must") : broken.size ? `, ${broken.size} rule(s) broken` : "";
      console.log(`${wrong ? "BROKEN" : "ok    "} ${machine.name}: ${states} states${short ? ", stopped short" : ""}${what}`);
      for (const [rule, trace] of broken) console.log(`  ${rule}\n  steps:\n    ${trace.join("\n    ")}\n`);
    }
  }
  process.exit(failed ? 1 : 0);
}
