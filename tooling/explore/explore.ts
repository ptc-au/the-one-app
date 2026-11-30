// Runs real code through every order of its steps that the outside world's promises allow, and checks what must
// always hold after each order. A step is one thing the world could order differently: one D1 statement (`d1.ts`), or
// whatever else a check marks with `step`. Each request of a scenario runs until it reaches a step; the explorer picks
// which waiting step goes next, depth first, replaying the scenario from scratch for each sequence of choices, as
// Concuerror and Shuttle do. A scenario may also let the world cut a request short at a step (`crashes`), as a Worker
// stops when its client goes, so the step and everything after it never run.
//
//   bun tooling/explore/explore.ts apps/sign-in/edge/checks/qr.ts [more checks…]
//
// Each checks file exports `scenarios`. It exits 1 if any rule broke, printing the order that broke it, or if a pure
// module of the area the checks are in (`impure`) reaches the world.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/** Which request a step belongs to: each runs in its own async context. */
export const actor = new AsyncLocalStorage<string>();

/** A request the world cut short at a step. */
export class Cut extends Error {}

type Waiting = { who: string; label: string; go: () => void; cut: () => void };
let waiting: Waiting[] = [];
let exploring = false;
/**
 * The requests cut short in this run, by where. One stays cut whatever its code does with the error, as a Worker that
 * stopped runs nothing more: a library that answers an error as a 500, as Better Auth's handler does, takes no step after.
 */
let cut: Record<string, string> = {};

/** Throws `Cut` in a request the world cut short: what it would do next, with no step, it never does. */
export function alive(label: string) {
  const who = actor.getStore();
  if (who && who in cut) throw new Cut(label);
}

/** A point where the world may run another request's step first, or cut this request short. */
export function step(label: string): Promise<void> {
  const who = actor.getStore();
  if (!exploring || !who) return Promise.resolve();
  if (who in cut) return Promise.reject(new Cut(label));
  return new Promise((go, fail) => waiting.push({ who, label, go: () => go(), cut: () => fail(new Cut(label)) }));
}

/**
 * The time as the code reads it, which moves only when a scenario moves it (`clock.jump`), so every run is the same.
 * Workers promise no more: `Date.now()` moves only between I/O
 * (https://developers.cloudflare.com/workers/runtime-apis/performance/).
 */
const RealDate = Date;
const START = RealDate.UTC(2026, 0, 1);
let offset = 0;
class StoppedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length) super(...(args as [number]));
    else super(START + offset);
  }
  static now() {
    return START + offset;
  }
}
globalThis.Date = StoppedDate as DateConstructor;
export const clock = {
  jump(ms: number) {
    offset += ms;
  },
};

export type Run = {
  /** Each step in the order it ran, as `<request> <label>`, and the requests cut short, by where. */
  trace: string[];
  cut: Record<string, string>;
  /** What each request returned, or `{ threw }`. */
  results: Record<string, any>;
  world: any;
};

export type Scenario<World = any> = {
  name: string;
  /** A fresh world for each run. */
  world: () => Promise<World>;
  /** Requests that run at once. */
  requests: Record<string, (world: World) => Promise<any>>;
  /** What runs once they've all ended, with no other request at once (a later poll, a look at the database). */
  after?: (world: World, results: Record<string, any>) => Promise<void>;
  /** How many requests the world may cut short in one run. */
  crashes?: number;
  /** What must hold after every order: a sentence saying what broke, or null. */
  always: (run: Run) => string | null;
};

/**
 * Lets every request run until each is waiting at a step or done. Promises run in the event loop's turns, which
 * `setImmediate` waits for one of; crypto, which runs on another thread, and timers are answered in a timer's turn,
 * which waits about a millisecond: so it's done once 20 turns and then a timer's changed nothing.
 */
