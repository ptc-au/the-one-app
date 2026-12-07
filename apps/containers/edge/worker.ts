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
  NETWORK: { verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null> };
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

export class Sandbox extends DurableObject<Env> {
  /** The commands started here and not yet collected, by their id. */
  #runs = new Map<string, { ran: Ran; ended: Promise<void> }>();
  /** When it was last asked to do something. A new instance of this object (it's reset where its code is updated) counts as a use. */
  #used = Date.now();

  /**
   * Counts an ask as use, and has `alarm` look at it again `idle` ms on. Containers' `setInactivityTimeout` left build
   * sandboxes running for hours after their last ask (7 Dec), so the stop is ours: an alarm lives in storage, through a reset.
   */
  async #use(idle: number) {
    this.#used = Date.now();
    if ((await this.ctx.storage.get("idle")) !== idle) await this.ctx.storage.put("idle", idle);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(this.#used + idle);
  }

  /** Stops it where nothing has asked it anything for `idle`, and looks again when that will be. */
  async alarm() {
    if (!this.ctx.container?.running) return;
    const due = this.#used + ((await this.ctx.storage.get<number>("idle")) ?? 0);
    if (due > Date.now()) await this.ctx.storage.setAlarm(due);
    else await this.stop();
  }

  #container() {
    const container = this.ctx.container;
    if (!container) throw new Refused("This network's edge has no containers: it is a local network's");
    return container;
  }

  /** Whether it runs. */
  state() {
    return refused(async () => ({ running: this.#container().running }));
  }

  /**
   * Asks for it to start if it isn't running, and answers at once, before it's up (`ready` says when): a first start
   * pulls the image, longer than a server waits. It's stopped once nothing has asked it to do anything for `idle` ms
   * (`state` and `ready` only look, and don't count).
   */
  start(size: keyof typeof SIZES, idle: number) {
    return refused(async () => {
      const container = this.#container();
      if (!container.running) container.start({ image: container.images.sandbox, instance: { ...SIZES[size], diskMb: 8000 }, enableInternet: true });
      await this.#use(idle);
      return { running: true };
    });
  }

  /** Whether a program runs in it yet, waiting for that for `WAIT` at most. */
  ready() {
    return refused(async () => {
      const up = this.#up().exec(["true"]).then(() => true);
      return { ready: await Promise.race([up, scheduler.wait(WAIT).then(() => false)]) };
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
      await this.#use(idle);
      const process = await container.exec(["sh", "-c", command], { cwd: dir ?? "/workspace" });
      const ran: Ran = { exit: null, stdout: "", stderr: "" };
      const ended = Promise.all([tail(process.stdout, (text) => (ran.stdout = text)), tail(process.stderr, (text) => (ran.stderr = text)), process.exitCode.then((exit) => (ran.exit = exit))]).then(() => {});
      this.ctx.waitUntil(ended.catch(() => {}));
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
    await this.#use(idle);
    await Promise.race([found.ended, scheduler.wait(WAIT)]);
    if (found.ran.exit !== null) this.#runs.delete(run);
    return { ...found.ran, ...(found.ran.exit === null ? { run } : {}) };
  }

  /** A file's bytes, as base64, up to `limit`. */
  read(path: string, limit: number, idle: number) {
    return refused(async () => {
      const container = this.#up();
      await this.#use(idle);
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
      await this.#use(idle);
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
    ready: () => sandbox.ready(),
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
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const what = pathname.replace(/^\/containers\//, "");
    if (request.method !== "POST" || what === pathname) return problem(404, "Sandboxes are asked at /containers/<what>, by a POST");
    const body = await request.text();
    if (request.headers.get("one-internal-edge") !== "1") {
      return problem(403, "Only the network's edge runs sandboxes");
    }
    const { id, ...a } = JSON.parse(body) as { id: string } & Ask;
    if (typeof id !== "string" || id === "") return problem(400, "Say which sandbox, by `id`");
    const all = asks(env, id, a);
    if (!Object.hasOwn(all, what)) return problem(404, `A sandbox is asked ${Object.keys(all).join(", ")}, not ${what}`);
    return Response.json(await all[what as keyof typeof all]());
  },
} satisfies ExportedHandler<Env>;
