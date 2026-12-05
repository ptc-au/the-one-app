// What the Vault does with a secret, here at the edge, so no server ever holds one. Each field of an item that's
// secret is kept sealed to the edge's key, with the websites it's for (`Who.vaultSealed`), and only the edge opens it:
// for a call its owner's device signed, or what one of them granted (`Who.vaultOpened`). A server asks for what it
// needs done with one, signed with its own key (`core/runtime/src/bindings/edge.rs`): a web request with it filled in
// (`fetch`), an
// OAuth token request (`token`), a GitHub App's JSON Web Token (`jwt`), it sealed to a device (`open`), an app's data
// encrypted or opened with it as a key (`encrypt`, `decrypt`), or a value sealed (`seal`, `typed`, or a key made here). What it's given back has no secret in it but where a trusted app's code asks for the value
// itself (`open`), which is said in the network's telemetry.
import { env } from "cloudflare:workers";
import { member, said, type OpenedResult } from "./fetch.ts";

declare global {
  namespace Cloudflare {
    interface Env {
      /** Set only where the network is being built, on this machine (`core/edge/edge.js`). */
      BUILDING?: boolean;
      WHO: {
        vaultOpened(artifact: string, field: string, sealed: string, signed: unknown, moving?: boolean): Promise<OpenedResult>;
        vaultSealed(artifact: string, field: string, value: string, hosts: string[], made?: number): Promise<string>;
        device(origin: string, device: string): Promise<{ device: string; who: string } | null>;
        typedOpened(sealed: string, signed: unknown, owner: string): Promise<{ value: string; unproven?: string } | null>;
        sealedTo(device: string, xWing: string, about: string, data: string): Promise<string>;
        spent(key: string): Promise<boolean>;
      };
    }
  }
}

/** Something a server asked that can't be done, said as it's answered, with why where it's that nobody asked for a secret. */
class Refused extends Error {
  constructor(
    message: string,
    readonly unproven?: string,
  ) {
    super(message);
  }
}

/** Whose a Vault item is, by its artifact (`<owner>/made/vault/<id>`). */
const owner = (artifact: string) => artifact.match(/^((?:users|groups)\/[^/]+|network)\/made\/vault\/[^/]+$/)?.[1] ?? null;

/**
 * Each of `fields`, opened: a secret one, `{sealed}`, by the edge, for what `signed` shows its owner asked; one that
 * isn't, `{value}`, as it is. With the websites each secret is for. A secret that wasn't asked for by its owner is
 * still opened while it's kept as waiting on its owner's answer (expand), and said (`one.vault.unproven`), or refused
 * and said (`one.vault.refused`); either way why is in what's answered (`unproven`), so the Vault asks its owner to
 * allow it.
 */
async function opened(server: string, artifact: string, fields: Record<string, Given>, signed: unknown, moving = false) {
  const values: Record<string, string> = {};
  const secret: Record<string, string[]> = {};
  let unproven: string | undefined;
  for (const [field, given] of Object.entries(fields ?? {})) {
    if (typeof given?.value === "string") {
      values[field] = given.value;
      // A secret kept from before it was sealed here goes only where its item's websites are, as the server says.
      if (given.secret) secret[field] = given.hosts ?? [];
    } else if (typeof given?.sealed === "string") {
      // Another item of the same owner's may give one, as a client's secret does a sign-in's token request.
      const from = given.artifact ?? artifact;
      if (owner(from) !== owner(artifact)) throw new Refused(`${field} is another's.`);
      const found = await env.WHO.vaultOpened(from, given.field ?? field, given.sealed, signed, moving);
      if ("error" in found) {
        if (found.unproven) said("one.vault.refused", { "one.artifact": from, "one.field": given.field ?? field, "one.server": server, "one.problem": found.unproven });
        throw new Refused(found.error, found.unproven);
      }
      // A group's item: only someone in the group now (`member`), whatever they kept of it once they left.
      const group = owner(from);
      if (group?.startsWith("groups/") && !found.unproven && found.signer && !(await member(env, group, found.signer))) {
        const why = `${found.signer.who} isn't in ${group}`;
        said("one.vault.refused", { "one.artifact": from, "one.field": given.field ?? field, "one.server": server, "one.problem": why });
        throw new Refused(why);
      }
      if (found.unproven) {
        said("one.vault.unproven", { "one.artifact": from, "one.field": given.field ?? field, "one.server": server, "one.problem": found.unproven });
        unproven = found.unproven;
      }
      values[field] = found.value;
      secret[field] = found.hosts;
    } else throw new Refused(`${field} is given as {value} or {sealed}.`);
  }
  return { values, secret, unproven };
}

