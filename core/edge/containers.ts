// The network's containers on Cloudflare, those it has one of whichever server asks (`OneCore.Container`'s `network`),
// which the fallback's Worker runs (`fallback/apps.ts`, `CONTAINERS`), for the network's servers alone:
//
// - `/containers/start`, `/stop`, `/running`: passed there as they are, each signed by a server's key as any ask
//   (`ask.ts`), over its body as it came.
// - `/containers/<key>/<at>/<signature>/c/<name>/...`: passed to the container `name`, by a presigned address, as S3's
//   presigned URLs are: `key`'s signature over `/containers/c/<name>` and `at` (ms), as an ask with no body, good for
//   as long as an ask is (`FRESH`), so a server adds its own paths to the address it was given.
import { signedBy, verifiedKey, unsigned, isKey, FRESH } from "./ask.ts";
import { reader, servers } from "./presigner/presigner.ts";

declare global {
  interface Env {
    /** The fallback's Worker's apps' containers, where it's deployed (`deploy.js`). */
    CONTAINERS?: Fetcher;
  }
}

const refuse = (status: number, why: string) => new Response(why, { status });

export default {
  async fetch(request, env) {
    if (!env.CONTAINERS) return refuse(503, "The network has no containers on Cloudflare: its fallback server isn't deployed");
    const url = new URL(request.url);
    const [, , first, at, signature, c, name, ...rest] = url.pathname.split("/");
    const body = ["GET", "HEAD"].includes(request.method) ? null : new Uint8Array(await request.arrayBuffer());
    let key: string | null;
    let path: string;
    if (isKey(first)) {
      const fresh = Math.abs(Date.now() - Number(at)) <= FRESH;
      key = c === "c" && name && fresh && (await signedBy(first, signature, `one/ask/1\n/containers/c/${name}\n${at}\n`)) ? first : null;
      path = `/c/${name}/${rest.join("/")}`;
    } else {
      key = await verifiedKey(request, body ?? "");
      path = url.pathname.replace(/^\/containers/, "");
    }
    if (!key) return unsigned(request);
    if (!(await servers(reader(env))).includes(key)) return refuse(403, "Only the network's own servers use its containers");
    const headers = new Headers(request.headers);
    for (const signed of ["one-key", "one-at", "one-signature", "one-token"]) headers.delete(signed);
    return env.CONTAINERS.fetch(new URL(path + url.search, "http://apps"), { method: request.method, headers, body });
  },
} satisfies ExportedHandler<Env>;
