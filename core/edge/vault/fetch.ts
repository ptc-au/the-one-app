// The V8 runtime's `env.FETCH(url, { vault })` edge path (`/vault/fetch`): a signed call from any runtime (server or
// device) asks this edge to make an outside HTTP request with a Vault item's secret. The edge checks that the caller's
// subject may use the item (and that a `vault_use` grant covers background use), injects the secret by the item's type
// (`header`, `query`, or `oauth_bearer`), refreshes OAuth tokens at the edge with the union of scopes apps declare,
// blots secrets from headers and streamed responses, and streams the answer back.
//
// A person's signed call proves a use only of what it names, where it names it (`uses`: the item, host, method and
// body's SHA-256), each once, and the request that carries it has a nonce that's spent once too; one with no nonce is
// refused. A call from a device that doesn't name them is refused too. One a server relays can't name them yet (nobody
// holding the person's key is there when it's used), so it still proves any use for its 15 minutes, said in telemetry
// (`one.vault.unbound`).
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
  /** Spent once (`WHO.spent`), so whoever sees this request can't send it again. A request without one is refused. */
  nonce?: string;
  fields: Record<string, Given>;
  auth: AuthSpec;
  request: FetchRequestSpec;
  outside?: Record<string, string>;
}

/** Who signed a call: the person (`users/<name>`) and their device, or the browser or assistant the edge signed it for. */
export interface Signer {
  who: string;
  device: string;
}

/** What a request uses an item for, as a bound call names it (`uses`): the body is its bytes' SHA-256, in hex. */
export interface Use {
  artifact: string;
  host: string;
  method: string;
  body: string;
}

export type OpenedResult =
  | { value: string; hosts: string[]; unproven?: string; signer?: Signer; uses?: unknown[]; call?: string }
  | { error: string; unproven?: string };

export interface VaultFetchDeps {
  BUILDING?: boolean;
  NETWORK: {
    servers?(): Promise<string[]>;
    verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>;
    unsigned(url: string, headers: Record<string, string>): Promise<Response>;
    forward(message: string): Promise<{ answer: string } | null>;
  };
  WHO: {
    vaultOpened(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean): Promise<OpenedResult>;
    vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number): Promise<string>;
    device(origin: string, device: string): Promise<{ device: string; who: string } | null>;
    spent(key: string): Promise<boolean>;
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

/** Whether an OAuth access token must be refreshed before sending the request; one that expired is refreshed when the
 * provider answers 401. */
export function needsTokenRefresh(oauth: OAuthConfig, hasAccessToken: boolean): boolean {
  if (!hasAccessToken) return true;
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
 * - For `network` items: no `unproven` (owner's device or grant), OR a foreground call signed by a network member who
 *   is its subject (`signer`), by an app's key or the edge's for their browser or assistant alike. Background calls
 *   strictly require a grant (no `unproven`).
 * - For `groups/*` items: strictly requires no `unproven`; whether the signer is in the group is asked after (`member`).
 */
export function decideProof(
  owner: string,
  subject: Subject | null,
  background: boolean,
  unproven: string | undefined,
  signer?: Signer,
): AccessDecision {
  if (!unproven) return { allow: true };
  if (owner === "network" && !background && subject !== null && subject.startsWith("users/") && signer?.who === subject) {
    return { allow: true };
  }
  return { allow: false, reason: unproven };
}

/** Whether a bound call's `uses` names `use`: the same item, host, method and body. */
export function covers(uses: unknown[], use: Use): number {
  return uses.findIndex((named) => {
    const { artifact, host, method, body } = (named ?? {}) as Partial<Use>;
    return artifact === use.artifact && host === use.host && method === use.method && body === use.body;
  });
}

/** SHA-256 of `bytes`, in hex, as a bound call names a request's body (`Use`). */
export async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Says in the network's telemetry what was done with a secret: which item and field, by whom, never its value. */
export function said(what: string, attributes: Record<string, string>) {
  console.log(JSON.stringify({ telemetry: { name: what, attributes } }));
}

/**
 * Whether `signer` is in `group` now, as a server says it acting for them (`permissions_members`, which answers only
 * someone in it, or who sees it, and lists who is): someone who left a group and kept what's sealed for it uses
 * none of it. Where no server answers, nothing says they are, and it's refused.
 */
export async function member(deps: Pick<VaultFetchDeps, "NETWORK">, group: string, signer: Signer): Promise<boolean> {
  const message = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "permissions_members", arguments: { of: group }, _meta: { device: signer.device } },
  });
  const reached = await deps.NETWORK.forward(message);
  if (!reached) throw new Refused(`None of the network's servers answered to say who is in ${group}.`, 503);
  try {
    const { result } = JSON.parse(reached.answer) as { result?: { isError?: boolean; structuredContent?: { members?: unknown } } };
    const members = result?.structuredContent?.members;
    return !result?.isError && Array.isArray(members) && members.includes(signer.who);
  } catch {
    return false;
  }
}