async function settle() {
  for (let before = -1; ; ) {
    for (let still = 0; still < 20; ) {
      await new Promise((resolve) => setImmediate(resolve));
      if (waiting.length === before) still++;
      else (before = waiting.length), (still = 0);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (waiting.length === before) return;
  }
}

type Choice = { pick: number; of: number };

async function run<W>(scenario: Scenario<W>, prefix: number[]): Promise<Run & { choices: Choice[] }> {
  offset = 0;
  waiting = [];
  const world = await scenario.world();
  exploring = true;
  const results: Record<string, any> = {};
  cut = {};
  const all = Promise.all(
    Object.entries(scenario.requests).map(([name, request]) =>
      actor.run(name, () =>
        request(world).then(
          (answer) => void (name in cut || (results[name] = answer)),
          (error) => void (name in cut || (results[name] = { threw: String(error?.stack ?? error) })),
        ),
      ),
    ),
  );
  const trace: string[] = [];
  const choices: Choice[] = [];
  let crashes = scenario.crashes ?? 0;
  for (;;) {
    await settle();
    if (!waiting.length) break;
    waiting.sort((a, b) => (a.who < b.who ? -1 : a.who > b.who ? 1 : 0));
    // Each waiting step runs next, or, while the world may still crash one, is cut short there.
    const n = waiting.length;
    const pick = prefix[choices.length] ?? 0;
    choices.push({ pick, of: crashes > 0 ? 2 * n : n });
    const [next] = waiting.splice(pick % n, 1);
    if (pick >= n) {
      crashes--;
      trace.push(`${next.who} cut at ${next.label}`);
      cut[next.who] = next.label;
      next.cut();
    } else {
      trace.push(`${next.who} ${next.label}`);
      next.go();
    }
  }
  await all;
  exploring = false;
  if (scenario.after) await scenario.after(world, results);
  return { trace, cut, results, world, choices };
}

/** Every order of `scenario`'s steps: how many there were, and each rule that broke, once, with an order that broke it. */
export async function explore<W>(scenario: Scenario<W>) {
  const broken = new Map<string, Run>();
  let prefix: number[] = [];
  let orders = 0;
  for (;;) {
    const r = await run(scenario, prefix);
    orders++;
    const rule = scenario.always(r);
    if (rule && !broken.has(rule)) broken.set(rule, r);
    let i = r.choices.length - 1;
    while (i >= 0 && r.choices[i].pick + 1 >= r.choices[i].of) i--;
    if (i < 0) break;
    prefix = [...r.choices.slice(0, i).map((c) => c.pick), r.choices[i].pick + 1];
  }
  return { orders, broken };
}

/** Whether `file` is a pure module: one that starts with a `// @pure` line. */
const pure = (file: string) => existsSync(file) && /^(\/\/.*\n)*\/\/ @pure\n/.test(readFileSync(file, "utf8"));

/** What reaches the world from JavaScript, by name: timers, the network, storage, the page, a clock and randomness. */
const WORLD =
  /(?<![.\w$])(fetch|setTimeout|setInterval|setImmediate|queueMicrotask|performance|crypto|console|process|Bun|Deno|globalThis|self|window|document|navigator|location|localStorage|sessionStorage|indexedDB|caches|WebSocket|XMLHttpRequest|EventSource|BroadcastChannel|Worker|require)\b|\bDate\.now\b|\bnew Date\b(?!\s*\(\s*[^)\s])|\bMath\.random\b|\bimport\(|\bawait\b/g;

/**
 * Each way the pure module `file` reaches the world itself. A pure module holds an area's decisions as step
 * functions: it's handed what happened (an event, with the time and any random values it needs) and returns what to
 * do, so the explorer can give it every order of events. So it imports only other pure modules (and types), and names
 * nothing above.
 */
export function impure(file: string) {
  const text = readFileSync(file, "utf8");
  const transpiler = new Bun.Transpiler({ loader: file.endsWith("x") ? "tsx" : "ts" });
  const imports = transpiler.scanImports(text).filter(({ path }) => !pure(resolve(dirname(file), path)));
  // What runs, without types, comments or strings, which name what doesn't.
  const code = transpiler.transformSync(text).replace(/(["'`])(?:\\.|(?!\1).)*\1/gs, '""');
  return [...imports.map(({ path }) => `imports ${path}, which isn't pure`), ...new Set([...code.matchAll(WORLD)].map(([name]) => `uses ${name}`))];
}

if (import.meta.main) {
  let failed = false;
  // The area of each checks file is the folder its `checks/` is in.
  for (const area of new Set(process.argv.slice(2).map((file) => dirname(dirname(resolve(file)))))) {
    for (const path of new Bun.Glob("**/*.{ts,tsx}").scanSync(area)) {
      if (path.includes("node_modules") || !pure(join(area, path))) continue;
      const found = impure(join(area, path));
      failed ||= found.length > 0;
      console.log(found.length ? `IMPURE ${relative(process.cwd(), join(area, path))}:\n  ${found.join("\n  ")}` : `ok     ${relative(process.cwd(), join(area, path))} does no I/O`);
    }
  }
  for (const file of process.argv.slice(2)) {
    const { scenarios } = (await import(Bun.pathToFileURL(file).href)) as { scenarios: Scenario[] };
    for (const scenario of scenarios) {
      const { orders, broken } = await explore(scenario);
      console.log(`${broken.size ? "BROKEN" : "ok    "} ${scenario.name}: ${orders} orders${broken.size ? `, ${broken.size} rule(s) broken` : ""}`);
      for (const [rule, r] of broken) {
        failed = true;
        console.log(`  ${rule}\n  order:\n    ${r.trace.join("\n    ")}\n  answers: ${JSON.stringify(r.results)}\n`);
      }
    }
  }
  process.exit(failed ? 1 : 0);
}
