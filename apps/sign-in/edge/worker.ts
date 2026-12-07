// Signing in's edge function. It serves the sign-in page and what the page asks (`/sign-in/`), and is the OAuth
// provider that MCP's authorization asks for (`/.well-known`). It says who a request at the network's address is
// from (`Who`), which the network's MCP endpoint asks (`core/edge/mcp/mcp.ts`): an assistant somewhere else with the
// token a person let it have, or a browser signed in here, the web client. It serves the files that let the network's
// apps use its passkeys and open its links (`ASSOCIATIONS`).
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Code, problem, status } from "../../../core/edge/status.ts";
import BROWSER from "./links/browser-paths.json";
import { said } from "./traced.ts";
import { attest, environmentOpened, environmentSealed, keysOpened, machine, mine, owners, peerGrant, sealedTo, secretInfo, secretOpened, spent, token, typedOpened, vaultOpened, vaultSealed, vaultToCloud, type Signed as SignedCall } from "./signed.ts";
import { asked, assistant, at, backupEdgeSecret, browserDevice, DB, expire, keep, network, ONE_APP, who, type Ask, type Auth } from "./auth.ts";

export default {
  fetch: (request: Request, _env, ctx) => said(() => handle(request, ctx)),
  scheduled: () =>
    said(async () => {
      // Each runs to its end whichever fails, as a Worker's work is cut off when its handler's promise settles.
      const done = await Promise.allSettled([keep(), expire()]);
      const failed = done.filter((one) => one.status === "rejected");
      if (failed.length) throw new AggregateError(failed.map((one) => one.reason), `${failed.length} of the ten minutes' jobs failed`);
    }, "cron sign-in"),
} satisfies ExportedHandler;

/** A request to it, whose statements are said in its telemetry line (`said`). */
async function handle(request: Request, ctx: ExecutionContext) {
  const url = new URL(request.url);
  if (url.pathname in ASSOCIATIONS)
    return cached(request, ctx, async () => Response.json(await ASSOCIATIONS[url.pathname](), { headers: { "cache-control": "public, max-age=3600" } }));
  if (ICONS.includes(url.pathname)) return cached(request, ctx, () => icon(url));
  if (url.pathname === "/manifest.webmanifest") return cached(request, ctx, manifest);
  if (request.method === "GET" && (url.pathname.includes("/.well-known/") || url.pathname === JWKS)) return discovery(url, ctx);
  const auth = await at(url.origin);
  if (url.pathname === "/sign-in/ask") return ask(request, auth, url);
  if (url.pathname === "/sign-in/mine") return theirs(request);
  if (url.pathname === "/sign-in/logo") return logo(auth, url);
  if (url.pathname.startsWith("/sign-in/auth/") || url.pathname.startsWith("/.well-known/")) return auth.handler(request);
  return env.ASSETS.fetch(request);
}

/** How long Cloudflare's cache keeps what `cached` gives, in seconds: how long a changed icon or name may still be shown after the colo's last look. */
const COLO = 60;

/**
 * What `make` answers to a GET, from Cloudflare's cache where this data center has it, and kept there for `COLO`
 * seconds, so that a page, a manifest or a link check asks the network's settings in D1 once a minute here, not once a
 * request: every browser tab and every phone's link check asked, and the database was overloaded once under a flood of
 * them (PTC, 30 Nov 04:17). What the browser keeps is the answer's own `cache-control`.
 */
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

/**
 * What tells iOS and Android which apps are this network's (`APPLE_APPS`, `ANDROID_APPS` and the network's own apps,
 * `apple_app` and `android_package` in `network`), so that their web views offer its passkeys and its links open in
 * them: Apple's app site association and Google's Digital Asset Links. Every link of the network opens in its app
 * but those that finish in the browser (`BROWSER`: signing in and its callbacks, the download page, the pages anyone
 * reads), which an Android app tells apart itself (`Links.kt`) as an Android manifest can't say what it
 * leaves out.
 */
const ASSOCIATIONS: Record<string, () => unknown> = {
  "/.well-known/apple-app-site-association": async () => {
    const { apple_app } = await network();
    const apps = [...new Set([...env.APPLE_APPS, ...(apple_app ? [apple_app] : [])])];
    return {
      webcredentials: { apps },
      applinks: { details: [{ appIDs: apps, components: [...BROWSER.map((path) => ({ "/": path, exclude: true })), { "/": "/*" }] }] },
    };
  },
  "/.well-known/assetlinks.json": async () => {
    const { android_package } = await network();
    return [...new Set([...env.ANDROID_APPS, ...(android_package ? [android_package] : [])])].map((package_name) => ({
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name, sha256_cert_fingerprints: env.ANDROID_KEYS },
    }));
  },
};