/** What's answered, with why a secret it used was opened for nobody's asking, where one was (`opened`). */
const saying = <T extends object>(answer: T, unproven: string | undefined) => (unproven ? { ...answer, unproven } : answer);

/** A field as a server gives it: its value, where it isn't secret, or as it's sealed, of `artifact` and `field` where it's another item's or field's. */
type Given = { value?: string; sealed?: string; artifact?: string; field?: string; secret?: boolean; hosts?: string[] };

/** A value sealed for an item's field, as the Vault keeps it: with its length and the first 8 hex of its SHA-256, which tell it from another. */
async function kept(artifact: string, field: string, value: string, hosts: string[], made?: number) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  const sha256 = [...hash.slice(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return { sealed: await env.WHO.vaultSealed(artifact, field, value, hosts, made), length: [...value].length, sha256 };
}

/** A site as it's named: its host, with its port if that isn't https's own. A secret goes only over https. */
function site(url: URL) {
  if (url.protocol !== "https:") throw new Refused("A request goes to an https address.");
  if (url.username || url.password) throw new Refused("A request names nobody before its site, as user@ would.");
  return url.port && url.port !== "443" ? `${url.hostname}:${url.port}` : url.hostname;
}

/** That `url` goes only where each secret it's sent with may go. */
function allowed(url: URL, secret: Record<string, string[]>, used: string[]) {
  const to = site(url);
  for (const field of used) if (secret[field] && !secret[field].includes(to)) throw new Refused(`${field} is used only with ${secret[field].join(", ") || "no site"}, and that's ${to}.`);
}

const PLACEHOLDER = /\{\{([A-Za-z0-9_]+)\}\}/g;
const named = (text: string) => [...text.matchAll(PLACEHOLDER)].map(([, field]) => field);
const fill = (text: string, values: Record<string, string>, as: (value: string) => string) =>
  text.replace(PLACEHOLDER, (_all, field: string) => {
    if (!(field in values)) throw new Refused(`It has no field named ${field}.`);
    return as(values[field]);
  });

/** A secret as a site may say it back: as it is, escaped in a JSON string, URL-encoded, or in base64, padded or not, standard or URL-safe. */
function forms(value: string) {
  if (!value) return [];
  const bytes = new TextEncoder().encode(value);
  const b64 = btoa(String.fromCharCode(...bytes));
  const url = b64.replace(/\+/g, "-").replace(/\//g, "_");
  return [value, JSON.stringify(value).slice(1, -1), new URLSearchParams({ v: value }).toString().slice(2), encodeURIComponent(value), b64, b64.replace(/=+$/, ""), url, url.replace(/=+$/, "")];
}

/** `text` with every form of each of `secrets` blotted out. */
function blotted(text: string, secrets: string[]) {
  const all = [...new Set(secrets.flatMap(forms))].sort((a, b) => b.length - a.length);
  return all.reduce((text, form) => text.split(form).join("[secret]"), text);
}

const base64 = (bytes: Uint8Array) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};
const unbase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/**
 * Where a request to `url` goes: there, or in a network being built, which its edge alone knows (`BUILDING`), to the
 * emulator of the outside service it's for, as its server says (`outside`, from `tooling/emulate`), the longest
 * address that starts it. Only once where it may go is checked.
 */
function outgoing(url: URL, outside: unknown) {
  if (!env.BUILDING || typeof outside !== "object" || outside === null) return url;
  const from = Object.keys(outside).filter((address) => url.href.startsWith(address)).sort((a, b) => b.length - a.length)[0];
  return from ? new URL((outside as Record<string, string>)[from] + url.href.slice(from.length)) : url;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

/**
 * A web request with `{{<field>}}` filled in from an item's fields wherever it's written: in the URL (percent-encoded),
 * a header, or the body (escaped as a JSON string's text in a JSON one), only to a website each secret it uses is for,
 * checked once it's filled in. What the site answers has every secret blotted out. A redirect is answered as it is,
 * not followed: it may lead to another site.
 */
async function fetched(server: string, asked: { artifact: string; fields: Record<string, Given>; request: Request_; signed?: unknown; outside?: unknown }) {
  const { artifact, request } = asked;
  const { values, secret, unproven } = await opened(server, artifact, asked.fields, asked.signed);
  const headers = Object.entries(request.headers ?? {});
  const used = [...new Set([request.url, request.body ?? "", ...headers.flat()].flatMap(named))];
  const url = new URL(fill(request.url, values, (value) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)));
  allowed(url, secret, used);
  const plain = (text: string) => fill(text, values, (value) => value);
  const sent = new Headers();
  for (const [name, value] of headers) {
    if (name.toLowerCase() === "accept-encoding") continue;
    // A value with a line break in it, as a key file's, is no header's (RFC 9110 5.5): a refusal, never this edge's error.
    try {
      sent.set(plain(name), plain(value));
    } catch {
      throw new Refused(`The header ${name} can't hold that value: a header's value has no line breaks.`);
    }
  }
  sent.set("accept-encoding", "identity");
  const method = (request.method ?? "GET").toUpperCase();
  if (!METHODS.includes(method)) throw new Refused("A request's method is GET, POST, PUT, PATCH, DELETE or HEAD.");
  const json = /json/i.test(sent.get("content-type") ?? "");
  const body = request.body_base64 ? unbase64(request.body_base64) : request.body != null ? fill(request.body, values, (value) => (json ? JSON.stringify(value).slice(1, -1) : value)) : undefined;
  let response: Response;
  try {
    response = await fetch(outgoing(url, asked.outside), { method, headers: sent, body: method === "GET" || method === "HEAD" ? undefined : body, redirect: "manual", signal: AbortSignal.timeout((request.timeout ?? 15) * 1000) });
  } catch {
    throw new Refused(`${url.host} couldn't be reached.`);
  }
  const secrets = Object.keys(secret).map((field) => values[field]);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let answer: { body?: string; body_base64?: string };
  try {
    answer = { body: blotted(text.decode(bytes), secrets) };
  } catch {
    answer = { body_base64: base64(bytes) };
  }
  const answered: Record<string, string> = {};
  response.headers.forEach((value, name) => (answered[name] = blotted(value, secrets)));
  return saying({ status: response.status, headers: answered, ...answer }, unproven);
}

interface Request_ {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  body_base64?: string;
  timeout?: number;
}

/** The claims an OpenID Connect ID token says, unchecked, as the Vault took them before: who signed in. */
function claims(token: unknown) {
  if (typeof token !== "string") return {};
  try {
    return JSON.parse(new TextDecoder().decode(unbase64(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(token.split(".")[1].length / 4) * 4, "="))));
  } catch {
    throw new Refused("The ID token isn't one.");
  }
}

