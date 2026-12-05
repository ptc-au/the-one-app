// An app run on the real runtime for the model checker, as Miniflare runs workerd: `core/runtime`'s `explore` binary,
// its engine, scheduler, bindings and SQLite, where every answer from outside is a step the model checker controls.
// Each binding the server would do (`env.APPS`, `env.BLOBS`, `env.SECRETS`, `fetch`, …) is an `ask` (a timer is a
// `step`), labelled with what it is (`apps.call`, `blobs.put`, `fetch`, `sleep`) and answered by the run's `answers`;
// one only reading (`blobs.get`, `apps.list`) is only ever answered or not. `Date.now()` is the model checker's clock
// and randomness is seeded by the run, so every run of the same choices is the same.
//
//   const rt = runtime(new URL("..", import.meta.url).pathname);   // the app's v8 folder, once per checks file
//   world: async () => (await rt.reset({ "apps.call": (args) => ({}) }), {}),
//   requests: { handle: () => rt.call("handle", { item: "Key" }, { subject: ALICE, caller }) },
//
// Each worker thread of the model checker has its own runtime, and each run its own databases.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { actor, ask, busy, Cut, step } from "./explore.ts";

/** Who a binding's call is for and from, as the server is told. */
export type Asker = { subject: string | null; caller: Record<string, any> | null };

/** What answers a binding, by its label: what the server would give, or an error it would throw. */
export type Answers = Record<string, (args: any, asker: Asker) => unknown>;

/** The bindings that only read, which the network may lose but never does twice. */
const READS = /\.(get|head|list|open|collect)$|^(apps\.(list|deployed|skills|readSkill)|network\.(servers|active|firstOwner|edge)|devices\.(list|owner)|users\.firstOwner|assets\.fetch)$/;

/** Who made a call, as `ctx.caller` has it (`one.d.ts`'s `Caller`), and whose data it's for. */
export type As = { subject?: string | null; caller?: Record<string, unknown> | null };

/** A failure as the runtime says it: its class's name, message and, for a `StatusError`, its code and reason. */
export class Failed extends Error {
  code?: string;
  reason?: string;
  constructor(why: { name?: string; message?: string; code?: string; reason?: string }) {
    super(why.message ?? "failed");
    this.name = why.name ?? "Error";
    this.code = why.code;
    this.reason = why.reason;
  }
}

const root = resolve(import.meta.dir, "../..");

/** The `explore` binary, built once for what it's built from (`tooling/cached-build`), in the main thread. */
function binary() {
  if (!process.env.EXPLORE_RUNTIME) {
    const built = Bun.spawnSync([join(root, "tooling/cached-build"), "core/runtime", "--bin", "explore"], { cwd: root, stderr: "pipe" });
    if (!built.success) throw new Error(`building the runtime: ${built.stderr}`);
    process.env.EXPLORE_RUNTIME = built.stdout.toString().trim();
  }
  return process.env.EXPLORE_RUNTIME;
}

/** The app's build, as a deploy makes it, once per checks run: the main thread's, which its workers take. */
function build(folder: string, app: string) {
  const name = `EXPLORE_BUILD_${app.replace(/\W/g, "_")}`;
  if (process.env[name] && existsSync(process.env[name])) return process.env[name];
  const archive = join(tmpdir(), `explore-${app}-${createHash("sha256").update(`${folder}${process.pid}`).digest("hex").slice(0, 12)}.zip`);
  const made = Bun.spawnSync([binary(), "build", folder, app, archive], { stderr: "pipe" });
  if (!made.success) throw new Error(`building ${app}: ${made.stderr}`);
  process.env[name] = archive;
  return archive;
}

export class Runtime {
  readonly app: string;
  /** What the app says of itself (`defineApp`, its tools and triggers). */
  described: any;
  #archive: string;
  #process?: ReturnType<typeof Bun.spawn>;
  #started?: Promise<void>;
  #seq = 0;
  #idle = 0;
  #next = 0;
  #waiting = new Map<number, { resolve: (value: any) => void; reject: (why: unknown) => void }>();
  /** Which request each call is, by its id. */
  #who = new Map<number, string | undefined>();
  #answers: Answers = {};
  #loaded?: (described: any) => void;

  constructor(app: string, archive: string) {
    this.app = app;
    this.#archive = archive;
  }

  /** Its process, started at its first run: a thread that hands its runs to workers never starts one. */
  #start() {
    this.#started ??= (async () => {
      this.#process = Bun.spawn([binary()], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
      this.#read();
      busy.add(() => this.#idle !== this.#seq);
      const loaded = new Promise<any>((done) => (this.#loaded = done));
      this.#send({ load: { app: this.app, archive: this.#archive } });
      const { described, error } = await loaded;
      if (error) throw new Error(`loading ${this.app}: ${error}`);
      this.described = described;
    })();
    return this.#started;
  }