/**
 * The network's icon, as a browser asks for it by name, its tab's and a Home Screen's (`/favicon.ico`,
 * `/apple-touch-icon.png`), and its logo as the network's pages draw it on a light page and a dark one (`/Logo.png`,
 * `/Logo-dark.png`), its icon where it has none: its own (`network` in `auth.ts`), or the One App's, which this part's
 * build puts beside its pages (`package.json`), whose logo is the same on both. the One App's says
 * `x-network-logo: none`, which a client that keeps the network's logo goes by (`clients/app/src/logo.rs`).
 */
const ICONS = ["/Logo.png", "/Logo-dark.png", "/favicon.ico", "/apple-touch-icon.png"];
/** How long a browser keeps the network's icon and manifest before it asks again, in seconds. */
const NAMED = 300;
async function icon(url: URL) {
  const { icon, logo } = await network();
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

/** The web app's manifest, by which a browser installs it, named and drawn as the network is: its icon, on its tile. */
async function manifest() {
  const { name, icon } = await network();
  const icons = [{ src: "/apple-touch-icon.png", sizes: `${icon?.size ?? 180}x${icon?.size ?? 180}`, type: "image/png" }];
  return Response.json({ name: name ?? ONE_APP, start_url: "/", display: "standalone", icons }, { headers: { "content-type": "application/manifest+json", "cache-control": `public, max-age=${NAMED}` } });
}

/**
 * The logo of the app an assistant's request to be let in is from, as its metadata names it, for the consent page,
 * which draws only pictures from here (the renderer's): `?client_id=…&oauth_query=…` as the page has them, which
 * Better Auth says the app of, from the query it signed. Anything that isn't a picture at an `https:` address isn't.
 */
async function logo(auth: Auth, url: URL) {
  const asked = Object.fromEntries(url.searchParams);
  const prelogin = new Request(new URL("/sign-in/auth/oauth2/public-client-prelogin", url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: asked.client_id, oauth_query: asked.oauth_query }) });
  // A client that isn't registered has no logo, and a logo's site that doesn't answer is its owner's: both are a 404 here.
  const { logo_uri } = await (await auth.handler(prelogin)).json<{ logo_uri?: string }>().catch(() => ({ logo_uri: undefined }));
  const image = logo_uri?.startsWith("https://") ? await fetch(logo_uri).catch(() => null) : null;
  const kind = image?.ok ? image.headers.get("content-type") ?? "" : "";
  if (!image || !kind.startsWith("image/")) return new Response(null, { status: 404 });
  return new Response(image.body, { headers: { "content-type": kind, "cache-control": "private, max-age=3600" } });
}

/** Where Better Auth hands out the keys its tokens are signed with. */
const JWKS = "/sign-in/auth/jwks";
/** How long a discovery document is answered from Cloudflare's cache before it's asked for again behind it, in seconds. */
const DISCOVERED = 60;

/**
 * A discovery document (OAuth's metadata, and the keys), from Cloudflare's cache where this data center has one, so
 * an assistant finding out how to sign in never waits for Better Auth to start, even just after a deploy. One that's
 * older than `DISCOVERED`, or from another deploy, is answered as it is and asked for again behind it.
 */
async function discovery(url: URL, ctx: ExecutionContext) {
  const version = `"${env.VERSION.id}"`;
  // Nothing it's asked with changes it, so it's kept by its address alone.
  const kept = `${url.origin}${url.pathname}`;
  const fresh = async () => {
    const answer = await (await at(url.origin)).handler(new Request(kept));
    if (!answer.ok) return answer;
    const answered = new Response(answer.body, answer);
    answered.headers.set("cache-control", `public, max-age=${DISCOVERED}`);
    answered.headers.set("etag", version);
    answered.headers.set("date", new Date().toUTCString());
    // The cache keeps it as long as its headers say, and it's asked for again behind it as it's answered, so it's
    // kept for a year.
    const stored = new Response(answered.clone().body, answered);
    stored.headers.set("cache-control", "public, max-age=31536000");
    await caches.default.put(kept, stored);
    return answered;
  };
  const cached = await caches.default.match(kept);
  if (!cached) return fresh();
  const age = Date.now() - Date.parse(cached.headers.get("date") ?? "");
  if (cached.headers.get("etag") !== version || !(age < DISCOVERED * 1000)) ctx.waitUntil(fresh());
  const answer = new Response(cached.body, cached);
  answer.headers.set("cache-control", `public, max-age=${DISCOVERED}`);
  return answer;
}