/**
 * An OAuth token request (RFC 6749 4.1.3, 6) to `url` with `form`, and the secrets among it, `secret` (a refresh token,
 * a client secret), opened here: the tokens it gives are sealed here for the item's websites, `hosts`, or where it's a
 * refresh, for the websites its refresh token was. Gives what isn't secret of what the service said, and the tokens sealed.
 */
async function token(server: string, asked: { artifact: string; url: string; form: Record<string, string>; secret?: Record<string, Given>; hosts: string[]; signed?: unknown; outside?: unknown }) {
  const { artifact } = asked;
  const { values, secret, unproven } = await opened(server, artifact, asked.secret ?? {}, asked.signed);
  const url = new URL(asked.url);
  allowed(url, secret, Object.keys(secret));
  const form = new URLSearchParams({ ...asked.form, ...values });
  let response: Response;
  try {
    response = await fetch(outgoing(url, asked.outside), { method: "POST", body: form, redirect: "manual", headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Refused(`${url.host} couldn't be reached for tokens.`);
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status !== 200 || typeof body?.access_token !== "string") {
    const error = typeof body?.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : null;
    return saying({ status: response.status, error }, unproven);
  }
  const hosts = secret.refresh_token ?? asked.hosts;
  const sealed: Record<string, Awaited<ReturnType<typeof kept>>> = {};
  // Made here just now, so the sign-in they're for moves them to its item with nobody's device asking (`vaultOpened`).
  for (const field of ["access_token", "refresh_token"]) if (typeof body[field] === "string") sealed[field] = await kept(artifact, field, body[field] as string, hosts, Date.now());
  return saying({ status: 200, sealed, expires_in: body.expires_in ?? null, scope: body.scope ?? null, token_type: body.token_type ?? null, claims: claims(body.id_token) }, unproven);
}

/** A DER length. */
const length = (n: number) => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);

/** An RSA private key from its PEM, PKCS #8 or PKCS #1 (`BEGIN RSA PRIVATE KEY`, as GitHub gives an app's), for signing with RS256. */
async function rsa(pem: string) {
  const der = unbase64(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
  // PKCS #1 is wrapped in PKCS #8 (RFC 5208): its version, the rsaEncryption algorithm, then it as an octet string.
  const pkcs8 = pem.includes("BEGIN RSA PRIVATE KEY")
    ? (() => {
        const inner = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00, 0x04, ...length(der.length), ...der];
        return new Uint8Array([0x30, ...length(inner.length), ...inner]);
      })()
    : der;
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

const base64url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A JSON Web Token (RFC 7519) with `claims`, signed with RS256 by the item's private key, as a GitHub App's are. */
async function jwt(server: string, asked: { artifact: string; field: string; sealed: string; claims: Record<string, unknown>; signed?: unknown }) {
  const { values, unproven } = await opened(server, asked.artifact, { [asked.field]: { sealed: asked.sealed } }, asked.signed);
  const body = `${base64url(new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })))}.${base64url(new TextEncoder().encode(JSON.stringify(asked.claims)))}`;
  const key = await rsa(values[asked.field]).catch(() => {
    throw new Refused(`${asked.field} isn't an RSA private key.`);
  });
  return saying({ jwt: `${body}.${base64url(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body))))}` }, unproven);
}

/**
 * A field's value, sealed to a device of its owner's with the X-Wing key it published, for what `about` says, which only
 * it opens; or, for a trusted app's own code that runs a command with it, the value, which is said.
 */
async function open(server: string, asked: { artifact: string; field: string; sealed: string; to?: { device: string; x_wing: string; about: string }; signed?: unknown }) {
  const { values, unproven } = await opened(server, asked.artifact, { [asked.field]: { sealed: asked.sealed } }, asked.signed);
  const value = values[asked.field];
  if (asked.to) return saying({ sealed: await env.WHO.sealedTo(asked.to.device, asked.to.x_wing, asked.to.about, value) }, unproven);
  said("one.vault.opened", { "one.artifact": asked.artifact, "one.field": asked.field, "one.server": server });
  return saying({ value }, unproven);
}

/**
 * Values sealed to the edge for an item's fields, for the websites `hosts`, as the Vault keeps them (`kept`): each
 * given as it is (`value`, as a server had it before, or a browser sent it), as a device sealed it to the edge as its
 * person typed it (`typed`, opened only for the call that carried it), or as it was sealed already (`sealed`), for
 * other websites now, or from another item of the same owner's, as a sign-in's tokens are for the item they're kept in.
 */
async function seal(server: string, asked: { artifact: string; fields: Record<string, Given & { typed?: string; secret?: false; random?: number }>; hosts: string[]; signed?: unknown }) {
  const artifact = asked.artifact;
  const whose = owner(artifact);
  if (!whose) throw new Refused("That isn't a Vault item.");
  const sealed: Record<string, Awaited<ReturnType<typeof kept>> | { value: string }> = {};
  for (const [field, given] of Object.entries(asked.fields ?? {})) {
    let value: string;
    if (typeof given?.value === "string") value = given.value;
    else if (typeof given?.typed === "string") {
      const typed = await env.WHO.typedOpened(given.typed, asked.signed, whose);
      if (!typed) throw new Refused(NOT_TYPED);
      if (typed.unproven) said("one.vault.unproven", { "one.artifact": artifact, "one.field": field, "one.server": server, "one.problem": typed.unproven });
      // Only for the field the call its device signed gives it as: no other field, and no other call.
      const call = signedFor(asked.signed, field, given.typed);
      if (!call) throw new Refused(`That wasn't encrypted on a device for ${field}, so it isn't kept.`);
      // A field its person said isn't secret, as their device signed it (`vault_set`'s `secret: false`), is given back
      // as it is, to keep where it's shown; never one the server alone says isn't.
      if (given.secret === false) {
        if (typed.unproven || call.secret) throw new Refused(`${field} is a secret, so it's kept sealed.`);
        sealed[field] = { value: typed.value };
        continue;
      }
      value = typed.value;
    } else if (typeof given?.sealed === "string") value = (await opened(server, artifact, { [field]: given }, asked.signed, true)).values[field];
    // A key made here, which no server ever holds, as an app's `Vault.encrypt/5` is: its bytes, in base64.
    else if (given?.random === 32) value = base64(crypto.getRandomValues(new Uint8Array(32)));
    else throw new Refused(`${field} is given as {value}, {typed}, {sealed} or {random: 32}.`);
    sealed[field] = await kept(artifact, field, value, asked.hosts ?? []);
  }
  return { sealed };
}

/** What a server says when a value it was given to keep wasn't sealed to this edge on its person's device. */
const NOT_TYPED =
  "That wasn't encrypted on a device for this server, so it isn't kept.\n\nA secret is typed on a device of yours, or given there to `one`'s own tool, never in code mode. An assistant in code mode or anywhere else asks its person for it with `vault_request`, which has them type it on their device.";

/**
 * What a device signed of `typed` as the value of `field`: `vault_set`'s `value` for its `field` (a secret unless it
 * says `secret: false`), or one of `vault_answer`'s `secrets` by that name. `null` where the call it signed is neither,
 * so a value sealed for one call isn't kept for another's field.
 */
function signedFor(signed: unknown, field: string, typed: string): { secret: boolean } | null {
  try {
    const { name, arguments: args } = JSON.parse((signed as { payload: string }).payload) as { name: string; arguments: Record<string, unknown> };
    if (name === "vault_set" && args.field === field && args.value === typed) return { secret: args.secret !== false };
    const secrets = args.secrets as Record<string, unknown> | undefined;
    if (name === "vault_answer" && secrets && Object.hasOwn(secrets, field) && secrets[field] === typed) return { secret: true };
  } catch {
    // What wasn't signed as a call says nothing.
  }
  return null;
}

/** An AES-256-GCM key, from an item's field: 32 bytes, in base64, as `seal` makes one with `{random: 32}`. */
async function aes(values: Record<string, string>, field: string) {
  const bytes = (() => {
    try {
      return unbase64(values[field]);
    } catch {
      return new Uint8Array();
    }
  })();
  if (bytes.length !== 32) throw new Refused(`${field} isn't an AES-256 key.`);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

type Crypted = { artifact: string; field: string; key: Given; data: string; aad?: string; signed?: unknown };

/**
 * `data` (base64) encrypted with AES-256-GCM by the item's key `field`, with `aad` as what it's bound to: its 12-byte IV,
 * its 16-byte tag, then it, in base64, as an app keeps what only its key opens, so the key goes nowhere.
 */
async function encrypt(server: string, asked: Crypted) {
  const { values, unproven } = await opened(server, asked.artifact, { [asked.field]: asked.key }, asked.signed);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode(asked.aad ?? "");
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, await aes(values, asked.field), unbase64(asked.data)));
  const at = sealed.length - 16;
  return saying({ data: base64(new Uint8Array([...iv, ...sealed.subarray(at), ...sealed.subarray(0, at)])) }, unproven);
}

/** What `encrypt` gave, as `data`, opened by the item's key `field` where it's bound to `aad`. */
async function decrypt(server: string, asked: Crypted) {
  const { values, unproven } = await opened(server, asked.artifact, { [asked.field]: asked.key }, asked.signed);
  const bytes = unbase64(asked.data);
  if (bytes.length < 28) throw new Refused("That isn't what's encrypted with a key.");
  const additionalData = new TextEncoder().encode(asked.aad ?? "");
  const together = new Uint8Array([...bytes.subarray(28), ...bytes.subarray(12, 28)]);
  let data: ArrayBuffer;
  try {
    data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData }, await aes(values, asked.field), together);
  } catch {
    throw new Refused(`It doesn't open with ${asked.field}.`);
  }
  return saying({ data: base64(new Uint8Array(data)) }, unproven);
}

