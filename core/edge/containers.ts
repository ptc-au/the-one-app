// The network's containers on Cloudflare, those it has one of whichever server asks (`OneCore.Container`'s `network`),
// which the fallback's Worker runs (`fallback/apps.ts`, `CONTAINERS`): what a server of the network asks under
// `/containers/` is passed there, as `/start`, `/stop`, `/running` and `/c/<name>/...`, signed by its key as any ask
// (`ask.ts`) over its body as it came. Nobody else's.
import { verifiedKey, unsigned } from "./ask.ts";
import { reader, servers } from "./presigner/presigner.ts";

declare global {
  interface Env {
    /** The fallback's Worker's apps' containers, where it's deployed (`deploy.js`). */
    CONTAINERS?: Fetcher;
  }
}

export default {
  async fetch(request, env) {
    if (!env.CONTAINERS) return new Response("The network has no containers on Cloudflare: its fallback server isn't deployed", { status: 503 });
    const body = new Uint8Array(await request.arrayBuffer());
    const key = await verifiedKey(request, body);
    if (!key) return unsigned(request);
    if (!(await servers(reader(env))).includes(key)) return new Response("Only the network's own servers use its containers", { status: 403 });
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    for (const signed of ["one-key", "one-at", "one-signature", "one-token"]) headers.delete(signed);
    return env.CONTAINERS.fetch(new URL(url.pathname.replace(/^\/containers/, "") + url.search, "http://apps"), {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? null : body,
    });
  },
} satisfies ExportedHandler<Env>;
