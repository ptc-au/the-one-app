// The V8 runtime's `env.FETCH(url, { vault })` edge path (`/vault/fetch`): a signed call from any runtime (server or
// device) asks this edge to make an outside HTTP request with a Vault item's secret. The edge checks that the caller's
// subject may use the item (and that a `vault_use` grant covers background use), injects the secret by the item's type
// (`header`, `query`, or `oauth_bearer`), refreshes OAuth tokens at the edge with the union of scopes apps declare,
// blots secrets from headers and streamed text responses, and streams the answer back.
//
// All I/O (time, fetch, WHO, NETWORK) goes through `deps` so `tooling/explore` model-checks the exact production code.

export type RuntimeKind = "server" | "device";
export type Subject = `users/${string}` | `groups/${string}` | "network" | `links/${string}`;

/** A field as a caller passes it: plain `{value}`, or sealed to this edge `{sealed}`. */
export interface Given {
  value?: string;
  sealed?: string;
  artifact?: string;
  field?: string;
  secret?: boolean;
  hosts?: string[];
}

export interface OAuthConfig {
  tokenUrl: string;
  clientId: string;
  clientSecret?: Given;
  refreshToken?: Given;
  /** Epoch milliseconds when the current access token expires. */
  expiresAt?: number;
  /** Union of scopes declared by installed apps (e.g. from `google-account.scopes` hooks). */
  scopes?: string[];
  /** Scopes the current access token was issued with, if known. */
  grantedScopes?: string[];
  /** Allowed hosts for the refreshed tokens. */
  hosts: string[];
}

export type AuthSpec =
  | { type: "header"; name: string; prefix?: string; field: string }
  | { type: "query"; param: string; field: string }
  | { type: "oauth_bearer"; field?: string; oauth?: OAuthConfig };

export interface FetchRequestSpec {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  body_base64?: string;
  timeout?: number;
}

export interface VaultFetchRequest {
  artifact: string;
  subject: Subject | null;
  background?: boolean;
  signed?: unknown;
  fields: Record<string, Given>;
  auth: AuthSpec;
  request: FetchRequestSpec;
  outside?: Record<string, string>;
}

export type OpenedResult =
  | { value: string; hosts: string[]; unproven?: string }
  | { error: string; unproven?: string };

export interface VaultFetchDeps {
  BUILDING?: boolean;
  NETWORK: {
    servers(): Promise<string[]>;
    verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>;
    unsigned(url: string, headers: Record<string, string>): Promise<Response>;
  };
  WHO: {
    vaultOpened(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean): Promise<OpenedResult>;
    vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number): Promise<string>;
    device(origin: string, device: string): Promise<{ device: string; who: string } | null>;
  };
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export interface SealedField {
  sealed: string;
  length: number;
  sha256: string;
}

export interface RefreshedTokens {
  sealed: Record<string, SealedField>;
  expires_in: number | null;
  scope: string | null;
  token_type: string | null;
}