const ASKS: Record<string, (server: string, asked: never) => Promise<unknown>> = { fetch: fetched, token, jwt, open, seal, encrypt, decrypt };

/** What a server of the network asks of the Vault's edge (`/vault/secrets/<what>`), signed with its key. */
export async function secrets(request: Request, what: string) {
  const body = await request.text();
  const server = await env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);
  if (!server) return env.NETWORK.unsigned(request.url, Object.fromEntries(request.headers));
  if (!(await env.NETWORK.servers()).includes(server)) return Response.json({ error: "Only a server of the network asks this" }, { status: 403 });
  const ask = ASKS[what];
  if (!ask) return Response.json({ error: `The Vault's edge does fetch, token, jwt, open, seal, encrypt or decrypt, not ${what}.` }, { status: 404 });
  try {
    const asked = JSON.parse(body);
    if (!owner(String(asked.artifact))) throw new Refused("That isn't a Vault item.");
    // The request's own nonce, spent once, so whoever sees it can't send it again. None from a server from before it
    // had one, said until none are seen (expand, by `core/protocol.json`).
    if (typeof asked.nonce !== "string" || asked.nonce.length < 16) said("one.vault.unbound", { "one.artifact": String(asked.artifact), "one.server": server, "one.form": "nonce" });
    else if (!(await env.WHO.spent(`ask/${server}/${asked.nonce}`))) throw new Refused("This request was sent once already.");
    return Response.json(await ask(server, asked as never));
  } catch (error) {
    if (error instanceof Refused) return Response.json({ error: error.message, ...(error.unproven && { unproven: error.unproven }) }, { status: 422 });
    throw error;
  }
}
