/**
 * Apps' containers where the network's fallback server stands in (`OneCore.Container`): each a Cloudflare Container
 * of its own, beside the fallback server's, from an image `deploy.js` added to this Worker's (`app-<id>`). The fallback
 * server's container reaches them at `http://10.0.0.9`, which its Durable Object has Cloudflare send here (`APPS`):
 *
 * - `POST /start`, `{"name", "image", "port"}`: the container `name` up, from `image`, listening on `port`; answered
 *   once it answers there itself (`AppContainer.start`).
 * - anything under `/c/<name>/`: passed to it, without that start, WebSockets too.
 *
 * Each sleeps once nobody has asked anything of it for `IDLE`, as Cloudflare stops one whose Durable Object hasn't been
 * asked anything meanwhile (an open WebSocket to it doesn't count), so whoever needs it for longer starts it again.
 */
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";

export const APPS = "10.0.0.9:80";
const IDLE = 5 * 60_000;
/** How long a container has to answer on its port once it's started, as a pod's readiness probe allows. */
const UP = 120_000;
/** An app's program, which needs less than a server: half the fallback's memory. */
const INSTANCE = { vcpu: 1, memoryMib: 1024, diskMb: 4000 };

declare global {
  interface FallbackEnv {
    APP_CONTAINER: DurableObjectNamespace<AppContainer>;
  }
}

/** What the fallback server's container asks of `http://10.0.0.9`, passed to the container it names. */
export class Apps extends WorkerEntrypoint<FallbackEnv> {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/start" && request.method === "POST") {
      const { name, image, port } = (await request.json()) as { name: string; image: string; port: number };
      const why = await this.env.APP_CONTAINER.getByName(name).start(image, port);
      return why ? new Response(why, { status: 502 }) : new Response("up");
    }
    const [, c, name, ...rest] = url.pathname.split("/");
    if (c !== "c" || !name) return new Response(`Nothing at ${url.pathname}: an app's container is at /c/<name>/`, { status: 404 });
    return this.env.APP_CONTAINER.getByName(name).fetch(new Request(new URL(`/${rest.join("/")}${url.search}`, url), request));
  }
}

export class AppContainer extends DurableObject<FallbackEnv> {
  /** Starts its container from `image`, listening on `port`, if it isn't running: `null` once it's up, or why it isn't. */
  async start(image: string, port: number) {
    const container = this.ctx.container;
    if (!container?.images[image]) return `The image ${image} isn't on Cloudflare yet: the edge's next deploy adds it`;
    await this.ctx.storage.put("port", port);
    if (!container.running) container.start({ image: container.images[image], instance: INSTANCE, enableInternet: true, env: { PORT: String(port) } });
    await container.setInactivityTimeout(IDLE);
    return await up(container, port);
  }

  async fetch(request: Request) {
    const container = this.ctx.container;
    const url = new URL(request.url);
    const port = await this.ctx.storage.get<number>("port");
    if (!container?.running || !port) return new Response("The app's container isn't running: start it first", { status: 503 });
    await container.setInactivityTimeout(IDLE);
    return container.getTcpPort(port).fetch(new Request(new URL(`${url.pathname}${url.search}`, "http://container"), request));
  }
}

/** Waits for the container to answer on `port`: `null` once it does, or why it didn't. */
async function up(container: Container, port: number) {
  const until = Date.now() + UP;
  let why = "";
  while (Date.now() < until) {
    if (!container.running) return "The app's container stopped as it started";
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