export class Refused extends Error {
  constructor(
    message: string,
    readonly status: number = 422,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const REFRESH_SKEW_MS = 60_000;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Whose a Vault item is, by its artifact (`<owner>/made/vault/<id>`). */
export function itemOwner(artifact: string): string | null {
  return artifact.match(/^((?:users|groups)\/[^/]+|network)\/made\/vault\/[^/]+$/)?.[1] ?? null;
}

/** Deduplicated, sorted union of OAuth scopes declared across apps. */
export function mergeScopes(scopes?: readonly string[]): string[] {
  if (!scopes?.length) return [];
  const set = new Set<string>();
  for (const entry of scopes) {
    for (const part of entry.trim().split(/\s+/)) {
      if (part) set.add(part);
    }
  }
  return [...set].sort();
}

/** Whether `requested` includes any scope missing from `granted`. */
export function needsScopeRefresh(requested?: readonly string[], granted?: readonly string[]): boolean {
  if (!requested?.length || !granted) return false;
  const have = new Set(mergeScopes(granted));
  return mergeScopes(requested).some((s) => !have.has(s));
}

/** Whether an OAuth access token should be refreshed before sending the request. */
export function needsTokenRefresh(oauth: OAuthConfig, hasAccessToken: boolean, now: number): boolean {
  if (!hasAccessToken) return true;
  if (typeof oauth.expiresAt === "number" && oauth.expiresAt <= now + REFRESH_SKEW_MS) return true;
  if (needsScopeRefresh(oauth.scopes, oauth.grantedScopes)) return true;
  return false;
}

export interface AccessDecisionInput {
  runtime: RuntimeKind;
  callerKey: string;
  /** For `runtime === "device"`, the verified user (`users/<name>`) who owns `callerKey`, or null if unregistered. */
  deviceUser: string | null;
  subject: Subject | null;
  owner: string;
  background: boolean;
  /** The `by` key from `signed`, if `signed` is an object with a string `by`. */
  signedByKey: string | null;
}

export type AccessDecision = { allow: true } | { allow: false; reason: string };

/**
 * Pure pre-open authorization check: whether `(runtime, callerKey, deviceUser, subject, background)` is allowed to
 * attempt using a Vault item owned by `owner`. Cryptographic proof (`signed` / `vault_use` grant) is then verified by
 * `WHO.vaultOpened` and checked by `decideProof`.
 */
export function decideAccess(input: AccessDecisionInput): AccessDecision {
  const { runtime, callerKey, deviceUser, subject, owner, background, signedByKey } = input;
  if (!callerKey) return { allow: false, reason: "Unauthenticated caller." };
  if (subject !== null && subject.startsWith("links/")) {
    return { allow: false, reason: "A sharing link cannot use Vault items." };
  }

  if (runtime === "device") {
    if (!deviceUser) {
      return { allow: false, reason: "Caller is neither a network server nor a registered device." };
    }
    if (background) {
      return { allow: false, reason: "A device runtime cannot make background calls." };
    }
    if (subject !== deviceUser) {
      return { allow: false, reason: `Device of ${deviceUser} cannot act as subject ${subject ?? "null"}.` };
    }
    if (signedByKey !== callerKey) {
      return { allow: false, reason: "A device request must carry a call signed by the same device key." };
    }
  }

  if (owner.startsWith("users/")) {
    if (subject !== owner) {
      return { allow: false, reason: `Subject ${subject ?? "null"} cannot use ${owner}'s Vault item.` };
    }
    return { allow: true };
  }

  if (owner === "network") {
    if (!background && subject === null) {
      return { allow: false, reason: "A foreground request for a network item requires a subject." };
    }
    return { allow: true };
  }

  if (owner.startsWith("groups/")) {
    if (subject !== owner && !(subject && subject.startsWith("users/"))) {
      return { allow: false, reason: `Subject ${subject ?? "null"} cannot use ${owner}'s Vault item.` };
    }
    return { allow: true };
  }

  return { allow: false, reason: "Unknown Vault item owner." };
}

/**
 * Post-open proof check on `WHO.vaultOpened`'s `unproven` result.
 * - For `users/*` items: strictly requires no `unproven` (must be signed by the person's own device/browser, or granted via `vault_use`).
 * - For `network` items: no `unproven` (owner's device or grant), OR foreground call signed by any registered network member's device
 *   (`unproven === "it was signed by someone else's device"`). Background calls strictly require a grant (no `unproven`).
 * - For `groups/*` items: strictly requires no `unproven`.
 */
export function decideProof(
  owner: string,
  subject: Subject | null,
  background: boolean,
  unproven: string | undefined,
): AccessDecision {
  if (!unproven) return { allow: true };
  if (
    owner === "network" &&
    !background &&
    subject !== null &&
    subject.startsWith("users/") &&
    unproven === "it was signed by someone else's device"
  ) {
    return { allow: true };
  }
  return { allow: false, reason: unproven };
}

/** A site as it's named: its host, with its port if that isn't https's own. A secret goes only over https. */
export function site(url: URL): string {
  if (url.protocol !== "https:") throw new Refused("A request goes to an https address.");
  if (url.username || url.password) throw new Refused("A request names nobody before its site, as user@ would.");
  return url.port && url.port !== "443" ? `${url.hostname}:${url.port}` : url.hostname;
}

/** Checks that `url` is allowed for every secret field being injected. */
export function allowed(url: URL, secretHosts: Record<string, string[]>, used: string[]): void {
  const to = site(url);
  for (const field of used) {
    if (secretHosts[field] && !secretHosts[field].includes(to)) {
      throw new Refused(`${field} is used only with ${secretHosts[field].join(", ") || "no site"}, and that's ${to}.`);
    }
  }
}

/** Rewrites `url` to a local emulator only when `BUILDING` is set on the edge. */
function outgoing(url: URL, outside: unknown, building?: boolean): URL {
  if (!building || typeof outside !== "object" || outside === null) return url;
  const map = outside as Record<string, string>;
  const from = Object.keys(map)
    .filter((address) => url.href.startsWith(address))
    .sort((a, b) => b.length - a.length)[0];
  return from ? new URL(map[from] + url.href.slice(from.length)) : url;
}

const base64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};
const unbase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** A secret as a site may echo it back: plain, JSON-escaped, URL-encoded, or base64/base64url. */
export function secretForms(value: string): string[] {
  if (!value) return [];
  const bytes = new TextEncoder().encode(value);
  const b64 = base64(bytes);
  const url = b64.replace(/\+/g, "-").replace(/\//g, "_");
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    new URLSearchParams({ v: value }).toString().slice(2),
    encodeURIComponent(value),
    b64,
    b64.replace(/=+$/, ""),
    url,
    url.replace(/=+$/, ""),
  ];
}

export function blotText(text: string, forms: string[]): string {
  return forms.reduce((acc, form) => acc.split(form).join("[secret]"), text);
}

function isTextContentType(contentType: string | null): boolean {
  if (!contentType) return true;
  const mime = contentType.split(";")[0].trim().toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/javascript" ||
    mime === "application/x-www-form-urlencoded"
  );
}

