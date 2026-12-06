// The Vault's edge piece: where an outside service sends whoever signed in to it back (`/vault/callback`), where a
// sign-in link starts (`/vault/start`), where a server asks for secret operations (`/vault/secrets/*`), and where
// `env.FETCH(url, { vault })` sends requests (`/vault/fetch`).
import { networkOf } from "../presigner/presigner.ts";
import { vaultFetch, type VaultFetchDeps } from "./fetch.ts";
import { secrets } from "./secrets.ts";
import callbackPage from "./page/index.html";

/** Whose something is: a user, a group or the network, as relation tuples name them. */
const OWNER = /^(?:(?:users|groups)\/[a-z0-9][a-z0-9.-]*|network)$/;

/** Whose sign-in a `state` says it is, or nothing if it isn't one a server here made. */
function whose(state: string) {
  try {
    const owner = atob(state.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"));
    return OWNER.test(owner) ? owner : null;
  } catch {
    return null;
  }
}

/**
 * The cookie that keeps which browser a sign-in's link was opened in, one for each sign-in: only that browser
 * finishes it, as OAuth 2.1 binds a request's state to its user agent (RFC 9700 4.7.1).
 */
async function cookie(state: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(state)));
  return `vault-${[...hash.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** What `request` keeps in the cookie `name`, or nothing. */
function kept(request: Request, name: string) {
  for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = pair.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

/**
 * Finishes a sign-in, or with `again` starts it again, or with `open` opens its link in the browser that keeps that:
 * has a server acting for whoever's it is take what the service sent back. Gives what the page then shows: how it
 * ended and where it began, or only a `problem` where it can't say.
 */
async function callback(env: Env, params: URLSearchParams, asked: { again?: boolean; open?: string; browser?: string }) {
  const state = params.get("state") ?? "";
  const owner = whose(state);
  if (!owner) return { problem: "This sign-in isn't one this network began." };
  const inputs = {
    state,
    ...(params.has("code") && { code: params.get("code") }),
    ...(params.has("error") && { error: params.get("error") }),
    ...(asked.again && { again: true }),
    ...(asked.open && { open: asked.open }),
    ...(asked.browser && { browser: asked.browser }),
  };
  // Whoever comes back is nobody the network knows: what they hold is the state, as a sharing link's holder holds
  // a link, and the Vault's tool checks it's the one it gave.
  const call = { name: "vault_oauth_callback", arguments: inputs, _meta: { link: `${owner}/${state}` } };
  const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: call });
  const reached = await networkOf(env).forward(message);
  if (!reached) return { problem: "None of this network's servers answered. Start the sign-in again once one is on." };
  type Result = { isError?: boolean; content?: { text?: string }[]; structuredContent?: Record<string, unknown> };
  const { result, error }: { result?: Result; error?: { message?: string } } = JSON.parse(reached.answer);
  if (result && !result.isError && result.structuredContent) return result.structuredContent;
  return { problem: result?.content?.[0]?.text ?? error?.message ?? "The server didn't say what happened." };
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    // What a server asks done with a secret, which only this edge opens (`secrets.ts`).
    if (url.pathname.startsWith("/vault/secrets/") && request.method === "POST") return secrets(request, url.pathname.slice("/vault/secrets/".length), env);
    // The V8 runtime's `env.FETCH(url, { vault })` edge path (`fetch.ts`).
    if (url.pathname === "/vault/fetch" && request.method === "POST") {
      if (!env.WHO) return Response.json({ error: "Sign-In isn't on this network's edge" }, { status: 503 });
      const deps: VaultFetchDeps = {
        BUILDING: env.BUILDING,
        NETWORK: networkOf(env),
        WHO: env.WHO as unknown as VaultFetchDeps["WHO"],
      };
      return vaultFetch(request, deps);
    }
    // A sign-in's link: this browser is the one it finishes in, and it goes on to the service's page.
    if (url.pathname === "/vault/start") {
      const state = url.searchParams.get("state") ?? "";
      const open = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/[+/=]/g, "");
      const { url: to, status, problem } = (await callback(env, url.searchParams, { open })) as { url?: string; status?: string; problem?: string };
      // One that can't be opened (it waited too long, or was opened in another browser) says so on its page, with Try Again.
      if (!to && status) return Response.redirect(new URL(`/vault/callback?state=${encodeURIComponent(state)}`, url).href, 302);
      if (!to) return new Response(problem ?? "This sign-in couldn't be opened.", { status: 400 });
      const headers = new Headers({ location: to });
      headers.append("set-cookie", `${await cookie(state)}=${open}; Path=/vault; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
      return new Response(null, { status: 302, headers });
    }
    if (url.pathname === "/vault/callback" && request.method === "POST") {
      const { again } = (await request.json().catch(() => ({}))) as { again?: unknown };
      const browser = kept(request, await cookie(url.searchParams.get("state") ?? ""));
      return Response.json(await callback(env, url.searchParams, { again: again === true, browser }));
    }
    if (url.pathname === "/vault/callback") {
      return new Response(callbackPage, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
