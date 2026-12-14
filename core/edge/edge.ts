// Main edge Worker at the network's address: routes requests to built-in pieces (`paths.json`),
// app edge Workers (`PARTS`), or static web client assets, and runs periodic maintenance crons.
import PATHS from "./paths.json";
import mcp from "./mcp/mcp.ts";
import relay from "./relay/relay.ts";
import vault from "./vault/worker.ts";
import privacy from "./privacy/privacy.ts";
import support from "./support/support.ts";
import web, { browsing, page as clientPage } from "./web/web.ts";
import { tallied, type Tally } from "./relay/outage.ts";
import { durable, transient } from "./durable.ts";
import { SCHEDULES } from "./mcp/schedules.ts";
import { failing } from "./ask.ts";
import { withAccessScope } from "./access.ts";
import { withSpans } from "./trace.ts";

export { Network, Own } from "./network.ts";
export { Presence } from "./relay/presence.ts";
export { Relay } from "./relay/forward.ts";
export { DeviceLink } from "./relay/link.ts";
export { AppActor } from "./actor/actor.ts";
export {
  AccessBinding,
  AppsBinding,
  ArtifactsBinding,
  AssetsBinding,
  BlobsBinding,
  DevicesBinding,
  EdgeBinding,
  EventsBinding,
  FetchBinding,
  GitBinding,
  HooksBinding,
  ImagesBinding,
  NetworkBinding,
  NotifyBinding,
  PushBinding,
  TelemetryBinding,
  UsersBinding,
  WebhooksBinding,
} from "./actor/bindings.ts";
export { Encryption } from "./encryption/keeper.ts";
export { Permissions } from "./permissions/permissions.ts";
export { SoftDelete } from "./soft-delete/soft-delete.ts";
export { Vault } from "./vault/vault.ts";
export { Deploy } from "./deploy/deploy.ts";
export { Writes } from "./mcp/writes.ts";
export { Tasks } from "./mcp/tasks.ts";
export { Schedules } from "./mcp/schedules.ts";

declare global {
  interface Env {
    /** Set only on a local dev network (`edge.js dev`), so Vault's edge can route emulated URLs. */
    BUILDING?: boolean;
    /** Build version string from `tooling/version`. */
    VERSION: string;
    /** Map from first path segment to bound app edge Worker name. */
    PARTS: Record<string, string>;
    /** Static web client and UI library assets. */
    ASSETS: Fetcher;
    /** Network HTTPS origin (`https://<host>`), set by `wrangler-deploy.ts`. */
    ADDRESS?: string;
    /** Device presence and outage alerting (`relay/presence.ts`). */
    PRESENCE: DurableObjectNamespace<import("./relay/presence.ts").Presence>;
    /** Hibernating iroh-relay Durable Object (`relay/forward.ts`). */
    RELAY: DurableObjectNamespace<import("./relay/forward.ts").Relay>;
    /** Per-device WebSocket link (`relay/link.ts`). */
    LINK: DurableObjectNamespace<import("./relay/link.ts").DeviceLink>;
    /** Per-owner encryption key bookkeeping (`encryption/keeper.ts`). */
    ENCRYPTION: DurableObjectNamespace<import("./encryption/keeper.ts").Encryption>;
    /** Deployed apps index and build coordinator (`deploy/deploy.ts`). */
    DEPLOY: DurableObjectNamespace<import("./deploy/deploy.ts").Deploy>;
    /** Sandbox runner for building apps (`deploy/build.ts`). */
    SANDBOXES?: import("./deploy/build.ts").Sandboxes;
    /** The part that makes the pictures an app's `env.IMAGES` asks for (`images/worker.ts`). */
    IMAGES: {
      run(args: unknown, blobs: Uint8Array[]): Promise<{ head: unknown; bytes?: Uint8Array }>;
    };
    /** Cloudflare Artifacts namespace for `git-repos`. */
    ARTIFACTS?: Artifacts;
    /** Write idempotency and MCP Tasks Durable Objects. */
    WRITES: DurableObjectNamespace<import("./mcp/writes.ts").Writes>;
    TASKS: DurableObjectNamespace<import("./mcp/tasks.ts").Tasks>;
    /** Scheduled app jobs (`mcp/schedules.ts`). */
    SCHEDULES: DurableObjectNamespace<import("./mcp/schedules.ts").Schedules>;
  }
}

const PIECES = { mcp, relay, vault, privacy, support };

async function page(request: Request, env: Env, answer: Response | Promise<Response>): Promise<Response> {
  const answered = await answer;
  return answered.status === 404 && browsing(request) ? clientPage(request, env) : answered;
}

function unchanged(answer: Response): Response {
  if (!answer.headers.get("content-type")?.startsWith("text/html")) return answer;
  const page = new Response(answer.body, answer);
  page.headers.append("cache-control", "no-transform");
  return page;
}

let counted: Tally = { from: 0, ok: 0, failed: 0, reported: 0 };

export default {
  async fetch(request, env, ctx) {
    const failed = (outcome: boolean) => {
      const { kept, report } = tallied(counted, Date.now(), outcome);
      counted = kept;
      if (report) ctx.waitUntil(durable(env.PRESENCE, "network", (presence) => presence.failed()).catch(() => {}));
    };
    try {
      const answer = await withAccessScope(() => withSpans(() => handle(request, env, ctx)));
      failed(answer.status >= 500);
      return answer;
    } catch (error) {
      failing(error);
      failed(true);
      throw error;
    }
  },
  scheduled(_controller, env, ctx) {
    // Cloudflare doesn't try `waitUntil` again. A call whose connection to its object broke was already tried again by
    // `durable`, and the next minute's run does it, so it's logged and not thrown; anything else is, and shows as it did.
    // https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
    const later = (work: Promise<unknown>) =>
      ctx.waitUntil(
        work.catch((error) => {
          failing(error);
          if (!transient(error) || (error as { overloaded?: boolean }).overloaded) throw error;
        }),
      );
    later(durable(env.DEPLOY, "network", (deploy) => deploy.catchUp()));
    later(durable(env.SCHEDULES, SCHEDULES, (schedules) => schedules.wake()));
  },
} satisfies ExportedHandler<Env>;

async function handle(request: Request<unknown, IncomingRequestCfProperties>, env: Env, ctx: ExecutionContext): Promise<Response> {
  const first = new URL(request.url).pathname.split("/")[1];
  const piece = PATHS[first as keyof typeof PATHS];
  if (piece) return unchanged(await page(request, env, PIECES[piece as keyof typeof PIECES].fetch(request, env, ctx)));
  const part = env.PARTS[first];
  if (part) {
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
