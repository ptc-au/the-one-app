// The network's edge, one Worker at the network's address: each request goes where the first part of its path says,
// to a piece here (`paths.json`), an app's part (`PARTS`, which `edge.js` makes from each app's `edge/package.json`),
// or the web client's files, whose page answers any other page a browser goes to (an app's place, `/settings/vault/accounts`:
// `pathOf` in clients/app/page/path.js). The pieces call each other as functions; an app's part is a Worker of its own, bound
// here by `edge.js`, and bound in turn to `Network` and `Own`. The network's servers are reached
// through its tunnel (`origin.ts`), and its relay is run by one of them (`relay/relay.ts`).
import PATHS from "./paths.json";
import mcp from "./mcp/mcp.ts";
import network from "./network.ts";
import relay from "./relay/relay.ts";
import vault from "./vault/worker.ts";
import encryption from "./encryption/worker.ts";
import web, { browsing, page as clientPage } from "./web/web.ts";
import { followCore } from "./updater/core.ts";
import { tallied, type Tally } from "./relay/outage.ts";
import { durable } from "./durable.ts";

export { Network, Own } from "./network.ts";
export { NetworkUpdater } from "./updater/updater.ts";
export { Presence } from "./relay/presence.ts";
export { Relay } from "./relay/forward.ts";
export { DeviceLink } from "./relay/link.ts";
export { Seen } from "./mcp/seen.ts";
export { AppActor, Platform } from "./actor/actor.ts";
export { Encryption } from "./encryption/keeper.ts";
export { Permissions } from "./permissions/permissions.ts";
export { SoftDelete } from "./soft-delete/soft-delete.ts";
export { Vault } from "./vault/vault.ts";
export { Deploy } from "./deploy/deploy.ts";
export { Writes } from "./mcp/writes.ts";
export { Tasks } from "./mcp/tasks.ts";
export { Schedules } from "./mcp/schedules.ts";

/** What `edge.js` gives the edge beside what `wrangler.jsonc` says (`worker-configuration.d.ts`). */
declare global {
  interface Env {
    /** Set only on a local dev network (`edge.js dev`), so Vault's edge can route emulated URLs. */
    BUILDING?: boolean;
    /** The edge's build, as `tooling/version` names the commit it was deployed from. */
    VERSION: string;
    /** Which app's part answers each path's first part, by its binding. */
    PARTS: Record<string, string>;
    /** The web client's files. */
    ASSETS: Fetcher;
    /** The network's HTTPS address (`https://<host>`), set by `deployer/deploy.ts`. */
    ADDRESS?: string;
    /** Where the edge reaches the network's servers: its tunnel's hostname, as `deployer/deploy.ts` names it (`origin.ts`). */
    ORIGIN: string;
    /** The network's tunnel's token, which its servers run their replicas of it with
     * (`core/runtime/src/serve/tunnel.rs`). */
    TUNNEL_TOKEN: string;
    /** Who's here (`relay/presence.ts`). */
    PRESENCE: DurableObjectNamespace<import("./relay/presence.ts").Presence>;
    RELAY: DurableObjectNamespace<import("./relay/forward.ts").Relay>;
    /** Each device's link to the edge, by its key (`relay/link.ts`). */
    LINK: DurableObjectNamespace<import("./relay/link.ts").DeviceLink>;
    /** Each owner's encryption bookkeeping (`encryption/keeper.ts`). */
    ENCRYPTION: DurableObjectNamespace<import("./encryption/keeper.ts").Encryption>;
    /** The apps the network has deployed, as the edge knows them (`deploy/deploy.ts`). */
    DEPLOY: DurableObjectNamespace<import("./deploy/deploy.ts").Deploy>;
    /** The sandboxes, which an app is built in (`deploy/build.ts`); only a network with Cloudflare Containers has them. */
    SANDBOXES: import("./deploy/build.ts").Sandboxes;
    /** Cloudflare Artifacts namespace for the network's Git repositories (`git-repos`). */
    ARTIFACTS?: Artifacts;
    /** The idempotency keys of each person's writes (`mcp/writes.ts`), and each person's tasks (`mcp/tasks.ts`). */
    WRITES: DurableObjectNamespace<import("./mcp/writes.ts").Writes>;
    TASKS: DurableObjectNamespace<import("./mcp/tasks.ts").Tasks>;
    /** The schedules of the apps that run on Workers (`mcp/schedules.ts`). */
    SCHEDULES: DurableObjectNamespace<import("./mcp/schedules.ts").Schedules>;
    /** Where the edge passes the network's relay on to: its relay tunnel's hostname, as `deployer/deploy.ts` names it (`relay/relay.ts`). */
    RELAY_ORIGIN: string;
    /** The network's relay tunnel's token, which the server running the relay runs its connector with
     * (`core/runtime/src/serve/tunnel.rs`). */
    RELAY_TOKEN: string;
  }
}

