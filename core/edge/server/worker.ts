// The network's Cloudflare server (`network-server`, `wrangler.jsonc` beside this): one of the network's own servers,
// in a Cloudflare Container, for when none of the others is on, as when the one machine they run on is off. Its
// Durable Object (`Server`) starts it and stops it as `decide.ts` says: while it's used, as a call finds no server
// or the network's timed jobs are due, and not while another server is ready. It's no replica of the network's tunnel, as
// the network's other servers are: the edge passes its calls (`origin.ts`), and the relay's (`relay/relay.ts`) where it
// runs the relay, to the ports of its container as its `fetch()` does (`fetch`), and holds calls meanwhile it's off.
// Its server listens before its apps load (`core/runtime/src/bin/serve.rs`), so the first call it's passed waits for them.
//
// It's a server as any other is (`image/entrypoint.sh`): the first time, it joins the network as one given the network's
// keys, its Worker's secrets, and puts itself on the network's list. Its disk is its image's
// again at every start, so what makes it the same server each time, its keys and its record, `ONE_HOME`'s `key`,
// `network`, `server/state.json` and `server/home/key`, is kept here once it's joined, in the Durable Object's storage,
// and handed to it as it starts (`ONE_IDENTITY`), which it then takes the network's latest build from, and its apps as
// the network's servers compiled them.
//
// Its container runs where its Durable Object is, so the object is made where the network's bucket is (`object`): every
// call a server answers asks the bucket, which a container on another continent waited a round trip for each time
// (San Jose to Oceania, 27 Nov: calls took 4 to 15 times as long as on the network's other servers).
//
// It looks, by its alarm, at who's here as the edge says (`relay/presence.ts`), which is deployed on every network,
// where this is only on one whose account runs Containers: as the edge tells it something changed (`look`), as its last
// look said it would (`decide.ts`'s `next`), and as the Worker's cron says, each minute, whatever it was told, so a word
// lost on the way is late and not lost.
import { DurableObject } from "cloudflare:workers";
import { hex } from "../ask.ts";
import type { Network } from "../network.ts";
import { durable } from "../durable.ts";
import type { Presence } from "../relay/common.ts";
import type { Presence as Here } from "../relay/presence.ts";
import { APPS } from "./apps.ts";
import { decide, IDLE, type Kept } from "./decide.ts";

export { AppContainer, Apps } from "./apps.ts";

declare global {
  interface ServerEnv {
    SERVER: DurableObjectNamespace<Server>;
    PRESENCE: DurableObjectNamespace<Here>;
    NETWORK: Service<Network>;
    /** The network's address, which `../deployer/deploy.ts` gives it. */
    ADDRESS: string;
    /**
     * What a server machine's env file has, as its secrets: the tunnels' tokens, which `../deployer/deploy.ts` gives it. The apps'
     * keys it's given as the network's servers say them, and the bucket's as the edge has them (`Presence.environment`),
     * over what a network's secrets manager puts here (PTC's Infisical syncs the apps' keys).
     */
    TUNNEL_TOKEN: string;
    RELAY_TOKEN: string;
  }
}

/**
 * How long it has to stop once it's asked to, as `one serve run` drains the server as the system stops it (`STOP` in
 * `clients/cli/src/serving.rs`, 20 s, and 10 more for the program), before it's stopped outright.
 */
const STOP = 30_000;
/** Cloudflare's longest inactivity timeout for a container, which it's given each time it's looked at. */
const INACTIVE = 6 * 60 * 60_000;
/**
 * Its size: Cloudflare's most CPU, 4 vCPU, which is billed only as it's used, and 3 GiB of memory, which is billed by
 * the second it's on, whatever's used. On the runtime, PTC's server used at most 2.1 GiB under every app's checks and a
 * backup, and 2.3 GiB as it took a new build (5 Dec, Cloudflare's containersMetricsAdaptiveGroups), where One Core used
 * up to 2.9 GiB; what it writes to its disk counts as memory used. On 1 vCPU and 2 GiB every call took 1.2 s more than
 * on PTC's own machine, at its memory's cap with a Chrome open. It used 2.4 GB of its disk at most.
 */
