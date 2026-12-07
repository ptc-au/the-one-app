// Builds an app in the network's sandbox: the `cloudflare` machine's Linux container (`apps/containers/edge`), which the edge
// reaches through its `SANDBOXES` binding, with the tools an app is built with (`job/job.ts`, and what `edge.js` packs in
// `deploy-tools.tgz`) and git. Only for what has no machine of its own to build on: the App Store's apps, a push to a repo
// of the network's Git Repos, an update pressed in an app, and a deploy asked to (`--sandbox`). Everything else is built
// where it's deployed from (`clients/cli/src/local.rs`).
// One sandbox, kept warm between deploys (it's stopped after `IDLE` of none, and its tools are put in again as it starts),
// builds one app at a time. What each step makes is read back as files.
// An untrusted app (one from the App Store or another outside repo) is built in a sandbox of its own, removed when it's done,
// so it can't see what another build left, or leave anything for the next.

const SANDBOX = "deploy";
/** How long the build sandbox stays up with no work (the sandbox's own alarm stops it, `alarm` in `apps/containers/edge/worker.ts`). Short, because it bills by the minute while up and deploys come in bursts. */
const IDLE = 10 * 60 * 1000;
/** A build is given what Bun needs to bundle and Vite to build a page. */
const SIZE = "medium";
/** How many times, each waiting up to ten seconds, a sandbox is asked whether it's running: a first start pulls its image. */
const READY = 36;
/** The most of a file read back, in bytes. */
const LIMIT = 48 * 1024 * 1024;

/** The sandboxes a part of the edge gives (`Sandboxes` in `apps/containers/edge/worker.ts`). */
export type Sandboxes = {
  ask(id: string, what: string, a: Record<string, unknown>): Promise<Record<string, any>>;
};

/** Something wrong with what's being deployed, which the person is told as it is. */
export class Refused extends Error {}

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** A job's folder in the sandbox, and what runs in it. */
export class Job {
  readonly folder: string;
  readonly #sandbox: string;
  /** With `fresh`, the job gets a sandbox of its own, which `remove` takes away. */
  constructor(private env: Env, id: string, fresh = false) {
    this.folder = `/workspace/jobs/${id}`;
    this.#sandbox = fresh ? `${SANDBOX}-${id}` : SANDBOX;
  }

  #ask(what: string, a: Record<string, unknown> = {}) {
    if (!this.env.SANDBOXES) throw new Error("the build sandbox isn't bound");
    return this.env.SANDBOXES.ask(this.#sandbox, what, { idle: IDLE, ...a }).then((answer) => {
      if (typeof answer.refused === "string") throw new Error(`the sandbox: ${answer.refused}`);
      return answer;
    });
  }

  /** Runs `command` (`sh -c`) and waits for it, as long as it takes: what it printed, and how it ended. */
  async exec(command: string): Promise<{ exit: number; stdout: string; stderr: string }> {
    let answer = await this.#ask("exec", { command });
    while (answer.exit === null) answer = await this.#ask("wait", { run: answer.run });
    return answer as { exit: number; stdout: string; stderr: string };
  }

  /** Runs `command`, and says why where it failed. */
  async must(what: string, command: string): Promise<string> {
    const { exit, stdout, stderr } = await this.exec(command);
    if (exit !== 0) throw new Error(`${what}: ${stderr.trim()} ${stdout.trim()}`.trim());
    return stdout;
  }

  /** Starts the sandbox where it isn't running, waiting until a program runs in it. */
  async start(): Promise<void> {
    if (!(await this.#ask("state")).running) await this.#ask("start", { size: SIZE });
    for (let tries = 0; !(await this.#ask("ready")).ready; tries++) if (tries >= READY) throw new Error("the sandbox didn't start");
  }

  /** The tools an app is built with, `tools` as a `.tgz`, put in the sandbox with what they install where it hasn't them already. */
  async tools(tools: Uint8Array): Promise<void> {
    const hash = hex(await crypto.subtle.digest("SHA-256", tools));
    if ((await this.must("the tools", "cat /workspace/tools/.hash 2>/dev/null || true")).trim() === hash) return;
    await this.write("/workspace/tools.tgz", tools);
    await this.must(
      "the tools weren't installed",
      `set -e; cd /workspace; rm -rf tools; mkdir tools; tar -xzf tools.tgz -C tools; cd tools; pids=""
       for dir in v8/bundle v8/check ui/build job; do (cd $dir && bun install --frozen-lockfile --production) & pids="$pids $!"; done
       for pid in $pids; do wait $pid; done; echo ${hash} > .hash`,
    );
  }

  /** Makes the job's folder, empty. */
  async make(): Promise<void> {
    await this.must("the job's folder", `rm -rf ${this.folder} && mkdir -p ${this.folder}`);
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    await this.#ask("write", { path, data: bytes.toBase64() });
  }

  /** A file of the job's folder, or `null` where it has none. */
  async read(name: string): Promise<Uint8Array | null> {
    if (!this.env.SANDBOXES) throw new Error("the build sandbox isn't bound");
    const got = await this.env.SANDBOXES.ask(this.#sandbox, "read", { path: `${this.folder}/${name}`, limit: LIMIT, idle: IDLE });
    if (typeof got.refused === "string") return /no such file|ENOENT/i.test(got.refused) ? null : fail(got.refused);
    return Uint8Array.fromBase64(got.data);
  }

  /** Runs `job.ts <step>` on the folder, and gives why it didn't end well: a refusal of the app, as the person is told it. */
  async step(step: "fetch" | "build"): Promise<void> {
    await this.must(`${step}`, `cd /workspace && bun tools/job/job.ts ${step} ${this.folder}`);
    const done = JSON.parse(new TextDecoder().decode((await this.read("done.json")) ?? new Uint8Array()) || "{}") as { error?: string; refused?: boolean };
    if (done.error !== undefined) throw done.refused ? new Refused(done.error) : new Error(done.error);
  }

  /** Removes the job's folder, which holds a clone and a build. */
  async clear(): Promise<void> {
    await this.exec(`rm -rf ${this.folder}`).catch(() => {});
  }

  /** Stops the sandbox and forgets it, its files gone: for a job made `fresh`. */
  async remove(): Promise<void> {
    await this.#ask("remove");
  }
}

function fail(why: string): never {
  throw new Error(`the sandbox: ${why}`);
}