const PIECES = { mcp, network, relay, vault, encryption };

/** A page a browser goes to that the piece or part its path names doesn't answer is the web client's, as an app's
 * place is there (`/notifications` is Notifications', whose part answers `/notifications/send`). */
async function page(request: Request, env: Env, answer: Response | Promise<Response>): Promise<Response> {
  const answered = await answer;
  return answered.status === 404 && browsing(request) ? clientPage(request, env) : answered;
}

/** A page as it's sent, with `no-transform`, which says it isn't to be changed on its way: Cloudflare adds its Web
 * Analytics beacon to the pages of a zone that has that on (ptcau.app's), which the policy of every page here refuses. */
function unchanged(answer: Response): Response {
  if (!answer.headers.get("content-type")?.startsWith("text/html")) return answer;
  const page = new Response(answer.body, answer);
  page.headers.append("cache-control", "no-transform");
  return page;
}

/** What this isolate has counted of its requests, which tells the network's `Presence` where most fail (`relay/outage.ts`). */
let counted: Tally = { from: 0, ok: 0, failed: 0, reported: 0 };

export default {
  async fetch(request, env, ctx) {
    // The network's servers can't say the edge is failing where they're down, nor where the Worker throws before it
    // reaches them: the edge says it, once an isolate fails most of its requests.
    const failed = (outcome: boolean) => {
      const { kept, report } = tallied(counted, Date.now(), outcome);
      counted = kept;
      if (report) ctx.waitUntil(durable(env.PRESENCE, "network", (presence) => presence.failed()).catch(() => {}));
    };
    try {
      const answer = await handle(request, env, ctx);
      // No server to answer (530, 502, 503, 504) is the network's alert for that (`origin.ts`), not the Worker failing.
      failed(answer.status >= 500 && ![502, 503, 504, 530].includes(answer.status));
      return answer;
    } catch (error) {
      failed(true);
      throw error;
    }
  },
  // Every few minutes, what the core has released, which the network's servers take (`updater/core.ts`).
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(followCore(env));
    // And the network's core apps, taken to the commit this edge was built from, once (`deploy/deploy.ts`).
    ctx.waitUntil(durable(env.DEPLOY, "network", (deploy) => deploy.catchUp()));
    // And the schedules of the apps that run on Workers, found again as apps move here or deploy (`mcp/schedules.ts`).
    ctx.waitUntil(durable(env.SCHEDULES, "network", (schedules) => schedules.wake()));
    // And Presence's 1-minute `one_relay_devices` metric alarm (`relay/presence.ts`).
    ctx.waitUntil(durable(env.PRESENCE, "network", (presence) => presence.ensureMetricAlarm()));
  },
} satisfies ExportedHandler<Env>;

async function handle(request: Request<unknown, IncomingRequestCfProperties>, env: Env, ctx: ExecutionContext): Promise<Response> {
  const first = new URL(request.url).pathname.split("/")[1];
  const piece = PATHS[first as keyof typeof PATHS];
  if (piece) return unchanged(await page(request, env, PIECES[piece as keyof typeof PIECES].fetch(request, env, ctx)));
  const part = env.PARTS[first];
  if (part) {
    // Strip internal-only headers on public requests before forwarding to a part.
    const forwarded =
      request.headers.has("one-internal-telemetry") || request.headers.has("one-internal-edge")
        ? new Request(request, {
            headers: (() => {
              const h = new Headers(request.headers);
              h.delete("one-internal-telemetry");
              h.delete("one-internal-edge");
              return h;
            })(),
          })
        : request;
    return unchanged(await page(request, env, (env[part as keyof Env] as unknown as Fetcher).fetch(forwarded)));
  }
  return unchanged(await web.fetch(request, env));
}