const INSTANCE = { vcpu: 4, memoryMib: 3072, diskMb: 4000 };
/**
 * How many objects start each new image at once, each on a machine Cloudflare picks: a machine none started it on takes
 * 2 s to start it from the place's cache, where one warm left 1 start in 10 after it on such a machine, and four none
 * in 10, over six machines (PTC, 4 Dec).
 */
const WARMS = 4;
/**
 * The ports its server listens at in its container, which `fetch` passes the edge's requests to: what it answers the edge
 * at, and the network's relay where it runs it. Its server has them fixed (`CLOUDFLARE_ORIGIN_PORT` in
 * `core/runtime/src/serve/presence.rs`), not from its environment: a container started before a release keeps its
 * environment while its server takes that release's build.
 */
const ORIGIN = 8080;
const RELAY = 8081;
/** The server's `ONE_HOME` in its image (`image/Dockerfile`), named here as what's run in it is given none of its environment. */
const HOME = "/data/home";
/** What's kept of a joined server, from its `ONE_HOME`, as a gzipped tar in base64, once its record says it's active. */
const IDENTITY = `cd ${HOME} && jq -e '.server_membership == "active"' server/state.json >/dev/null && tar cz key network server/state.json server/home/key | base64 -w0`;
/** The DER of a PKCS #8 Ed25519 private key, but for its 32-byte seed, which follows. */
const PKCS8 = hex.decode("302e020100300506032b657004220420");

/** The places a Durable Object can be asked to be made in, which are those R2 says its buckets are in (lowercased). */
const PLACES = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"] as const;

/**
 * The Durable Object `name` (the server's, or one that warms its image), made where the network's bucket is, as the
 * edge says (`Network.location`): only its first call is placed by the hint, and none is given where the bucket's place
 * is none of those, as where it's up to Cloudflare.
 */
async function object<R>(env: ServerEnv, call: (server: DurableObjectStub<Server>) => Promise<R>, name = "server") {
  const place = (await env.NETWORK.location())?.toLowerCase();
  return durable(env.SERVER, name, call, { hint: PLACES.find((one) => one === place) });
}

const OWNED = new Set(["ADDRESS", "BUCKET", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY", "TUNNEL_TOKEN", "RELAY_TOKEN"]);
const workerEnvironment = (env: ServerEnv) =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !OWNED.has(entry[0]) && !entry[0].startsWith("ONE_")));

export default {
  async scheduled(_controller, env) {
    const own = workerEnvironment(env);
    if (Object.keys(own).length > 0) await durable(env.PRESENCE, "network", (presence) => presence.seed(own)).catch(() => {});
    await object(env, (server) => server.look());
  },
} satisfies ExportedHandler<ServerEnv>;

export class Server extends DurableObject<ServerEnv> {
  /** Its container, which every Server has (`wrangler.jsonc`). */
  container = this.ctx.container!;

  async alarm() {
    await this.look();
  }

  /**
   * What its server answers the edge's `request` (`origin.ts`, `relay/relay.ts`), at its container's port: the relay's for
   * the relay's own paths, its origin's for every other. Cloudflare's 530, as a tunnel with no replica answers, where
   * it doesn't run, its server isn't listening yet or it doesn't run the relay, or it answers 503, as it does stopping
   * or stepped aside for another server (`Server::refuses`), which the edge's call then asks of the network's tunnel.
   */
  async fetch(request: Request) {
    const none = () => new Response(null, { status: 530 });
    if (!this.container.running) return none();
    const url = new URL(request.url);
    const relay = url.pathname === "/relay" || url.pathname === "/ping";
    const answer = await this.container.getTcpPort(relay ? RELAY : ORIGIN).fetch(new Request(new URL(`${url.pathname}${url.search}`, "http://container"), request)).catch(() => null);
    if (answer?.status !== 503) return answer ?? none();
    await answer.body?.cancel();
    return none();
  }

