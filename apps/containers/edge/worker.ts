// Containers' edge function: the `cloudflare` machine. A server acting for the network asks it (`/containers/<what>`, a
// JSON body) to run a Linux sandbox for someone: each is a Durable Object and the Container it starts, from the image
// the deploy put in the account's registry (`sandbox/`). A command is started and then waited for, each ask for at most
// `WAIT`, as a server gives the edge only 15 seconds to answer (`core/runtime/src/bindings/edge.rs`).
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { Files } from "@cloudflare/sandbox";
import { problem } from "../../../core/edge/status.ts";

/** What a sandbox's size, as Containers names them, is: a whole vCPU is billed only as it's used, memory by the second it's on. */
const SIZES = { small: { vcpu: 1, memoryMib: 1024 }, medium: { vcpu: 2, memoryMib: 4096 }, large: { vcpu: 4, memoryMib: 8192 } } as const;
/** The most of what a command printed that's kept, the end of each, where errors usually are, as Containers' `exec` gives back. */
const KEPT = 64 * 1024;
/** How long an ask waits for a command, under the 15 seconds a server gives the edge. */
const WAIT = 10_000;

interface Env {
  SANDBOX: DurableObjectNamespace<Sandbox>;
  /** The hash of the image each class of this part runs, where it's deployed (`edge.js`). */
  IMAGES?: { Sandbox: string };
  NETWORK: { verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>; servers(): Promise<string[]> };
}

/** What a command printed and how it ended, while it runs: `exit` is null until it ends. */
type Ran = { exit: number | null; stdout: string; stderr: string };

/** The end of what `stream` gives, as text, kept as it arrives. */
function tail(stream: ReadableStream<Uint8Array> | null | undefined, into: (text: string) => void): Promise<void> {
  if (!stream) return Promise.resolve();
  let kept = new Uint8Array(0);
  return stream.pipeTo(
    new WritableStream({
      write(chunk) {
        const joined = new Uint8Array(kept.length + chunk.length);
        joined.set(kept);
        joined.set(chunk, kept.length);
        kept = joined.length > KEPT ? joined.subarray(joined.length - KEPT) : joined;
        into(new TextDecoder().decode(kept));
      },
    }),
  );
}

/** What a call does, or why it can't, as a refusal the server says to the person as it is. */
const refused = <T>(run: () => Promise<T>): Promise<T | { refused: string }> =>
  run().catch((error) => {
    if (error instanceof Refused) return { refused: error.message };
    throw error;
  });

/** The default PATH in the sandbox image (`sandbox/Dockerfile`), kept when `env` is given without one. */
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** How long a sandbox started by `output` stays warm before sleeping, in ms. */
const OUTPUT_IDLE = 10 * 60_000;

export class Sandbox extends DurableObject<Env> {
  /** The commands started here and not yet collected, by their id. */
  #runs = new Map<string, { ran: Ran; ended: Promise<void> }>();
  /** In-flight boot of the container so concurrent `output` calls wait on one start. */
  #starting?: Promise<void>;