  /** A new run: no task, no actor's instance, empty databases, randomness from `seed`, and these answers. */
  async reset(answers: Answers = {}, seed = 0) {
    await this.#start();
    this.#answers = answers;
    for (const { reject } of this.#waiting.values()) reject(new Error("the run ended"));
    this.#waiting.clear();
    this.#who.clear();
    this.#send({ reset: { seed } });
    return this.#settled();
  }

  /** Calls a query or mutation, as `as` asks: what it returned, or a `Failed` it threw. */
  call(fn: string, args: unknown = {}, as: As = {}) {
    return this.#call({ call: { app: this.app, function: fn, args, subject: as.subject ?? null, caller: as.caller ?? null } });
  }

  /** Sends a message to the app's database Actor for `key` (its subject, or `network`). */
  message(key: string, method: string, args: unknown[] = [], as: As = {}) {
    const actor = { class: this.described.app.database, name: key };
    return this.#call({ call: { app: this.app, actor, function: method, args, subject: as.subject ?? key, caller: as.caller ?? null } });
  }

  /** Rings `key`'s database's alarm, as a server does where it's due by now: whether it was. */
  async alarm(key: string): Promise<boolean> {
    const rang = await this.#call({ alarm: { app: this.app, key } });
    return rang?.rang !== false;
  }

  /** Runs SQL in `key`'s database outside any call, as the scenario's own look or setup: its rows. */
  async sql<T = Record<string, any>>(key: string, query: string, ...params: unknown[]): Promise<T[]> {
    return (await this.#call({ sql: { app: this.app, key, sql: query, params } })).rows;
  }

  /** When `key`'s database's alarm is set for, in ms, or null. */
  async getAlarm(key: string): Promise<number | null> {
    return (await this.#call({ sql: { app: this.app, key, sql: "select 1", params: [] } })).alarm;
  }

  #call(command: Record<string, any>) {
    const id = ++this.#next;
    const [kind] = Object.keys(command);
    command[kind].id = id;
    this.#who.set(id, actor.getStore());
    return new Promise<any>((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#send(command);
    });
  }

  #settled() {
    return new Promise<void>((done) => {
      const check = () => (this.#idle === this.#seq ? done() : setImmediate(check));
      check();
    });
  }

  #send(command: Record<string, any>) {
    command.seq = ++this.#seq;
    command.now = Date.now();
    const stdin = this.#process!.stdin as import("bun").FileSink;
    stdin.write(`${JSON.stringify(command)}\n`);
    stdin.flush();
  }

  async #read() {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of this.#process!.stdout as ReadableStream<Uint8Array>) {
      buffered += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        if (line.startsWith("{")) this.#heard(JSON.parse(line));
      }
    }
  }

  #heard(message: any) {
    if (message.idle !== undefined) this.#idle = message.idle;
    else if (message.loaded !== undefined) this.#loaded?.(message);
    else if (message.answer) {
      const { id, ok, value } = message.answer;
      const waiting = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (ok) waiting?.resolve(value);
      else waiting?.reject(new Failed(value));
    } else if (message.binding) this.#binding(message.binding);
  }

  #binding({ id, task, request, name, args, subject, caller }: { id: number; task: number; request: number | null; name: string; args: any } & Asker) {
    const label = name === "platform" ? args.what : name;
    const answer = this.#answers[label];
    const asked = () =>
      name === "sleep"
        ? step(label).then(() => null)
        : ask(label, () => {
            if (!answer) throw new Error(`the scenario gives no answer for ${label}`);
            return answer(args, { subject, caller });
          }, READS.test(label));
    const who = request === null ? undefined : this.#who.get(request);
    (who === undefined ? asked() : actor.run(who, asked)).then(
      (value) => this.#send({ got: { id, task, got: { Value: value ?? null } } }),
      (why) => {
        if (why instanceof Cut) this.#send({ kill: task });
        else this.#send({ got: { id, task, got: { Failed: JSON.stringify({ name: why?.name, message: why?.message ?? String(why), code: why?.code, reason: why?.reason }) } } });
      },
    );
  }
}

const started = new Map<string, Runtime>();

/** The app in `folder` (its `v8/`) on the runtime, one per thread. */
export function runtime(folder: string) {
  folder = resolve(folder);
  const app = basename(dirname(folder));
  let rt = started.get(folder);
  if (!rt) started.set(folder, (rt = new Runtime(app, build(folder, app))));
  return rt;
}