/** Who a request is from, as the network's MCP endpoint has it (`core/edge/mcp/mcp.ts`). */
interface Signed {
  device: string;
  who: string;
  challenge?: string;
  session?: string;
  apps?: string;
  cookies?: string[];
}

/**
 * Says who a request at the network's address is from, for the network's MCP endpoint, which `edge.js` binds it to, and
 * opens what's sealed to this edge for the Vault's.
 */
export class Who extends WorkerEntrypoint {
  /**
   * Who `request` is from, by what it carries, its body left out: a browser by its session, either its cookie or,
   * from an app's page, the session signed into the address of its apps' files (`/apps/`), or an assistant by its
   * token. Anyone else is answered `refused`, MCP's challenge to sign in.
   */
  who(request: Request): Promise<Signed | { refused: Response }> {
    return said(() => this.#who(request), "Who/who");
  }

  /**
   * The tool call `name` with `args` that the browser or assistant `device`, which is `who`'s, makes, signed by this
   * edge for it, which it holds no key to sign itself (`signed.ts`). It's asked only once `who` said who that is.
   */
  attest(who: string, device: string, name: string, args: Record<string, unknown>): Promise<SignedCall> {
    return said(() => attest(who, device, name, args), "Who/attest");
  }

  /** Signs a short-lived grant allowing `caller` to call `target` directly over iroh. */
  peerGrant(caller: string, target: string, who: string, stamp: string): Promise<SignedCall> {
    return said(() => peerGrant(caller, target, who, stamp), "Who/peerGrant");
  }

  /**
   * The Vault's secrets, which are sealed to this edge's key, which no server holds (`signed.ts`), so the Vault's edge
   * opens one only for a call of its owner's or what they granted (`vaultOpened`), and servers never see it.
   */
  vaultOpened(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean) {
    return said(() => vaultOpened(artifact, field, sealed, signed, moving), "Who/vaultOpened");
  }

  vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number) {
    return said(() => vaultSealed(artifact, field, value, hosts, made), "Who/vaultSealed");
  }

  vaultToCloud(artifact: string, field: string, transferSealed: string, signed: unknown) {
    return said(() => vaultToCloud(artifact, field, transferSealed, signed), "Who/vaultToCloud");
  }

  /** Whether `key`, a bound call's use or a server's request's nonce, is spent for the first time (`spent`), so neither proves anything twice. */
  spent(key: string) {
    return said(() => spent(key), "Who/spent");
  }

  /**
   * The values of the servers' environment that the network's Cloudflare server is given (`core/edge/relay/presence.ts`)
   * are kept sealed to this edge's key, as the Vault's secrets are.
   */
  environmentSealed(name: string, value: string) {
    return said(() => environmentSealed(name, value), "Who/environmentSealed");
  }

  environmentOpened(name: string, sealed: string) {
    return said(() => environmentOpened(name, sealed), "Who/environmentOpened");
  }

  /** How long the network's Cloudflare server stays on with no call, in minutes, as its owner chose (`network`). */
  sleepAfter() {
    return said(async () => (await network()).sleep_after, "Who/sleepAfter");
  }

  typedOpened(sealed: string, signed: unknown, owner: string) {
    return said(() => typedOpened(sealed, signed, owner), "Who/typedOpened");
  }

  sealedTo(device: string, xWing: string, about: string, data: string) {
    return said(() => sealedTo(device, xWing, about, data), "Who/sealedTo");
  }

  /**
   * Encrypted artifacts' keys, which servers encrypt to this edge as they hold them, so one that holds none is handed
   * them for a call of the artifact's owner's (`keysOpened`), as the encryption app's edge asks.
   */
  machine() {
    return said(() => machine(), "Who/machine");
  }

  keysOpened(keyed: string, slot: string, server: string, published: string, signed: unknown) {
    return said(() => keysOpened(keyed, slot, server, published, signed), "Who/keysOpened");
  }

  secretOpened(sealed: string, server: string, published: string, signed: unknown, owner: string) {
    return said(() => secretOpened(sealed, server, published, signed, owner), "Who/secretOpened");
  }

  /** Wraps the edge root secret to the network recovery key's X-Wing public key and stores it in R2 (`edge-secret.json`). */
  wrapEdgeSecret(xWing: string, signer: string, check: string) {
    return said(() => backupEdgeSecret(xWing, signer, check), "Who/wrapEdgeSecret");
  }