/** Streaming UTF-8 secret blotter with a sliding tail so secrets split across chunk boundaries are still blotted. */
export function blottingStream(secrets: string[]): TransformStream<Uint8Array, Uint8Array> {
  const forms = [...new Set(secrets.flatMap(secretForms))].sort((a, b) => b.length - a.length);
  const maxLen = forms[0]?.length ?? 0;
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
  const encoder = new TextEncoder();
  let carry = "";

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (maxLen === 0) {
        controller.enqueue(chunk);
        return;
      }
      const text = carry + decoder.decode(chunk, { stream: true });
      const blotted = blotText(text, forms);
      const keep = Math.max(0, maxLen - 1);
      if (blotted.length > keep) {
        const emit = blotted.slice(0, blotted.length - keep);
        carry = blotted.slice(blotted.length - keep);
        controller.enqueue(encoder.encode(emit));
      } else {
        carry = blotted;
      }
    },
    flush(controller) {
      const tail = carry + decoder.decode();
      if (tail) {
        controller.enqueue(encoder.encode(maxLen > 0 ? blotText(tail, forms) : tail));
      }
    },
  });
}

async function sealKept(
  deps: VaultFetchDeps,
  artifact: string,
  field: string,
  value: string,
  hosts: string[],
  made: number,
): Promise<SealedField> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const sha256 = [...hash.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return {
    sealed: await deps.WHO.vaultSealed(artifact, field, value, hosts, made),
    length: [...value].length,
    sha256,
  };
}

async function openField(
  deps: VaultFetchDeps,
  artifact: string,
  owner: string,
  subject: Subject | null,
  background: boolean,
  field: string,
  given: Given,
  signed: unknown,
): Promise<{ value: string; hosts?: string[] }> {
  if (typeof given.value === "string") {
    return { value: given.value, hosts: given.secret ? (given.hosts ?? []) : undefined };
  }
  if (typeof given.sealed === "string") {
    const from = given.artifact ?? artifact;
    if (itemOwner(from) !== owner) throw new Refused(`${field} belongs to another owner.`, 403);
    // Background calls never pass a user's `signed` proof, so `vaultOpened` only succeeds via a `vault_use` grant.
    const proof = background ? undefined : signed;
    const found = await deps.WHO.vaultOpened(from, given.field ?? field, given.sealed, proof, false);
    if ("error" in found) throw new Refused(found.error, 403);
    const check = decideProof(owner, subject, background, found.unproven);
    if (!check.allow) throw new Refused(check.reason, 403, { unproven: check.reason });
    return { value: found.value, hosts: found.hosts };
  }
  throw new Refused(`${field} must be given as {value} or {sealed}.`);
}

