// Sign-In edge Worker: serves the sign-in page, caches public metadata (discovery, icons, app
// associations) at the colo, handles pure-crypto `Who` RPCs locally when `EDGE_SECRET` is bound,
// and routes database-backed requests to the singleton `SignIn` Durable Object (`store.ts`).
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { durable } from "../../../core/edge/durable.ts";
import BROWSER from "./links/browser-paths.json";
import { ONE_APP, whereFrom } from "./auth.ts";
import {
  attest,
  environmentOpened,
  environmentSealed,
  machine,
  sealedTo,
  secretInfo,
  signMembers,
  token,
  vaultSealed,
  type Signed as SignedCall,
} from "./signed.ts";
import { SignIn, type Signed } from "./store.ts";

export { SignIn };

const signIn = <R extends PromiseLike<unknown>>(call: (stub: DurableObjectStub<SignIn>) => R, repeat = true): Promise<Awaited<R>> =>
  durable<SignIn, Awaited<R>>(env.SIGN_IN, "network", (stub) => Promise.resolve(call(stub)) as Promise<Awaited<R>>, { repeat });

export default {
  fetch: (request: Request, _env, ctx) => handle(request, ctx),
  scheduled: () => signIn((s) => s.expire(), false),
} satisfies ExportedHandler;

async function handle(request: Request, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname in ASSOCIATIONS)
    return cached(request, ctx, async () => Response.json(await ASSOCIATIONS[url.pathname](), { headers: { "cache-control": "public, max-age=3600" } }));
  if (ICONS.includes(url.pathname)) return cached(request, ctx, () => icon(url));
  if (url.pathname === "/manifest.webmanifest") return cached(request, ctx, manifest);
  if (request.method === "GET" && (url.pathname.includes("/.well-known/") || url.pathname === JWKS)) return discovery(url, ctx);
  if (
    url.pathname === "/sign-in/ask" ||
    url.pathname === "/sign-in/mine" ||
    url.pathname === "/sign-in/logo" ||
    url.pathname.startsWith("/sign-in/auth/") ||
    url.pathname.startsWith("/.well-known/")
  ) {
    const where = whereFrom(request);
    const headers = new Headers(request.headers);
    headers.delete("x-one-where");
    // A header carries only ASCII, and a place can be "Bogotá": it's sent percent-encoded.
    if (where) headers.set("x-one-where", encodeURIComponent(where));
    const forwarded = new Request(request, { headers });
    const safeToRetry = request.method === "GET" || request.method === "HEAD";
    return signIn((s) => s.fetch(forwarded), safeToRetry);
  }
  return env.ASSETS.fetch(request);
}

/** Colo cache TTL (seconds) for network branding, icons, manifest, and app associations. */
const COLO = 60;

async function cached(request: Request, ctx: ExecutionContext, make: () => Promise<Response>) {
  if (request.method !== "GET") return make();
  const key = new Request(request.url);
  const kept = await caches.default.match(key);
  if (kept) {
    const answer = new Response(kept.body, kept);
    answer.headers.set("cache-control", answer.headers.get("x-browser-cache") ?? "no-cache");
    answer.headers.delete("x-browser-cache");
    return answer;
  }
  const made = await make();
  if (made.ok) {
    const stored = new Response(made.clone().body, made);
    stored.headers.set("x-browser-cache", made.headers.get("cache-control") ?? "no-cache");
    stored.headers.set("cache-control", `public, max-age=${COLO}`);
    ctx.waitUntil(caches.default.put(key, stored));
  }
  return made;
}

const ASSOCIATIONS: Record<string, () => Promise<unknown>> = {
  "/.well-known/apple-app-site-association": async () => {
    const { apple_app, mac_app } = await signIn((s) => s.network());
    const apps = [...new Set([...env.APPLE_APPS, ...(apple_app ? [apple_app] : []), ...(mac_app ? [mac_app] : [])])];
    return {
      webcredentials: { apps },
      applinks: { details: [{ appIDs: apps, components: [...BROWSER.map((path) => ({ "/": path, exclude: true })), { "/": "/*" }] }] },
    };
  },
  "/.well-known/assetlinks.json": async () => {
    const { android_package } = await signIn((s) => s.network());
    return [...new Set([...env.ANDROID_APPS, ...(android_package ? [android_package] : [])])].map((package_name) => ({
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name, sha256_cert_fingerprints: env.ANDROID_KEYS },
    }));
  },
};

const ICONS = ["/Logo.png", "/Logo-dark.png", "/favicon.ico", "/apple-touch-icon.png"];
const NAMED = 300;

async function icon(url: URL) {
  const { icon, logo } = await signIn((s) => s.network());
  const picture = { "/Logo.png": logo?.light ?? logo?.dark, "/Logo-dark.png": logo?.dark ?? logo?.light }[url.pathname] ?? icon;
  if (!picture) {
    const ones = await env.ASSETS.fetch(new Request(new URL(url.pathname === "/Logo-dark.png" ? "/Logo.png" : url.pathname, url)));
    const response = new Response(ones.body, ones);
    response.headers.set("x-network-logo", "none");
    return response;
  }
  const png = Uint8Array.from(atob(picture.png), (char) => char.charCodeAt(0));
  return new Response(png, { headers: { "content-type": "image/png", "cache-control": `public, max-age=${NAMED}` } });
}

async function manifest() {
  const { name, icon } = await signIn((s) => s.network());
  const icons = [{ src: "/apple-touch-icon.png", sizes: `${icon?.size ?? 180}x${icon?.size ?? 180}`, type: "image/png" }];
  return Response.json({ name: name ?? ONE_APP, start_url: "/", display: "standalone", icons }, { headers: { "content-type": "application/manifest+json", "cache-control": `public, max-age=${NAMED}` } });
}

