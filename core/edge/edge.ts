// The network's edge, one Worker at the network's address: each request goes where the first part of its path says,
// to a piece here (`paths.json`), an app's part (`PARTS`, which `edge.js` makes from each app's `edge/package.json`),
// or the web client's files, whose page answers any other page a browser goes to (an app's place, `/settings/vault/accounts`:
// `pathOf` in clients/app/page/path.js). The pieces call each other as functions; an app's part is a Worker of its own, bound
// here by `edge.js`, and bound in turn to `Network`, `Own` and `RelayEntrypoint`. The network's servers are reached
// through its tunnel (`origin.ts`), and its relay is run by one of them (`relay/relay.ts`).
import PATHS from "./paths.json";
import mcp from "./mcp/mcp.ts";
import presigner from "./presigner/presigner.ts";
import relay from "./relay/relay.ts";
import web, { browsing, page as clientPage } from "./web/web.ts";
import { followCore } from "./updater/core.ts";

export { Network, Own, Servers, Changes } from "./presigner/presigner.ts";
export { RelayEntrypoint } from "./relay/relay.ts";
export { NetworkUpdater } from "./updater/updater.ts";
export { Presence } from "./relay/presence.ts";
export { Seen } from "./mcp/seen.ts";

/** What `edge.js` gives the edge beside what `wrangler.jsonc` says (`worker-configuration.d.ts`). */
declare global {
  interface Env {
    /** The edge's build, as `tooling/version` names the commit it was deployed from. */
    VERSION: string;
    /** Which app's part answers each path's first part, by its binding. */
    PARTS: Record<string, string>;
    /** The web client's files. */
    ASSETS: Fetcher;
    /** Where the edge reaches the network's servers: its tunnel's hostname, as `deploy.js` names it (`origin.ts`). */
    ORIGIN: string;
    /** The network's tunnel's token, which its servers run their replicas of it with (`OneCore.Tunnel`). */
    TUNNEL_TOKEN: string;
    /** Who's here (`relay/presence.ts`). */
    PRESENCE: DurableObjectNamespace<import("./relay/presence.ts").Presence>;
    /** Where the edge passes the network's relay on to: its relay tunnel's hostname, as `deploy.js` names it (`relay/relay.ts`). */
    RELAY_ORIGIN: string;
    /** The network's relay tunnel's token, which the server running the relay runs its connector with (`OneCore.Tunnel`). */
    RELAY_TOKEN: string;
  }
}

const PIECES = { mcp, presigner, relay };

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

export default {
  async fetch(request, env, ctx) {
    const first = new URL(request.url).pathname.split("/")[1];
    const piece = PATHS[first as keyof typeof PATHS];
    if (piece) return unchanged(await page(request, env, PIECES[piece as keyof typeof PIECES].fetch(request, env, ctx)));
    const part = env.PARTS[first];
    if (part) return unchanged(await page(request, env, (env[part as keyof Env] as unknown as Fetcher).fetch(request)));
    return unchanged(await web.fetch(request, env));
  },
  // Every few minutes, what the core has released, which the network's servers take (`updater/core.ts`).
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(followCore(env));
  },
} satisfies ExportedHandler<Env>;