async function refreshOAuth(
  deps: VaultFetchDeps,
  artifact: string,
  owner: string,
  subject: Subject | null,
  background: boolean,
  oauth: OAuthConfig,
  signed: unknown,
  outside: unknown,
): Promise<{ accessToken: string; hosts: string[]; refreshed: RefreshedTokens }> {
  if (!oauth.refreshToken) {
    throw new Refused("OAuth item has no refresh token. Sign in again.", 401, { needsSignIn: true });
  }
  const tokenUrl = new URL(oauth.tokenUrl);
  const secretHosts: Record<string, string[]> = {};
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: oauth.clientId,
  });

  const openedRefresh = await openField(deps, artifact, owner, subject, background, "refresh_token", oauth.refreshToken, signed);
  form.set("refresh_token", openedRefresh.value);
  if (openedRefresh.hosts) secretHosts.refresh_token = openedRefresh.hosts;

  if (oauth.clientSecret) {
    const openedClient = await openField(deps, artifact, owner, subject, background, "client_secret", oauth.clientSecret, signed);
    form.set("client_secret", openedClient.value);
    if (openedClient.hosts) secretHosts.client_secret = openedClient.hosts;
  }

  const scopes = mergeScopes(oauth.scopes);
  if (scopes.length > 0) form.set("scope", scopes.join(" "));

  allowed(tokenUrl, secretHosts, Object.keys(secretHosts));

  const doFetch = deps.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await doFetch(outgoing(tokenUrl, outside, deps.BUILDING), {
      method: "POST",
      body: form,
      redirect: "manual",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Refused(`${tokenUrl.host} couldn't be reached for token refresh.`, 502);
  }

  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.status !== 200 || typeof body?.access_token !== "string") {
    const code = typeof body?.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : "refresh_failed";
    const needsSignIn = code === "invalid_grant" || code === "invalid_scope";
    throw new Refused(`OAuth token refresh failed (${res.status}: ${code}).`, needsSignIn ? 401 : 422, {
      oauthError: code,
      needsSignIn,
    });
  }

  const now = (deps.now ?? Date.now)();
  const hosts = secretHosts.refresh_token ?? oauth.hosts;
  const sealed: Record<string, SealedField> = {};
  for (const field of ["access_token", "refresh_token"] as const) {
    if (typeof body[field] === "string") {
      sealed[field] = await sealKept(deps, artifact, field, body[field] as string, hosts, now);
    }
  }

  return {
    accessToken: body.access_token,
    hosts,
    refreshed: {
      sealed,
      expires_in: typeof body.expires_in === "number" ? body.expires_in : null,
      scope: typeof body.scope === "string" ? body.scope : null,
      token_type: typeof body.token_type === "string" ? body.token_type : null,
    },
  };
}

/**
 * Handles `POST /vault/fetch`: authenticates the calling runtime (server or device), authorizes `(subject, owner, background)`,
 * injects secrets by item type (`header`, `query`, `oauth_bearer` with edge OAuth refresh), and streams the response back.
 */