  /** Reports whether `EDGE_SECRET` Worker secret or D1 is active, plus edge public key and secret SHA-256 prefix (never the secret). */
  secretInfo() {
    return said(() => secretInfo(), "Who/secretInfo");
  }

  // Not on the prototype that other Workers call.
  async #who(request: Request): Promise<Signed | { refused: Response }> {
    const url = new URL(request.url);
    const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
    // A request that carries nothing to check is nobody's, and is answered MCP's challenge to sign in without
    // starting Better Auth, which asks the database first: an assistant's first request is this.
    if (!url.pathname.startsWith("/apps/") && !request.headers.has("authorization") && !request.headers.has("cookie")) {
      const challenge = { "www-authenticate": `Bearer resource_metadata="${metadata}"`, "access-control-expose-headers": "WWW-Authenticate" };
      return { refused: Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "missing authorization header" }, id: null }, { status: 401, headers: challenge }) };
    }
    const auth = await at(url.origin);
    const resource = `${url.origin}/mcp`;
    if (url.pathname.startsWith("/apps/")) return (await appsSession(auth, url)) ?? { refused: new Response("Sign in again", { status: 401 }) };

    // A browser signed in here is the device its session is (`auth.ts`).
    if (!request.headers.has("authorization")) {
      // Through Better Auth's own handler, which answers a session Google alone made as nobody's (`setupOnly`).
      const answer = await auth.handler(new Request(`${url.origin}/sign-in/auth/get-session`, { headers: request.headers }));
      // Better Auth's own failure (its database was busy, a migration under way) answers 500: not "nobody's", which would
      // sign a browser out, but an answer to try again (`status` 503, as `core/edge/mcp/mcp.ts` says one).
      if (answer.status >= 500) {
        const why = "Signing in is busy. Try again in a moment.";
        return { refused: Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: why, data: status(Code.UNAVAILABLE, "SIGN_IN_UNAVAILABLE", why) } }, { status: 503 }) };
      }
      const signedIn = await answer.json<{ session?: { id: string }; user?: { name: string } } | null>();
      const headers = answer.headers;
      if (signedIn?.session && signedIn.user) {
        return {
          device: await browserDevice(signedIn.session.id),
          who: who(signedIn.user),
          session: signedIn.session.id,
          apps: await appsAddress(auth, signedIn.session.id),
          // Better Auth sends a session that's being used a later end.
          cookies: headers.getSetCookie(),
        };
      }
    }

    // An assistant somewhere else shows the token it was given when a person let it in. One they've since removed
    // is nobody's, and is asked to be let in again.
    let claims: Record<string, unknown> | undefined;
    const refused = await requireMcpAuth(auth, async (_, verified) => ((claims = verified), new Response()), { resource })(request);
    if (!claims) return { refused };
    const device = await assistant(claims.azp as string, claims.sub as string);
    const challenge = `Bearer error="invalid_token", resource_metadata="${metadata}"`;
    // Verify the assistant is still registered in D1 so removing it takes effect before its JWT expires.
    const active = await DB.prepare("select 1 from device where id = ? and kind = 'assistant'").bind(device).first();
    if (!active) return { refused: new Response(null, { status: 401, headers: { "www-authenticate": challenge } }) };
    // Its apps' files are at an address of their own too, for the page of an MCP App it shows, whose frame asks with
    // no token (`core/edge/mcp/mcp.ts`): signed with who it is, until its token ends.
    const shown: Shown = { device, who: claims.who as string, until: (claims.exp as number) * 1000 };
    return {
      device,
      who: shown.who,
      apps: await appsAddress(auth, shownAs(shown)),
      challenge,
    };
  }

  /** The network's owners (`users/<name>`), as this edge keeps them. */
  owners(): Promise<string[]> {
    return said(() => owners(), "Who/owners");
  }

  /** Every app device of `user` (`users/<name>`), or of everyone on the network where omitted. */
  devices(user?: string): Promise<{ id: string; who: string; name: string; command: string | null }[]> {
    return said(async () => {
      const name = user?.replace(/^users\//, "");
      const query = name
        ? DB.prepare(`select device.id, user.name as who, device.name, device.command from device join user on user.id = device."userId" where user.name = ? and device.kind = 'app'`).bind(name)
        : DB.prepare(`select device.id, user.name as who, device.name, device.command from device join user on user.id = device."userId" where device.kind = 'app'`);
      const { results } = await query.all<{ id: string; who: string; name: string; command: string | null }>();
      return results.map((r) => ({ id: r.id, who: `users/${r.who}`, name: r.name, command: r.command ?? null }));
    }, "Who/devices");
  }

  /**
   * The token of `device`, signed by this edge for an hour (`token`), which the network's edge asks once it knows the device is
   * someone's (`core/edge/mcp/mcp.ts`).
   */
  token(device: string): Promise<string> {
    return said(() => token(device), "Who/token");
  }

  /**
   * Where the apps' files are for `device`, one of the network's own that signed what it asked with its key, which the
   * edge checked: an assistant's address (`who`), for the same page, for `DEVICE_PAGE` ms. Null for a device that
   * isn't one of its person's.
   */
  device(origin: string, device: string): Promise<Signed | null> {
    return said(async () => {
      const owner = await DB.prepare('select user.name from device join user on user.id = device."userId" where device.id = ?').bind(device).first<{ name: string }>();
      if (!owner) return null;
      const shown: Shown = { device, who: who(owner), until: Date.now() + DEVICE_PAGE };
      return { device, who: shown.who, apps: await appsAddress(await at(origin), shownAs(shown)) };
    }, "Who/device");
  }
}

