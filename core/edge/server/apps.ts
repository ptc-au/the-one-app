/**
 * Apps' containers where the network's Cloudflare server stands in: each a Cloudflare Container
 * of its own, beside the Cloudflare server's, from an image `../deployer/deploy.ts` added to this Worker's (`app-<id>`). The Cloudflare server
 * server's container reaches them at `http://10.0.0.9`, which its Durable Object has Cloudflare send here (`APPS`):
 *
 * - `POST /start`, `{"name", "image", "port", "env", "memory", "idle"}`: the container `name` up, from `image`,
 *   listening on `port`, given `env`, with at least `memory` bytes; answered once it answers there itself
 *   (`AppContainer.start`).
 * - `POST /stop`, `{"name"}`: stops it now, if it runs.
 * - `POST /running`, `{"name"}`: `{"running"}`, whether it does, without starting it; that it was asked counts as its
 *   being used.
 * - anything under `/c/<name>/`: passed to it, without that start, WebSockets too.
 *
 * Each sleeps once nobody has asked anything of it for its `idle` ms, as Cloudflare stops one whose Durable Object
 * hasn't been asked anything meanwhile (an open WebSocket to it doesn't count), so whoever needs it for longer starts
 * it again.
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { durable } from "../durable.ts";

export const APPS = "10.0.0.9:80";
/** How long a container has to answer on its port once it's started, as a pod's readiness probe allows. */
const UP = 120_000;
/**
 * A container's size: the memory it asks for, which is billed by the second it's on, and a whole vCPU, which is billed
 * only as it's used (Cloudflare's custom instance types). One of Cloudflare's named types rounds memory up: GreptimeDB's
 * 2 GiB ran on 4 (4 Dec).
 */
const instance = (memory: number) => ({ vcpu: 1, memoryMib: Math.ceil(memory / 1024 ** 2), diskMb: 8000 });
/** How long a container has to stop once it's asked to: GreptimeDB flushes its tables and saves its metadata. */
const STOP = 60_000;
/** The most memory a container on Cloudflare has. */
const MOST = 12 * 1024 ** 3;

declare global {
  interface ServerEnv {
    APP_CONTAINER: DurableObjectNamespace<AppContainer>;
  }
}

/** What the Cloudflare server's container asks of `http://10.0.0.9`, passed to the container it names. */
export class Apps extends WorkerEntrypoint<ServerEnv> {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/start" && request.method === "POST") {
      const { name, ...start } = (await request.json()) as { name: string } & Start;
      const why = await durable(this.env.APP_CONTAINER, name, (app) => app.start(start));
      return why ? new Response(why, { status: 502 }) : new Response("up");
    }
    if (url.pathname === "/stop" && request.method === "POST") {
      const { name } = (await request.json()) as { name: string };
      await durable(this.env.APP_CONTAINER, name, (app) => app.stop());
      return Response.json({});
    }
    if (url.pathname === "/running" && request.method === "POST") {
      const { name } = (await request.json()) as { name: string };
      return Response.json({ running: await durable(this.env.APP_CONTAINER, name, (app) => app.running()) });
    }
    const [, c, name, ...rest] = url.pathname.split("/");
    if (c !== "c" || !name) return new Response(`Nothing at ${url.pathname}: an app's container is at /c/<name>/`, { status: 404 });
    // Its body is read once, so it isn't asked again.
    return durable(this.env.APP_CONTAINER, name, (app) => app.fetch(new Request(new URL(`/${rest.join("/")}${url.search}`, url), request)), { repeat: false });
  }
}

type Start = { image: string; port: number; env?: Record<string, string>; memory?: number; idle?: number };

export class AppContainer extends DurableObject<ServerEnv> {
  /**
   * Starts its container as `start` says, if it isn't running: `null` once it's up, or why it isn't. A server of a
   * version before says only its image and port: 1 GiB, five minutes.
   */
  async start({ image, port, env = {}, memory = 1024 ** 3, idle = 5 * 60_000 }: Start) {
    const container = this.ctx.container;
    if (!container?.images[image]) return `The image ${image} isn't on Cloudflare yet: the edge's next deploy adds it`;
    if (memory > MOST) return `No Cloudflare container has ${memory} bytes of memory`;
    await this.ctx.storage.put({ port, idle });
    let ended: Promise<string> | undefined;
    if (!container.running) {
      container.start({ image: container.images[image], instance: instance(memory), enableInternet: true, env: { ...env, PORT: String(port) } });
      // How it ended, where it does: Cloudflare rejects its monitor with its exit code.
      ended = container.monitor().then(() => "it exited with 0", (error) => String(error));
    }
    await container.setInactivityTimeout(idle);
    return await up(container, port, ended);
  }

  /**
   * Has the container stop as the system stops one (SIGTERM, which GreptimeDB's flushes its tables on), and stops it
   * outright after `STOP`: `destroy()` alone is a kill with no time to stop (`container-sigterm` in
   * `checks/assumptions.ts`).
   */
  async stop() {
    const container = this.ctx.container;
    if (!container?.running) return;
    container.signal(15);
    await Promise.race([container.monitor().then(() => {}, () => {}), scheduler.wait(STOP)]);
    if (container.running) await container.destroy();
  }

  async running() {
    const container = this.ctx.container;
    if (!container?.running) return false;
    await container.setInactivityTimeout((await this.ctx.storage.get<number>("idle")) ?? 5 * 60_000);
    return true;
  }

  async fetch(request: Request) {
    const container = this.ctx.container;
    const url = new URL(request.url);
    const [port, idle] = [await this.ctx.storage.get<number>("port"), await this.ctx.storage.get<number>("idle")];
    if (!container?.running || !port) return new Response("The app's container isn't running: start it first", { status: 503 });
    await container.setInactivityTimeout(idle ?? 5 * 60_000);
    return container.getTcpPort(port).fetch(new Request(new URL(`${url.pathname}${url.search}`, "http://container"), request));
  }
}

/** Waits for the container to answer on `port`: `null` once it does, or why it didn't, with how it `ended` where it did. */
async function up(container: Container, port: number, ended?: Promise<string>) {
  const until = Date.now() + UP;
  let why = "";
  while (Date.now() < until) {
    if (!container.running) return `The app's container stopped as it started: ${(await ended) ?? "it had stopped"}`;
    try {
      await container.getTcpPort(port).fetch("http://container/");
      return null;
    } catch (error) {
      why = String(error);
    }
    // Asked again in a moment, as its program takes a moment to listen.
    await scheduler.wait(200);
  }
  return `The app's container didn't answer on its port ${port} within ${UP / 1000} s: ${why}`;
}