  /** Whether its container runs, which is starting as much as it is up: the network isn't asleep while it does (`Presence.asleep`). */
  running() {
    return this.container.running;
  }

  /** Whether it's looking, and whether it was told to look while it did. */
  looking = false;
  told = false;

  /**
   * Looks, one at a time, whoever asks (its alarm, its Worker's cron, the edge telling it something changed): one asked
   * while it looks has it look once more when it's done, as what it was told may have come after what that look read.
   */
  async look() {
    if (this.looking) {
      this.told = true;
      return;
    }
    this.looking = true;
    try {
      do {
        this.told = false;
        await this.consider();
      } while (this.told);
    } finally {
      this.looking = false;
    }
  }

  /**
   * Starts the server or stops it as `decide.ts` says, from who's here as the edge says, and keeps what makes it the
   * same server once it's joined. Sets its alarm to the look it says is next, or to none.
   */
  async consider() {
    const { container } = this;
    const { storage } = this.ctx;
    const mine = await storage.get<string>("key");
    // Asked in one call, tunnel first, as where the tunnel has no replica `Presence` takes the servers it lost as gone.
    // Asked while it runs too: aside, it's no replica (`core/runtime/src/serve/tunnel.rs`), so the tunnel losing
    // the server it stepped aside for is seen. Disposed of once it's copied, so the call ends as it answers.
    using looked = await durable(this.env.PRESENCE, "network", (presence) => presence.looked());
    const { tunnel, unserved, servers: listed, sleepAfter, restarting } = looked;
    const servers = listed.filter((key) => key !== mine);
    const here: Record<string, Presence | null> = Object.fromEntries(Object.entries(looked.presence));
    const was = await storage.get<number>(["started", "slept", "served", "starting"]);
    const kept: Kept = { started: was.get("started") ?? null, slept: was.get("slept") ?? null, served: was.get("served") ?? null, starting: was.get("starting") ?? null };
    const { act, kept: keep, why, next } = decide(
      {
        now: Date.now(),
        running: container.running,
        up: !!mine && here[mine]?.server_daemon_status === "running",
        ready: servers.some((key) => here[key]?.server_ready),
        // One the network's update has restarting onto its build is back within seconds.
        restarting: restarting !== null && servers.includes(restarting),
        unserved,
        tunnel,
        called: (mine && here[mine]?.last_call) || null,
        alarms: listed.flatMap((key) => (here[key]?.alarm ? [here[key].alarm] : [])),
        idle: sleepAfter ?? IDLE,
      },
      kept,
    );
    await storage.put(Object.fromEntries(Object.entries(keep).filter(([, at]) => at !== null)));
    await storage.delete(Object.entries(keep).filter(([, at]) => at === null).map(([name]) => name));
    if (act === "start") await this.start(why);
    if (act === "stop") await this.stop(why);
    if (container.running && act !== "stop") {
      // Each look, not only as it starts the container: one it finds running may have none (6 Dec, PTC: for 3.5 h
      // around deploys, GreptimeDB's "error sending request for url (http://10.0.0.9/start)"). The intercept is where
      // its server reaches the apps' containers (`apps.ts`), by this Worker's own entrypoint, which the edge's shared
      // type of `ctx.exports` doesn't know of.
      await container.setInactivityTimeout(INACTIVE);
      await container.interceptOutboundHttp(APPS, (this.ctx.exports as unknown as { Apps: Fetcher }).Apps);
      await this.keep();
      // What its start said, while its server isn't ready: a container's own output reaches no Logpush, so a start
      // that fails before the server is up is read here (`image/entrypoint.sh`).
      if (mine && !here[mine]?.server_ready) console.log(JSON.stringify({ server: "starting", said: await this.said(`tail -n 10 ${HOME}/../start.log`) }));
    }
    if (next !== null) await storage.setAlarm(next);
    else await storage.deleteAlarm();
    // An image's first start in a place takes Cloudflare 5 to 10 s, and a start after it on a machine that has it 0.1 s
    // (PTC, 4 Dec: 4.9 s for a 2 MB image, 7.4 s for this one's 141 MB, then 64 to 87 ms), and a deploy
    // gives the server a new image with each release. So each one it's given is started at once by `WARMS` objects of
    // their own, where the server's first start after a release took 6 to 10 s while calls waited.
    const image = container.images.server;
    if (image !== (await storage.get<string>("warmed"))) {
      await storage.put("warmed", image);
      for (let at = 0; at < WARMS; at++) this.ctx.waitUntil(object(this.env, (server) => server.warm(image), `warm ${at}`));
    }
  }