/**
 * What one request proves with: the use it's for, who called (`caller`), and the bound calls it spent already, as
 * every field it opens shows the same call.
 */
export interface Proving {
  use: Use;
  caller: string;
  /** Who called: a device's call must name its uses, a server's relayed one can't yet. */
  runtime: RuntimeKind;
  spent: Set<string>;
  unbound: boolean;
}

/** A site as it's named: its host, with its port if that isn't https's own. A secret goes only over https. */
export function site(url: URL): string {
  if (url.protocol !== "https:") throw new Refused("A request goes to an https address.");
  if (url.username || url.password) throw new Refused("A request names nobody before its site, as user@ would.");
  return url.port && url.port !== "443" ? `${url.hostname}:${url.port}` : url.hostname;
}

/** Sets a header, refusing a value no header may hold (a line break, as a key file's has, RFC 9110 5.5) rather than failing. */
function header(headers: Headers, name: string, value: string): void {
  try {
    headers.set(name, value);
  } catch {
    throw new Refused(`The header ${name} can't hold that value: a header's value has no line breaks.`, 400);
  }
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

const PLACEHOLDER = new TextEncoder().encode("[secret]");

/** Whether `form` is in `bytes` at `at`. */
function startsAt(bytes: Uint8Array, at: number, form: Uint8Array): boolean {
  if (at + form.length > bytes.length) return false;
  for (let i = 0; i < form.length; i++) if (bytes[at + i] !== form[i]) return false;
  return true;
}

/**
 * A body with every form of `secrets` blotted out, as bytes, whatever its content type says, since a site chooses
 * that. A form that starts near the end of a chunk is held back until the next one shows whether it's whole.
 */
export function blottingStream(secrets: string[]): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const forms = [...new Set(secrets.flatMap(secretForms))].sort((a, b) => b.length - a.length).map((form) => encoder.encode(form));
  const longest = forms[0]?.length ?? 0;
  // The bytes a form starts with, so most bytes are passed over at a glance.
  const first = new Uint8Array(256);
  for (const form of forms) first[form[0]] = 1;
  let carry = new Uint8Array(0);
  const blot = (chunk: Uint8Array, last: boolean, controller: TransformStreamDefaultController<Uint8Array>) => {
    let bytes = chunk;
    if (carry.length) {
      bytes = new Uint8Array(carry.length + chunk.length);
      bytes.set(carry);
      bytes.set(chunk, carry.length);
    }
    // A form starting before `until` ends inside `bytes`; one starting later may run on into the next chunk.
    const until = last ? bytes.length : bytes.length - longest + 1;
    let from = 0;
    let at = 0;
    while (at < until) {
      const form = first[bytes[at]] ? forms.find((candidate) => startsAt(bytes, at, candidate)) : undefined;
      if (!form) {
        at++;
        continue;
      }
      if (at > from) controller.enqueue(bytes.slice(from, at));
      controller.enqueue(PLACEHOLDER.slice());
      at += form.length;
      from = at;
    }
    if (at > from) controller.enqueue(bytes.slice(from, at));
    carry = bytes.slice(at);
  };
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (longest === 0) controller.enqueue(chunk);
      else blot(chunk, false, controller);
    },
    flush(controller) {
      if (longest > 0) blot(new Uint8Array(0), true, controller);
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
  proving: Proving,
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
    const refuse = (why: string): never => {
      said("one.vault.refused", { "one.artifact": from, "one.field": given.field ?? field, "one.caller": proving.caller, "one.problem": why });
      throw new Refused(why, 403, { unproven: why });
    };
    const check = decideProof(owner, subject, background, found.unproven, found.signer);
    if (!check.allow) refuse(check.reason);
    // Group items: only someone in the group now. A grant doesn't open one (`granted`), so a signer is who asked.
    if (owner.startsWith("groups/") && proof !== undefined && found.signer && !(await member(deps, owner, found.signer))) {
      refuse(`${found.signer.who} isn't in ${owner}`);
    }
    if (proof !== undefined && Array.isArray(found.uses) && found.call) {
      const at = covers(found.uses, { ...proving.use, artifact: from });
      if (at < 0) refuse("what was signed doesn't name this use");
      const use = `${found.call}/${at}`;
      if (!proving.spent.has(use)) {
        if (!(await deps.WHO.spent(`use/${use}`))) refuse("what was signed was used once already");
        proving.spent.add(use);
      }
    } else if (proof !== undefined) {
      if (proving.runtime === "device") refuse("a call from a device names what it uses");
      proving.unbound = true;
    }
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
  target: URL,
  proving: Proving,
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

  const openedRefresh = await openField(deps, artifact, owner, subject, background, "refresh_token", oauth.refreshToken, signed, proving);
  form.set("refresh_token", openedRefresh.value);
  if (openedRefresh.hosts) secretHosts.refresh_token = openedRefresh.hosts;

  if (oauth.clientSecret) {
    const openedClient = await openField(deps, artifact, owner, subject, background, "client_secret", oauth.clientSecret, signed, proving);
    form.set("client_secret", openedClient.value);
    if (openedClient.hosts) secretHosts.client_secret = openedClient.hosts;
  }

  const scopes = mergeScopes(oauth.scopes);
  if (scopes.length > 0) form.set("scope", scopes.join(" "));

  allowed(tokenUrl, secretHosts, Object.keys(secretHosts));
  // The new access token goes where its refresh token may, so the request it's for must go there too, checked before
  // the refresh token is spent: a provider that rotates it gives the new one only in this answer.
  const hosts = secretHosts.refresh_token ?? oauth.hosts;
  allowed(target, { access_token: hosts }, ["access_token"]);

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

/** Refreshed tokens, sealed to this edge, as `x-one-vault-refreshed` carries them back to the caller to keep. */
const carried = (refreshed: RefreshedTokens) => base64(new TextEncoder().encode(JSON.stringify(refreshed)));

/**
 * Handles `POST /vault/fetch`: authenticates the calling runtime (server or device), authorizes `(subject, owner, background)`,
 * injects secrets by item type (`header`, `query`, `oauth_bearer` with edge OAuth refresh), and streams the response back.
 */
export async function vaultFetch(request: Request, deps: VaultFetchDeps): Promise<Response> {
  const bodyText = await request.text();
  const reqHeaders = Object.fromEntries(request.headers);
  const callerKey = await deps.NETWORK.verifiedKey(request.url, reqHeaders, bodyText);
  if (!callerKey) return deps.NETWORK.unsigned(request.url, reqHeaders);

  const servers = deps.NETWORK.servers ? await deps.NETWORK.servers() : [];
  const runtime: RuntimeKind = servers.includes(callerKey) ? "server" : "device";
  const deviceUser = runtime === "device" ? ((await deps.WHO.device(new URL(request.url).origin, callerKey))?.who ?? null) : null;

  let asked: VaultFetchRequest;
  try {
    asked = JSON.parse(bodyText) as VaultFetchRequest;
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  // Tokens a refresh gave go back even where what follows fails: a rotated refresh token is in no other answer.
  let refreshed: RefreshedTokens | undefined;
  // The account the item is, where it says one in the open (a Google account's address), so an answer or a refusal
  // ("needs signing in again") names which, as `one-vault-account`.
  const plain = asked.fields?.account;
  const account = plain && plain.secret !== true && typeof plain.value === "string" && !/[\r\n]/.test(plain.value) ? plain.value : null;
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
      if (k.toLowerCase() !== "accept-encoding") header(headers, k, v);
    }
    headers.set("accept-encoding", "identity");

    const doFetch = deps.fetch ?? globalThis.fetch;
    const timeoutMs = (req.timeout ?? 30) * 1000;
    const reqBody =
      method === "GET" || method === "HEAD"
        ? undefined
        : req.body_base64
          ? unbase64(req.body_base64)
          : req.body;

    // What a bound call must name for this request (`uses`), from the request as it's sent.
    const bodyBytes = typeof reqBody === "string" ? new TextEncoder().encode(reqBody) : (reqBody ?? new Uint8Array(0));
    const proving: Proving = {
      use: { artifact: asked.artifact, host: site(new URL(req.url)), method, body: await sha256(bodyBytes) },
      caller: callerKey,
      runtime,
      spent: new Set(),
      unbound: false,
    };
    // The request's own nonce, spent once, so whoever sees it can't send it again.
    if (typeof asked.nonce !== "string" || asked.nonce.length < 16) throw new Refused("A request carries a nonce of 16 characters or more.", 400);
    if (!(await deps.WHO.spent(`ask/${callerKey}/${asked.nonce}`))) throw new Refused("This request was sent once already.", 403);

    const secretValues: string[] = [];
    const auth = asked.auth;
    if (!auth || typeof auth !== "object") throw new Refused("Missing auth.", 400);

    if (auth.type === "header") {
      const given = asked.fields?.[auth.field];
      if (!given) throw new Refused(`Missing field ${auth.field}.`, 400);
      const opened = await openField(deps, asked.artifact, owner, subject, background, auth.field, given, asked.signed, proving);
      if (opened.hosts) {
        allowed(targetUrl, { [auth.field]: opened.hosts }, [auth.field]);
        secretValues.push(opened.value);
      }
      header(headers, auth.name, `${auth.prefix ?? ""}${opened.value}`);
    } else if (auth.type === "query") {
      const given = asked.fields?.[auth.field];
      if (!given) throw new Refused(`Missing field ${auth.field}.`, 400);
      const opened = await openField(deps, asked.artifact, owner, subject, background, auth.field, given, asked.signed, proving);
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

      if (oauth && needsTokenRefresh(oauth, Boolean(given)) && oauth.refreshToken) {
        const fresh = await refreshOAuth(deps, asked.artifact, owner, subject, background, oauth, asked.signed, asked.outside, targetUrl, proving);
        accessToken = fresh.accessToken;
        tokenHosts = fresh.hosts;
        refreshed = fresh.refreshed;
      } else if (given) {
        const opened = await openField(deps, asked.artifact, owner, subject, background, field, given, asked.signed, proving);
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

    // What's proven with a call a server relayed, which can't name its uses.
    if (proving.unbound) {
      said("one.vault.unbound", { "one.artifact": asked.artifact, "one.caller": callerKey, "one.runtime": runtime });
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
      const fresh = await refreshOAuth(deps, asked.artifact, owner, subject, background, auth.oauth, asked.signed, asked.outside, targetUrl, proving);
      refreshed = fresh.refreshed;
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
    upstream.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (HOP_BY_HOP.has(lower)) return;
      if (lower === "content-length" && forms.length > 0) return;
      outHeaders.set(name, forms.length > 0 ? blotText(value, forms) : value);
    });
    if (refreshed) outHeaders.set("x-one-vault-refreshed", carried(refreshed));
    if (account) outHeaders.set("one-vault-account", account);

    const outBody =
      upstream.body && secretValues.length > 0
        ? upstream.body.pipeThrough(blottingStream(secretValues))
        : upstream.body;

    return new Response(outBody, { status: upstream.status, headers: outHeaders });
  } catch (error) {
    if (error instanceof Refused) {
      // Said to be this edge's, so a runtime tells its refusal from what a site answered.
      const answer = Response.json({ error: error.message, ...(error.extra ?? {}) }, { status: error.status, headers: { "x-one-vault-refused": "1" } });
      if (refreshed) answer.headers.set("x-one-vault-refreshed", carried(refreshed));
      if (account) answer.headers.set("one-vault-account", account);
      return answer;
    }
    throw error;
  }
}