const JWKS = "/sign-in/auth/jwks";
const DISCOVERED = 60;

async function discovery(url: URL, ctx: ExecutionContext) {
  const version = `"${env.VERSION.id}"`;
  const kept = `${url.origin}${url.pathname}`;
  const fresh = async () => {
    const answer = await signIn((s) => s.fetch(new Request(kept)));
    if (!answer.ok) return answer;
    const answered = new Response(answer.body, answer);
    answered.headers.set("cache-control", `public, max-age=${DISCOVERED}`);
    answered.headers.set("etag", version);
    answered.headers.set("date", new Date().toUTCString());
    const stored = new Response(answered.clone().body, answered);
    stored.headers.set("cache-control", "public, max-age=31536000");
    await caches.default.put(kept, stored);
    return answered;
  };
  const found = await caches.default.match(kept);
  if (!found) return fresh();
  const age = Date.now() - Date.parse(found.headers.get("date") ?? "");
  if (found.headers.get("etag") !== version || !(age < DISCOVERED * 1000)) ctx.waitUntil(fresh());
  const answer = new Response(found.body, found);
  answer.headers.set("cache-control", `public, max-age=${DISCOVERED}`);
  return answer;
}

/**
 * Service binding entrypoint (`env.WHO`) exposed to `network-edge` and other app edge Workers.
 * Pure crypto methods run locally at the colo when `EDGE_SECRET` is bound; DB-backed methods
 * forward to the singleton `SignIn` Durable Object.
 */
export class Who extends WorkerEntrypoint {
  async who(request: Request): Promise<Signed | { refused: Response }> {
    const url = new URL(request.url);
    const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
    if (!url.pathname.startsWith("/apps/") && !request.headers.has("authorization") && !request.headers.has("cookie")) {
      const challenge = { "www-authenticate": `Bearer resource_metadata="${metadata}"`, "access-control-expose-headers": "WWW-Authenticate" };
      return { refused: Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "missing authorization header" }, id: null }, { status: 401, headers: challenge }) };
    }
    const result = await signIn((s) => s.who(request.url, request.method, Object.fromEntries(request.headers)));
    if ("refused" in result) {
      return { refused: new Response(result.refused.body || null, { status: result.refused.status, headers: result.refused.headers }) };
    }
    return result;
  }

  attest(who: string, device: string, name: string, args: Record<string, unknown>): Promise<SignedCall> {
    return env.EDGE_SECRET ? attest(who, device, name, args) : signIn((s) => s.attest(who, device, name, args));
  }

  signMembers(payload: string): Promise<SignedCall> {
    return env.EDGE_SECRET ? signMembers(payload) : signIn((s) => s.signMembers(payload));
  }

  vaultOpened(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean) {
    return signIn((s) => s.vaultOpened(artifact, field, sealed, signed, moving));
  }

  vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number) {
    return env.EDGE_SECRET ? vaultSealed(artifact, field, value, hosts, made) : signIn((s) => s.vaultSealed(artifact, field, value, hosts, made));
  }

  vaultToCloud(artifact: string, field: string, transferSealed: string, signed: unknown) {
    return signIn((s) => s.vaultToCloud(artifact, field, transferSealed, signed));
  }

  spent(key: string) {
    return signIn((s) => s.spent(key), false);
  }

  environmentSealed(name: string, value: string) {
    return env.EDGE_SECRET ? environmentSealed(name, value) : signIn((s) => s.environmentSealed(name, value));
  }

  environmentOpened(name: string, sealed: string) {
    return env.EDGE_SECRET ? environmentOpened(name, sealed) : signIn((s) => s.environmentOpened(name, sealed));
  }

  sleepAfter() {
    return signIn((s) => s.sleepAfter());
  }

  /** What an assistant shows of the network: its name, and the side of its icon in pixels (the manifest's, `manifest`). */
  async about() {
    const { name, icon } = await signIn((s) => s.network());
    return { name: name ?? ONE_APP, size: icon?.size ?? 180 };
  }

  typedOpened(sealed: string, signed: unknown, owner: string) {
    return signIn((s) => s.typedOpened(sealed, signed, owner));
  }

  sealedTo(device: string, xWing: string, about: string, data: string) {
    return env.EDGE_SECRET ? sealedTo(device, xWing, about, data) : signIn((s) => s.sealedTo(device, xWing, about, data));
  }

  machine() {
    return env.EDGE_SECRET ? machine() : signIn((s) => s.machine());
  }

  keysOpened(keyed: string, slot: string, server: string, published: string, signed: unknown) {
    return signIn((s) => s.keysOpened(keyed, slot, server, published, signed));
  }

  secretOpened(sealed: string, server: string, published: string, signed: unknown, owner: string) {
    return signIn((s) => s.secretOpened(sealed, server, published, signed, owner));
  }

  wrapEdgeSecret(xWing: string, signer: string, check: string) {
    return signIn((s) => s.wrapEdgeSecret(xWing, signer, check), false);
  }

  secretInfo() {
    return env.EDGE_SECRET ? secretInfo() : signIn((s) => s.secretInfo());
  }

  owners(): Promise<string[]> {
    return signIn((s) => s.owners());
  }

  devices(user?: string): Promise<{ id: string; who: string; name: string; command: string | null }[]> {
    return signIn((s) => s.devices(user));
  }

  memberData() {
    return signIn((s) => s.memberData());
  }

  token(device: string): Promise<string> {
    return env.EDGE_SECRET ? token(device) : signIn((s) => s.token(device));
  }

  device(origin: string, device: string): Promise<Signed | null> {
    return signIn((s) => s.device(origin, device));
  }

  move(message: { op: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
    return signIn((s) => s.move(message), false);
  }
}
