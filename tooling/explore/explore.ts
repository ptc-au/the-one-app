// Runs real code through every order of its steps that the outside world's promises allow, and checks what must
// always hold after each order. A step is one thing the world could order differently: one D1 statement (`d1.ts`), or
// whatever else a check marks with `step`. Each request of a scenario runs until it reaches a step; the explorer picks
// which waiting step goes next, depth first, replaying the scenario from scratch for each sequence of choices, as
// Concuerror and Shuttle do. A scenario may also let the world cut a request short at a step (`crashes`), as a Worker
// stops when its client goes, so the step and everything after it never run: what it held in memory is gone, and what
// it stored stays. And it may let the network misbehave with an ask of another service (`ask`, as each D1 statement
// is), `loses` times in a run: the ask never arrives (`dropped`), or its answer is lost after it was done (`lost`), or
// it's held up past its caller's timeout and done at any later step (`late`), each heard by the caller as an error; or
// it's done twice, the copy at any later step (`twice`). An answer that's merely slow is any order in which other
// steps go first, which every run tries.
//
//   bun tooling/explore/explore.ts apps/sign-in/edge/checks/qr.ts [more checks…]
//
// It shares each scenario's orders among as many worker threads as the machine has cores, or `EXPLORE_THREADS`.
//
// Each checks file exports `scenarios`. It exits 1 if any rule broke, printing the order that broke it, or if a pure
// module of the area the checks are in (`impure`) reaches the world.
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

/** Which request a step belongs to: each runs in its own async context. */
export const actor = new AsyncLocalStorage<string>();

/** A request the world cut short at a step. */
export class Cut extends Error {}

/** An ask the network didn't answer (`ask`). */
export class Unanswered extends Error {}

type Move = "go" | "cut" | "dropped" | "lost" | "late" | "twice";

/** What a step reads and writes, by name (a table, a key): everything, where a step doesn't say. */
export type Touches = { reads?: string[]; writes?: string[] };

/** Whether two steps may end otherwise in one order than in the other: one writes what the other reads or writes. */
const touch = (a?: Touches, b?: Touches) =>
  !a || !b || !!a.writes?.some((name) => b.reads?.includes(name) || b.writes?.includes(name)) || !!b.writes?.some((name) => a.reads?.includes(name));

/**
 * A step waiting to go, what it touches, and how it's told what the world did: an ask (`answer`, `reads`), or the copy
 * of one the network holds up or sent twice, which `move` does, with no request waiting on it (`network`).
 */
type Waiting = { who: string; label: string; touches?: Touches; move: (move: Move) => void; cut: () => void; answer?: () => unknown; reads?: boolean; network?: true };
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

/** A point where the world may run another request's step first, or cut this request short; `touches` is what it reads and writes. */
export function step(label: string, touches?: Touches): Promise<void> {
  const who = actor.getStore();
  if (!exploring || !who) return Promise.resolve();
  if (who in cut) return Promise.reject(new Cut(label));
  return new Promise((go, fail) => waiting.push({ who, label, touches, move: () => go(), cut: () => fail(new Cut(label)) }));
}

/**
 * An ask of another service, `answer` being what it does there, as one step (`step`): what it answers, or `Unanswered`
 * where the network lost it, lost its answer or held it up past the caller's timeout (`loses`). One held up, or sent
 * twice, is done by the explorer at a later step of its choosing, the request that asked cut short or not. One that
 * only `reads` changes nothing there, so it's only ever answered or not.
 */
export function ask<T>(label: string, answer: () => T, reads = false, touches?: Touches): Promise<Awaited<T>> {
  const who = actor.getStore();
  if (!exploring || !who) return Promise.resolve().then(answer) as Promise<Awaited<T>>;
  if (who in cut) return Promise.reject(new Cut(label));
  return new Promise<Move>((move, fail) => waiting.push({ who, label, touches, move, cut: () => fail(new Cut(label)), answer, reads })).then(async (move) => {
    if (move === "go" || move === "twice") return await answer();
    if (move === "lost") await answer();
    throw new Unanswered(`${label}: the network lost it, or its answer, or held it up past the timeout`);
  });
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
  /** How many asks the network may lose, hold up or send twice in one run. */
  loses?: number;
  /**
   * How often a run may switch away from a request that could go on, for a scenario too big to run every order of,
   * as CHESS's iterative context bounding does: most bugs need only two or three ("Iterative Context Bounding for
   * Systematic Testing of Multithreaded Programs", Musuvathi and Qadeer, 2007).
   */
  switches?: number;
  /** What must hold after every order: a sentence saying what broke, or null. */
  always: (run: Run) => string | null;
};