  /** Starts `image` with nothing run in it, and waits till it has ended, so its place has it for the server's start. */
  async warm(image: string) {
    const started = Date.now();
    this.container.start({ image, instance: INSTANCE, entrypoint: ["true"] });
    await this.container.monitor();
    console.log(JSON.stringify({ server: "warmed", ms: Date.now() - started }));
  }

  /** What `command` printed in its container, or `null` where it failed. */
  async said(command: string) {
    const output = await (await this.container.exec(["bash", "-c", command])).output();
    return output.exitCode === 0 ? new TextDecoder().decode(output.stdout).trim() : null;
  }

  async start(why: string) {
    const identity = await this.ctx.storage.get<string>("identity");
    // What the network's servers say of their environment, as they last started (`/relay/environment`), and the
    // bucket's keys, as the edge gives them, over what its Worker's secrets give.
    const own = workerEnvironment(this.env);
    if (Object.keys(own).length > 0) await durable(this.env.PRESENCE, "network", (presence) => presence.seed(own)).catch(() => {});
    const environment = await durable(this.env.PRESENCE, "network", async (presence) => ({ ...(await presence.environment()) }));
    this.container.start({
      image: this.container.images.server,
      instance: INSTANCE,
      enableInternet: true,
      // It steps aside while another server is ready, so it takes no calls then and stops
      // (`core/runtime/src/serve/presence.rs`).
      // Its environment is a server machine's env file's: every secret of the Worker's, each a string, as its bindings
      // aren't, and what the servers say of theirs.
      env: {
        ...Object.fromEntries(Object.entries(this.env).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[0] !== "ADDRESS")),
        ...environment,
        ONE_ADDRESS: this.env.ADDRESS,
        ONE_CLOUDFLARE: "1",
        ...(identity && { ONE_IDENTITY: identity }),
      },
    });
    console.log(JSON.stringify({ server: "started", why, joined: !!identity, environment: Object.keys(environment).length }));
  }

  /** Has the server drain and stop, as the system stops one (SIGTERM), and stops it outright after `STOP`. */
  async stop(why: string) {
    const { container } = this;
    container.signal(15);
    const stopped = await Promise.race([container.monitor().then(() => true, () => true), scheduler.wait(STOP).then(() => false)]);
    if (!stopped && container.running) await container.destroy();
    console.log(JSON.stringify({ server: "stopped", why, drained: stopped }));
  }

  /**
   * Keeps what makes the server the same server next time, once it's joined, and its key, by which it's told from the
   * others. Until it has joined, says what `one serve on` printed.
   */
  async keep() {
    const { storage } = this.ctx;
    const identity = await this.said(IDENTITY);
    if (!identity) return void console.log(JSON.stringify({ server: "joining", said: await this.said(`tail -n 4 ${HOME}/../joining`) }));
    if (identity === (await storage.get<string>("identity"))) return;
    const seed = Uint8Array.from(atob((await this.said(`base64 -w0 ${HOME}/server/home/key`))!), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("pkcs8", new Uint8Array([...PKCS8, ...seed]), "Ed25519", true, ["sign"]);
    const { x } = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
    const mine = hex.encode(Uint8Array.from(atob(x!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
    await storage.put({ identity, key: mine });
    console.log(JSON.stringify({ server: "kept", key: mine.slice(0, 8) }));
  }
}