  #container() {
    const container = this.ctx.container;
    if (!container) throw new Refused("This network's edge has no containers: it is a local network's");
    return container;
  }

  /** Ensures the container is running and ready to `exec`, refreshing its inactivity timeout. */
  async #ensureRunning(size: keyof typeof SIZES, idle: number) {
    const container = this.#container();
    if (!container.running) {
      container.start({ image: container.images.sandbox, instance: { ...SIZES[size], diskMb: 8000 }, enableInternet: true });
      this.#starting = (async () => {
        try {
          await (await container.exec(["true"])).exitCode;
        } finally {
          this.#starting = undefined;
        }
      })();
    }
    if (this.#starting) await this.#starting;
    await container.setInactivityTimeout(idle);
    return container;
  }

  /** Runs `cmd` with exact binary `stdin`, `cwd` and `env`, returning `{ code, stdout, stderr }` as raw bytes. */
  async output(
    cmd: string[],
    options: { cwd?: string; env?: Record<string, string>; stdin?: Uint8Array; size?: keyof typeof SIZES; idle?: number } = {},
  ): Promise<{ code: number; stdout: Uint8Array; stderr: Uint8Array }> {
    const container = await this.#ensureRunning(options.size ?? "medium", options.idle ?? OUTPUT_IDLE);
    const stdin =
      options.stdin && options.stdin.byteLength > 0
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(options.stdin!);
              controller.close();
            },
          })
        : undefined;
    const env = options.env && Object.keys(options.env).length > 0 ? { PATH: DEFAULT_PATH, ...options.env } : undefined;
    const process = await container.exec(cmd, {
      cwd: options.cwd ?? "/workspace",
      env,
      stdin,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await process.output();
    return { code: out.exitCode, stdout: new Uint8Array(out.stdout), stderr: new Uint8Array(out.stderr) };
  }

  /** Whether it runs. */
  state() {
    return refused(async () => ({ running: this.#container().running }));
  }

  /**
   * Asks for it to start if it isn't running, and answers at once, before it's up (`ready` says when): a first start
   * pulls the image, longer than a server waits. Cloudflare is asked to stop it once nobody has asked anything of it for
   * `idle` ms, as it does for a Durable Object that's inactive (`setInactivityTimeout`), which is set again at each ask.
   */
  start(size: keyof typeof SIZES, idle: number) {
    return refused(async () => {
      const container = this.#container();
      if (!container.running) container.start({ image: container.images.sandbox, instance: { ...SIZES[size], diskMb: 8000 }, enableInternet: true });
      // It's set once the container is up, which `start` doesn't wait for.
      this.ctx.waitUntil(container.setInactivityTimeout(idle));
      return { running: true };
    });
  }

  /** Whether a program runs in it yet, waiting for that for `WAIT` at most. */
  ready(idle: number) {
    return refused(async () => {
      const container = this.#up();
      const up = container.exec(["true"]).then(() => true);
      const ready = await Promise.race([up, scheduler.wait(WAIT).then(() => false)]);
      if (ready) await container.setInactivityTimeout(idle);
      return { ready };
    });
  }

  #up() {
    const container = this.#container();
    if (!container.running) throw new Refused("It isn't running: `start` starts it, with its files gone");
    return container;
  }

  /** Starts `command` with `sh -c`, and waits for it for `WAIT` at most. */
  exec(command: string, dir: string | undefined, idle: number) {
    return refused(async () => {
      const container = this.#up();
      await container.setInactivityTimeout(idle);
      const process = await container.exec(["sh", "-c", command], { cwd: dir ?? "/workspace" });
      const ran: Ran = { exit: null, stdout: "", stderr: "" };
      const ended = Promise.all([tail(process.stdout, (text) => (ran.stdout = text)), tail(process.stderr, (text) => (ran.stderr = text)), process.exitCode.then((exit) => (ran.exit = exit))]).then(() => {});
      const run = crypto.randomUUID();
      this.#runs.set(run, { ran, ended });
      return this.#waited(run, idle);
    });
  }

  wait(run: string, idle: number) {
    return refused(() => this.#waited(run, idle));
  }

  /** What `run` has printed, once it ends or after `WAIT`: with its id, to wait for it again, until it's ended. */
  async #waited(run: string, idle: number): Promise<Ran & { run?: string }> {
    const found = this.#runs.get(run);
    if (!found) throw new Refused("That command is gone: the sandbox was restarted, or it was collected");
    await this.#container().setInactivityTimeout(idle);
    await Promise.race([found.ended, scheduler.wait(WAIT)]);
    if (found.ran.exit !== null) this.#runs.delete(run);
    return { ...found.ran, ...(found.ran.exit === null ? { run } : {}) };
  }

  /** A file's bytes, as base64, up to `limit`. */
  read(path: string, limit: number, idle: number) {
    return refused(async () => {
      const container = this.#up();
      await container.setInactivityTimeout(idle);
      const file = await refusing(() => new Files(container).readFile(path));
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length > limit) throw new Refused(`${path} is ${bytes.length} bytes, over the ${limit} that's given back`);
      return { data: base64(bytes), size: bytes.length };
    });
  }

  /** Writes `data` (base64) to `path`, replacing it. */
  write(path: string, data: string, idle: number) {
    return refused(async () => {
      const container = this.#up();
      await container.setInactivityTimeout(idle);
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      await refusing(() => new Files(container).writeFile(path, bytes));
      return { size: bytes.length };
    });
  }

  /** Stops it now, its files gone. */
  async stop() {
    const container = this.ctx.container;
    if (container?.running) await container.destroy();
    this.#runs.clear();
    return {};
  }

  /** Stops it and forgets it. */
  async remove() {
    await this.stop();
    await this.ctx.storage.deleteAll();
    return {};
  }
}

/** Something the person asked that can't be done, which the server says as it is. */
class Refused extends Error {}

/** A file operation's refusal (`ENOENT`, `EACCES`), said as a refusal and not a failure. */
async function refusing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error && error.name === "SandboxFileError") throw new Refused(error.message);
    throw error;
  }
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** What a sandbox is asked, by its id: each is what the Durable Object of that name does. */
type Ask = { command: string; dir?: string; run: string; path: string; limit: number; data: string; size: keyof typeof SIZES; idle: number };