/**
 * WebCrypto's calls under way, which run on another thread: until each is answered, a request waiting on one isn't
 * at its next step yet, however long a busy machine takes.
 */
let underway = 0;
const subtle = globalThis.crypto.subtle as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
for (const name of ["decrypt", "deriveBits", "deriveKey", "digest", "encrypt", "exportKey", "generateKey", "importKey", "sign", "unwrapKey", "verify", "wrapKey"]) {
  const real = subtle[name].bind(subtle);
  subtle[name] = (...args) => (underway++, real(...args).finally(() => underway--));
}

/**
 * The timers the code set that haven't fired or been cleared: while one is, a run may have more to do in a timer's turn.
 */
const timers = new Set<unknown>();
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;
globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
  const timer = realSetTimeout(() => (timers.delete(timer), run(...args)), ms);
  timers.add(timer);
  return timer;
}) as typeof setTimeout;
globalThis.clearTimeout = ((timer: Parameters<typeof clearTimeout>[0]) => (timers.delete(timer), realClearTimeout(timer))) as typeof clearTimeout;

/**
 * Lets every request run until each is waiting at a step or done. Promises run in the event loop's turns, which
 * `setImmediate` waits for one of; crypto, which runs on another thread, is answered in one of those as it's done; and
 * timers in a timer's turn, which waits about a millisecond: so it's done once no crypto is under way and 20 turns
 * have changed nothing, and then, while a timer the code set is still to fire, a timer's turn has changed nothing.
 */
async function settle() {
  for (let before = -1; ; ) {
    for (let still = 0; still < 20; ) {
      await new Promise((resolve) => setImmediate(resolve));
      if (waiting.length === before && underway === 0) still++;
      else (before = waiting.length), (still = 0);
    }
    if (!timers.size) return;
    await new Promise((resolve) => realSetTimeout(resolve, 0));
    if (waiting.length === before && underway === 0) return;
  }
}

/** A choice: which move of how many, which of them were asleep, and what it took, which a replay must take too. */
type Choice = { pick: number; of: number; asleep: number[]; took: string };

async function run<W>(scenario: Scenario<W>, prefix: { pick: number; took?: string }[]): Promise<Run & { choices: Choice[]; asleep: boolean }> {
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
  let loses = scenario.loses ?? 0;
  let switches = scenario.switches ?? Infinity;
  let last: string | undefined;
  // The steps tried before, at a choice on the way here, in an order that ends as this one does, till one they touch goes.
  let sleep: { who: string; step: string; touches?: Touches }[] = [];
  let asleep = false;
  const order = (w: Waiting) => `${w.who}\0${w.label}`;
  for (;;) {
    await settle();
    if (!waiting.length) break;
    if (asleep) {
      // Every step that's next was tried before, in an order that ends the same: this run goes no further.
      for (const w of waiting.splice(0)) if (!w.network) (cut[w.who] ??= w.label), w.cut();
      continue;
    }
    waiting.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
    // Each waiting step runs next; or, while the world may, is cut short there, or, an ask, misbehaved with by the network.
    // A step of another request where the last one to go could go on switches away from it.
    const switching = (w: Waiting) => w.who !== last && waiting.some((other) => other.who === last);
    const moves = (["go", "cut", "dropped", "lost", "late", "twice"] as const).flatMap((move) =>
      waiting
        .filter((w) => move === "go" || (!w.network && (move === "cut" ? crashes > 0 : loses > 0 && !!w.answer && (move === "dropped" || !w.reads))))
        .filter((w) => switches > 0 || !switching(w))
        .map((w) => [move, w] as const),
    );
    const sleeping = moves.flatMap(([move, w], at) => (move === "go" && sleep.some(({ step }) => step === order(w)) ? [at] : []));
    const { pick, took } = prefix[choices.length] ?? { pick: moves.findIndex((_, at) => !sleeping.includes(at)) };
    if (pick < 0) {
      asleep = true;
      continue;
    }
    const traced = ([move, next]: (typeof moves)[number]) =>
      move === "go" ? `${next.who} ${next.label}` : move === "cut" ? `${next.who} cut at ${next.label}` : `${next.who} ${next.label}, ${move}`;
    if (!moves[pick] || (took !== undefined && traced(moves[pick]) !== took))
      throw new Error(
        `A replay went otherwise than the run it replays, after ${trace.length} steps: the run took ${JSON.stringify(took)}, and the replay could take ${JSON.stringify(moves.map(traced))}. Something the scenario runs isn't the same each time.`,
      );
    choices.push({ pick, of: moves.length, asleep: sleeping, took: traced(moves[pick]) });
    const [move, next] = moves[pick];
    // Two steps that touch nothing of each other's end the same in either order, so only one of their orders is run:
    // each choice puts to sleep the steps tried before it that it doesn't touch, till one that does goes (sleep sets,
    // as Godefroid's "Partial-Order Methods for the Verification of Concurrent Systems" has them, 1996). A request cut
    // short, or an ask dropped or held up, changes nothing another reads then, and an ask lost or sent twice was done as
    // it goes; but each changes what its own request does next, so none of that request's steps stays asleep past it. A
    // run bounded in its switches (`switches`) tries every order: two orders that end the same may have switched a
    // different number of times getting there.
    const tried = moves.slice(0, pick).flatMap(([was, w], at) => (was === "go" && !sleeping.includes(at) ? [{ who: w.who, step: order(w), touches: w.touches }] : []));
    const unchanged = move === "cut" || move === "dropped" || move === "late";
    sleep =
      scenario.switches === undefined
        ? [...sleep, ...tried].filter(({ who, touches }) => (move === "go" || who !== next.who) && (unchanged || !touch(touches, next.touches)))
        : [];
    if (switching(next)) switches--;
    last = next.who;
    waiting.splice(waiting.indexOf(next), 1);
    trace.push(traced([move, next]));
    if (move === "cut") {
      crashes--;
      cut[next.who] = next.label;
      next.cut();
      continue;
    }
    if (move !== "go") loses--;
    if (move === "late" || move === "twice") {
      const { answer } = next;
      // Done whatever it does, its request gone or not, and heard by nobody.
      const land = () => Promise.resolve().then(answer).catch(() => {});
      waiting.push({ who: next.who, label: `${next.label}, lands ${move === "late" ? "late" : "again"}`, touches: next.touches, move: () => void land(), cut: () => {}, network: true });
    }
    next.move(move);
  }
  await all;
  exploring = false;
  if (scenario.after && !asleep) await scenario.after(world, results);
  return { trace, cut, results, world, choices, asleep };
}