export async function vaultFetch(request: Request, deps: VaultFetchDeps): Promise<Response> {
  const bodyText = await request.text();
  const reqHeaders = Object.fromEntries(request.headers);
  const callerKey = await deps.NETWORK.verifiedKey(request.url, reqHeaders, bodyText);
  if (!callerKey) return deps.NETWORK.unsigned(request.url, reqHeaders);

  const servers = await deps.NETWORK.servers();
  const runtime: RuntimeKind = servers.includes(callerKey) ? "server" : "device";
  const deviceUser = runtime === "device" ? ((await deps.WHO.device(new URL(request.url).origin, callerKey))?.who ?? null) : null;

  let asked: VaultFetchRequest;
  try {
    asked = JSON.parse(bodyText) as VaultFetchRequest;
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  try {
    const owner = itemOwner(String(asked.artifact ?? ""));
    if (!owner) throw new Refused("That isn't a Vault item.", 400);

    const subject = asked.subject ?? null;
    const background = asked.background === true;
    const signedByKey =
      asked.signed && typeof asked.signed === "object" && typeof (asked.signed as { by?: unknown }).by === "string"
        ? ((asked.signed as { by: string }).by)
        : null;

    const access = decideAccess({ runtime, callerKey, deviceUser, subject, owner, background, signedByKey });
    if (!access.allow) throw new Refused(access.reason, 403);

    const req = asked.request;
    if (!req || typeof req.url !== "string") throw new Refused("Missing request.url.", 400);
    const method = (req.method ?? "GET").toUpperCase();
    if (!METHODS.has(method)) throw new Refused("Method must be GET, POST, PUT, PATCH, DELETE or HEAD.", 400);

    const targetUrl = new URL(req.url);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (k.toLowerCase() !== "accept-encoding") headers.set(k, v);
    }
    headers.set("accept-encoding", "identity");

    const now = (deps.now ?? Date.now)();
    const doFetch = deps.fetch ?? globalThis.fetch;
    const timeoutMs = (req.timeout ?? 30) * 1000;
    const reqBody =
      method === "GET" || method === "HEAD"
        ? undefined
        : req.body_base64
          ? unbase64(req.body_base64)
          : req.body;

    const secretValues: string[] = [];
    let refreshed: RefreshedTokens | undefined;
    const auth = asked.auth;
    if (!auth || typeof auth !== "object") throw new Refused("Missing auth.", 400);

    if (auth.type === "header") {
      const given = asked.fields?.[auth.field];
      if (!given) throw new Refused(`Missing field ${auth.field}.`, 400);
      const opened = await openField(deps, asked.artifact, owner, subject, background, auth.field, given, asked.signed);
      if (opened.hosts) {
        allowed(targetUrl, { [auth.field]: opened.hosts }, [auth.field]);
        secretValues.push(opened.value);
      }
      headers.set(auth.name, `${auth.prefix ?? ""}${opened.value}`);
    } else if (auth.type === "query") {
      const given = asked.fields?.[auth.field];
      if (!given) throw new Refused(`Missing field ${auth.field}.`, 400);
      const opened = await openField(deps, asked.artifact, owner, subject, background, auth.field, given, asked.signed);
      if (opened.hosts) {
        allowed(targetUrl, { [auth.field]: opened.hosts }, [auth.field]);
        secretValues.push(opened.value);
      }
      targetUrl.searchParams.set(auth.param, opened.value);
    } else if (auth.type === "oauth_bearer") {
      const field = auth.field ?? "access_token";
      const given = asked.fields?.[field];
      const oauth = auth.oauth;
      let accessToken: string | null = null;
      let tokenHosts: string[] | undefined;

      if (oauth && needsTokenRefresh(oauth, Boolean(given), now) && oauth.refreshToken) {
        allowed(targetUrl, { [field]: oauth.hosts }, [field]);
        const fresh = await refreshOAuth(deps, asked.artifact, owner, subject, background, oauth, asked.signed, asked.outside);
        accessToken = fresh.accessToken;
        tokenHosts = fresh.hosts;
        refreshed = fresh.refreshed;
      } else if (given) {
        const opened = await openField(deps, asked.artifact, owner, subject, background, field, given, asked.signed);
        accessToken = opened.value;
        tokenHosts = opened.hosts;
      } else {
        throw new Refused(`Missing OAuth ${field} and no refresh token.`, 401, { needsSignIn: true });
      }

      if (tokenHosts) {
        allowed(targetUrl, { [field]: tokenHosts }, [field]);
        secretValues.push(accessToken);
      }
      headers.set("authorization", `Bearer ${accessToken}`);
    } else {
      throw new Refused("Unsupported auth type.", 400);
    }

    const send = () =>
      doFetch(outgoing(targetUrl, asked.outside, deps.BUILDING), {
        method,
        headers,
        body: reqBody as BodyInit | undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

    let upstream: Response;
    try {
      upstream = await send();
    } catch {
      throw new Refused(`${targetUrl.host} couldn't be reached.`, 502);
    }

    // Reactive OAuth refresh on 401 if we haven't refreshed yet and have a refresh token.
    if (upstream.status === 401 && auth.type === "oauth_bearer" && auth.oauth?.refreshToken && !refreshed) {
      await upstream.body?.cancel().catch(() => {});
      const fresh = await refreshOAuth(deps, asked.artifact, owner, subject, background, auth.oauth, asked.signed, asked.outside);
      refreshed = fresh.refreshed;
      allowed(targetUrl, { access_token: fresh.hosts }, ["access_token"]);
      secretValues.push(fresh.accessToken);
      headers.set("authorization", `Bearer ${fresh.accessToken}`);
      try {
        upstream = await send();
      } catch {
        throw new Refused(`${targetUrl.host} couldn't be reached.`, 502);
      }
    }

    const forms = [...new Set(secretValues.flatMap(secretForms))].sort((a, b) => b.length - a.length);
    const outHeaders = new Headers();
    const textBody = isTextContentType(upstream.headers.get("content-type"));
    upstream.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower)) return;
      if (lower === "content-length" && textBody && forms.length > 0) return;
      outHeaders.set(name, forms.length > 0 ? blotText(value, forms) : value);
    });
    if (refreshed) {
      outHeaders.set("x-one-vault-refreshed", base64(new TextEncoder().encode(JSON.stringify(refreshed))));
    }

    const outBody =
      upstream.body && textBody && secretValues.length > 0
        ? upstream.body.pipeThrough(blottingStream(secretValues))
        : upstream.body;

    return new Response(outBody, { status: upstream.status, headers: outHeaders });
  } catch (error) {
    if (error instanceof Refused) {
      return Response.json({ error: error.message, ...(error.extra ?? {}) }, { status: error.status });
    }
    throw error;
  }
}