function asks(env: Env, id: string, a: Ask) {
  const sandbox = env.SANDBOX.getByName(id);
  return {
    state: () => sandbox.state(),
    start: () => sandbox.start(a.size, a.idle),
    ready: () => sandbox.ready(a.idle),
    exec: () => sandbox.exec(a.command, a.dir, a.idle),
    wait: () => sandbox.wait(a.run, a.idle),
    read: () => sandbox.read(a.path, a.limit, a.idle),
    write: () => sandbox.write(a.path, a.data, a.idle),
    stop: () => sandbox.stop(),
    remove: () => sandbox.remove(),
  };
}

/** The sandboxes as another Worker of the network's edge asks them, bound to it by `edge.js` (`package.json`'s `bindings`): the edge
 * itself holds no signing key a server's ask is made with, and a binding is the only way to this entrypoint. */
export class Sandboxes extends WorkerEntrypoint<Env> {
  #named(id: string) {
    return this.env.IMAGES ? `${id}-${this.env.IMAGES.Sandbox}` : id;
  }

  /** What the sandbox `id` does for `what` (`state`, `start`, `ready`, `exec`, `wait`, `read`, `write`, `stop`, `remove`). A sandbox is named
   * by its image too, as a container Cloudflare is running keeps the image it started with when another is deployed: one with a new image
   * is a new sandbox, and the old one stops by itself, idle. */
  ask(id: string, what: string, a: Partial<Ask>) {
    const all = asks(this.env, this.#named(id), a as Ask);
    if (!Object.hasOwn(all, what)) throw new Error(`A sandbox is asked ${Object.keys(all).join(", ")}, not ${what}`);
    return all[what as keyof typeof all]();
  }

  /** Runs `cmd` inside the sandbox `id`, starting it if needed, with exact binary `stdin`, `stdout` and `stderr`. */
  output(
    id: string,
    cmd: string[],
    options?: { cwd?: string; env?: Record<string, string>; stdin?: Uint8Array; size?: keyof typeof SIZES; idle?: number },
  ) {
    return this.env.SANDBOX.getByName(this.#named(id)).output(cmd, options);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const what = pathname.replace(/^\/containers\//, "");
    if (request.method !== "POST" || what === pathname) return problem(404, "Sandboxes are asked at /containers/<what>, by a POST");
    const body = await request.text();
    const server = await env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);
    if (!server || !(await env.NETWORK.servers()).includes(server)) return problem(403, "Only a server acting for the network runs sandboxes");
    const { id, ...a } = JSON.parse(body) as { id: string } & Ask;
    if (typeof id !== "string" || id === "") return problem(400, "Say which sandbox, by `id`");
    const all = asks(env, id, a);
    if (!Object.hasOwn(all, what)) return problem(404, `A sandbox is asked ${Object.keys(all).join(", ")}, not ${what}`);
    return Response.json(await all[what as keyof typeof all]());
  },
} satisfies ExportedHandler<Env>;