/** Every order of `scenario`'s steps: how many there were, and each rule that broke, once, with an order that broke it. */
export const explore = <W>(scenario: Scenario<W>) => share(scenario, []);

/** A prefix of choices, each pick with the step it took, which a replay must take too, and the last pick to try. */
type Prefix = { pick: number; took?: string }[];

/**
 * The orders under `prefix`, each choice from its length on tried every way. Between runs, where another worker asks
 * for a share (`split`), it's handed the picks not tried yet at the earliest choice from the floor that has any, each the
 * prefix of a share of its own, and this one goes on from the choice after that. Which steps sleep at a choice follows
 * from the picks before it alone, so a share runs the orders this one would have.
 */
async function share<W>(scenario: Scenario<W>, prefix: Prefix, split?: { asked: () => boolean; give: (prefixes: Prefix[]) => void }) {
  const broken = new Map<string, Run>();
  let orders = 0;
  let floor = prefix.length;
  // The picks at a choice not tried yet and not asleep.
  const awake = ({ pick, of, asleep }: Choice) => Array.from({ length: of - pick - 1 }, (_, at) => pick + 1 + at).filter((at) => !asleep.includes(at));
  const before = (choices: Choice[], at: number) => choices.slice(0, at).map(({ pick, took }) => ({ pick, took }));
  for (;;) {
    const r = await run(scenario, prefix);
    // A run whose every next step was asleep ends as one already run did.
    if (!r.asleep) {
      orders++;
      const rule = scenario.always(r);
      if (rule && !broken.has(rule)) broken.set(rule, r);
    }
    if (split?.asked()) {
      const at = r.choices.findIndex((choice, at) => at >= floor && awake(choice).length > 0);
      split.give(at < 0 ? [] : awake(r.choices[at]).map((pick) => [...before(r.choices, at), { pick }]));
      if (at >= 0) floor = at + 1;
    }
    // The next pick at the latest choice from the floor that has one that isn't asleep, each pick before it with the step it took.
    let i = r.choices.length - 1;
    while (i >= floor && !awake(r.choices[i]).length) i--;
    if (i < floor) break;
    prefix = [...before(r.choices, i), { pick: awake(r.choices[i])[0] }];
  }
  return { orders, broken };
}