/** How long the address of the apps' files that a device's page was given lasts, in ms. */
const DEVICE_PAGE = 24 * 60 * 60 * 1000;

/** The key a session is signed with into the address of its apps' files: this Worker's secret, as HMAC's. */
let key: CryptoKey | undefined;
const signing = async (secret: string) => (key ??= await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
/** What's signed for a session. */
const signs = (session: string) => new TextEncoder().encode(`apps/${session}`);
/** Where a session's apps' files are: `/apps/<session>.<its signature>`. */
async function appsAddress(auth: Auth, session: string) {
  const { secret } = await auth.$context;
  return `/apps/${session}.${bytesToHex(new Uint8Array(await crypto.subtle.sign("HMAC", await signing(secret), signs(session))))}`;
}
/** An assistant's session, in the address of its apps' files: this, then what it is, who it's for and until when
 * (`Shown`), as base64url's JSON. A browser's is Better Auth's session's id, which has no `-`. */
const ASSISTANT = "assistant-";
interface Shown {
  device: string;
  who: string;
  until: number;
}
const shownAs = (shown: Shown) => `${ASSISTANT}${btoa(JSON.stringify(shown)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;

/** Authenticates an app page request from `/apps/<session>.<signature>/...`, checking live D1 state. */
async function appsSession(auth: Auth, url: URL): Promise<Signed | null> {
  const [session, hex = ""] = url.pathname.slice("/apps/".length).split("/")[0].split(".");
  const { adapter, internalAdapter, secret } = await auth.$context;
  const signature = Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
  if (!(await crypto.subtle.verify("HMAC", await signing(secret), signature, signs(session)))) return null;
  const now = Date.now();
  if (session.startsWith(ASSISTANT)) {
    const { device, who, until } = JSON.parse(atob(session.slice(ASSISTANT.length).replace(/-/g, "+").replace(/_/g, "/"))) as Shown;
    if (!(until > now)) return null;
    const active = await DB.prepare("select 1 from device where id = ?").bind(device).first();
    return active ? { device, who } : null;
  }
  const stored = await adapter.findOne<{ userId: string; expiresAt: Date }>({ model: "session", where: [{ field: "id", value: session }] });
  if (!stored || stored.expiresAt.getTime() < now) return null;
  const user = (await internalAdapter.findUserById(stored.userId))!;
  return { device: await browserDevice(session), who: who(user) };
}

/**
 * Who the app that asks is, and the keys of all their apps, which a device asked for something by a server checks the
 * call it's for against (`client::signed`): the list only this edge keeps, which no server can change.
 */
async function theirs(request: Request) {
  const device = await signerKey(request, "");
  if (!device) return env.NETWORK.unsigned(request.url, Object.fromEntries(request.headers));
  const found = await mine(device);
  return found ? Response.json(found, { headers: { "cache-control": "no-store" } }) : problem(403, "Only a device that's someone's asks this");
}

/** The key that signed what was asked, as the pieces of the edge check it, or null. */
const signerKey = (request: Request, body: string) => env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);

/**
 * What a server of the network asks for a person in the app. Nothing else is believed about who that is.
 */
async function ask(request: Request, auth: Auth, url: URL) {
  if (request.headers.get("one-internal-edge") !== "1" && (env as { BUILDING?: boolean }).BUILDING !== true) {
    return problem(403, "Only the network's edge asks this");
  }
  const body = await request.text();
  let what: Ask;
  try {
    what = JSON.parse(body);
  } catch {
    return problem(400, "An ask is JSON");
  }
  return Response.json(await asked(auth, url.origin, what));
}