/**
 * Every order of the scenario at `index` of `file`, shared among `threads` workers, as TLC and Stateright search on
 * each core: each runs the orders under a prefix it's given, and when one is idle with nothing left to give out, a busy
 * one is asked to hand over what it hasn't tried at its earliest choice that has any (work stealing), so each order is
 * run once, by one of them, and they count the orders one explorer does. Of the orders that broke a rule, the shortest.
 */
async function shared(file: string, index: number, threads: number) {
  const workers = Array.from({ length: threads }, () => new Worker(new URL(import.meta.url), { workerData: { file, index } }));
  const queue: Prefix[] = [[]];
  const ready = new Set<number>();
  const busy = new Set<number>();
  const asked = new Set<number>();
  // A busy worker that had none to give is on its last share's last picks.
  const dry = new Set<number>();
  const broken = new Map<string, { trace: string[]; answers: string }>();
  let orders = 0;
  try {
    await new Promise<void>((done, fail) => {
      const dispatch = () => {
        for (const worker of ready) {
          if (busy.has(worker) || !queue.length) continue;
          busy.add(worker), dry.delete(worker);
          workers[worker].postMessage({ job: queue.shift() });
        }
        const idle = ready.size - busy.size;
        if (ready.size === threads && !busy.size && !queue.length && !asked.size) return done();
        for (const worker of [...busy].filter((worker) => !asked.has(worker) && !dry.has(worker)).slice(0, Math.max(0, idle - asked.size)))
          asked.add(worker), workers[worker].postMessage({ split: true });
      };
      workers.forEach((each, worker) => {
        each.on("error", fail);
        each.on("message", (message) => {
          if (message.ready) ready.add(worker);
          if (message.work) {
            asked.delete(worker);
            if (!message.work.length) dry.add(worker);
            queue.push(...message.work);
          }
          if (message.done) {
            busy.delete(worker);
            orders += message.done.orders;
            for (const [rule, trace, answers] of message.done.broken as [string, string[], string][])
              if (!broken.has(rule) || broken.get(rule)!.trace.length > trace.length) broken.set(rule, { trace, answers });
          }
          dispatch();
        });
      });
    });
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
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

if (!isMainThread) {
  // A worker of `shared`: it runs each share it's given, telling between runs whether it was asked for one.
  const { file, index } = workerData as { file: string; index: number };
  const { scenarios } = (await import(Bun.pathToFileURL(file).href)) as { scenarios: Scenario[] };
  let working = false;
  let asked = false;
  parentPort!.on("message", async (message) => {
    if (message.split && !working) parentPort!.postMessage({ work: [] });
    else if (message.split) asked = true;
    if (!message.job) return;
    working = true;
    const split = {
      asked: () => {
        const was = asked;
        asked = false;
        return was;
      },
      give: (work: Prefix[]) => parentPort!.postMessage({ work }),
    };
    const { orders, broken } = await share(scenarios[index], message.job, split);
    working = false;
    parentPort!.postMessage({ done: { orders, broken: [...broken].map(([rule, r]) => [rule, r.trace, JSON.stringify(r.results)]) } });
  });
  parentPort!.postMessage({ ready: true });
} else if (import.meta.main) {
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
  // Each scenario's orders are shared among as many workers as the machine has cores, or `EXPLORE_THREADS`.
  const threads = Number(process.env.EXPLORE_THREADS) || availableParallelism();
  for (const file of process.argv.slice(2).map((file) => resolve(file))) {
    const { scenarios } = (await import(Bun.pathToFileURL(file).href)) as { scenarios: Scenario[] };
    for (const [index, scenario] of scenarios.entries()) {
      const started = performance.now();
      const { orders, broken } =
        threads > 1
          ? await shared(file, index, threads)
          : await explore(scenario).then(({ orders, broken }) => ({ orders, broken: new Map([...broken].map(([rule, r]) => [rule, { trace: r.trace, answers: JSON.stringify(r.results) }])) }));
      const took = Math.floor((performance.now() - started) / 1000);
      console.log(`${broken.size ? "BROKEN" : "ok    "} ${scenario.name}: ${orders} orders, ${took} s${broken.size ? `, ${broken.size} rule(s) broken` : ""}`);
      for (const [rule, { trace, answers }] of broken) {
        failed = true;
        console.log(`  ${rule}\n  order:\n    ${trace.join("\n    ")}\n  answers: ${answers}\n`);
      }
    }
  }
  process.exit(failed ? 1 : 0);
}
