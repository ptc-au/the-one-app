// Google Chat API client for the network's own Chat app, authenticating with its service account JSON key
// (`GOOGLE_CHAT_APP_CREDENTIALS`) via RS256 JWT bearer tokens over `env.FETCH`.
import { importPKCS8, SignJWT } from "jose";
import { RefusedError, type Env } from "one";
import {
  EVENT_TYPES,
  extractSubscription,
  formatMessage,
  formatPayload,
  formatSpace,
  type EventPayload,
  type HeldSubscription,
  type MessagePayload,
  type SpaceInfo,
} from "../../../google-chat/v8/server/workspace-events.ts";

const CHAT = "https://chat.googleapis.com/v1/";
const EVENTS = "https://workspaceevents.googleapis.com/v1/";
const TOKEN = "https://oauth2.googleapis.com/token";
const GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

export const BOT_SCOPE = "https://www.googleapis.com/auth/chat.bot";
export const READ_SCOPE = "https://www.googleapis.com/auth/chat.app.messages.readonly";

const FALLBACK = "REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";

type ApiEnv = Env<"FETCH" | "ENVIRONMENT" | "DB">;

// Google's own libraries keep an access token until shortly before its `expires_in`; so does this, per scope, in the
// Actor's database, where every call on every thread finds it.
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

async function signAssertion(email: string, pem: string, scope: string): Promise<string> {
  return new SignJWT({ scope })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(email)
    .setAudience(TOKEN)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(await importPKCS8(pem, "RS256"));
}

function parseServiceAccount(env: Env<"ENVIRONMENT">): { client_email: string; private_key: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(env.ENVIRONMENT.get("GOOGLE_CHAT_APP_CREDENTIALS"));
  } catch {
    throw new RefusedError("GOOGLE_CHAT_APP_CREDENTIALS isn't a service account's JSON key file.");
  }
  const obj = parsed as { client_email?: unknown; private_key?: unknown } | null;
  if (!obj || typeof obj.client_email !== "string" || typeof obj.private_key !== "string") {
    throw new RefusedError("GOOGLE_CHAT_APP_CREDENTIALS isn't a service account's JSON key file.");
  }
  return { client_email: obj.client_email, private_key: obj.private_key };
}

function errorReason(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; error_description?: unknown };
    if (typeof parsed.error === "object" && parsed.error !== null && typeof parsed.error.message === "string") return parsed.error.message;
    if (typeof parsed.error_description === "string") return parsed.error_description;
    if (typeof parsed.error === "string") return parsed.error;
  } catch {}
  return body ? body.slice(0, 300) : "no answer";
}

function advice(status: number, scope: string, path: string, msg: string, app: string): string {
  if (status === 404 && path.startsWith("/v1/subscriptions/")) return "That Workspace Events subscription no longer exists at Google.";
  if (scope === BOT_SCOPE) return `${app} posts, edits and deletes only in a space it's a member of: add it to the space in Google Chat.`;
  if (status === 404 && scope === READ_SCOPE) {
    return `${app} couldn't find that space: check the space name and make sure ${app} is a member of it in Google Chat.`;
  }
  if (/not a member|not in (this|the) space/i.test(msg)) {
    return `${app} reads only in a space it's a member of: add it to the space in Google Chat.`;
  }
  return `Reading messages and watching a space need a Workspace admin's one-time approval of ${app} (Google Chat App's skill says how), and ${app} must be a member of the space.`;
}

function refuseOrThrow(config: Record<string, string>, scope: string, method: string, url: string, status: number, body: string): never {
  const path = new URL(url).pathname;
  const msg = errorReason(body);
  if (status === 403 || status === 404) {
    const app = config.display_name || "The Chat app";
    throw new RefusedError(`Google answered ${method} ${path} with ${status}: ${msg}\n\n${advice(status, scope, path, msg, app)}`);
  }
  throw new Error(`Google answered ${method} ${path} with ${status}: ${msg}`);
}

async function fetchToken(env: ApiEnv, config: Record<string, string>, scope: string): Promise<string> {
  const kept = env.DB.sql.exec<{ token: string }>("select token from tokens where scope = ? and expires_at > ?", scope, Date.now()).toArray()[0];
  if (kept) return kept.token;
  const { client_email, private_key } = parseServiceAccount(env);
  const assertion = await signAssertion(client_email, private_key, scope);
  const form = new URLSearchParams({ grant_type: GRANT, assertion }).toString();
  const res = await env.FETCH(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const body = await res.text();
  if (res.status === 200) {
    const given = JSON.parse(body) as { access_token?: unknown; expires_in?: unknown };
    const token = given.access_token;
    if (typeof token === "string" && token) {
      const lasts = typeof given.expires_in === "number" ? given.expires_in * 1000 - EXPIRY_SKEW_MS : 0;
      if (lasts > 0) env.DB.sql.exec("insert or replace into tokens (scope, token, expires_at) values (?, ?, ?)", scope, token, Date.now() + lasts);
      return token;
    }
    throw new Error("Google gave Google Chat App no access token.");
  }
  const msg = errorReason(body);
  if ((res.status === 400 || res.status === 403) && scope === READ_SCOPE && /unauthorized_client|access_denied|invalid_scope|admin|approv/i.test(msg)) {
    const app = config.display_name || "The Chat app";
    throw new RefusedError(
      `Google gave Google Chat App no access token (${res.status}): ${msg}\n\nReading messages and watching a space need a Workspace admin's one-time approval of ${app} (Google Chat App's skill says how).`,
    );
  }
  throw new Error(`Google gave Google Chat App no access token (${res.status}): ${msg}`);
}

function buildUrl(base: string, query?: Record<string, string | number | boolean | undefined | null>): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  return url.toString();
}

async function rawFetch(env: ApiEnv, config: Record<string, string>, scope: string, method: string, url: string, json?: unknown): Promise<{ status: number; body: string }> {
  const send = async () =>
    env.FETCH(url, {
      method,
      headers: { authorization: `Bearer ${await fetchToken(env, config, scope)}`, "content-type": "application/json" },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
  let res = await send();
  // A kept token Google no longer accepts (revoked, or the key rotated) is dropped once, and the call made again.
  if (res.status === 401) {
    env.DB.sql.exec("delete from tokens where scope = ?", scope);
    res = await send();
  }
  return { status: res.status, body: await res.text() };
}

async function request<T>(env: ApiEnv, config: Record<string, string>, scope: string, method: string, url: string, json?: unknown): Promise<T> {
  const { status, body } = await rawFetch(env, config, scope, method, url, json);
  if (status >= 200 && status < 300) return (body ? JSON.parse(body) : undefined) as T;
  refuseOrThrow(config, scope, method, url, status, body);
}

export async function apiSpaces(
  env: ApiEnv,
  config: Record<string, string>,
  pageSize: number,
  pageToken?: string,
): Promise<{ spaces: SpaceInfo[]; next_page_token: string | null }> {
  const found = await request<{ spaces?: Record<string, unknown>[]; nextPageToken?: string }>(
    env,
    config,
    BOT_SCOPE,
    "GET",
    buildUrl(`${CHAT}spaces`, { pageSize, pageToken }),
  );
  return { spaces: (found.spaces ?? []).map(formatSpace), next_page_token: found.nextPageToken ?? null };
}

export async function apiMessages(
  env: ApiEnv,
  config: Record<string, string>,
  space: string,
  pageSize: number,
  pageToken?: string,
): Promise<{ messages: MessagePayload[]; next_page_token: string | null }> {
  const found = await request<{ messages?: Record<string, unknown>[]; nextPageToken?: string }>(
    env,
    config,
    READ_SCOPE,
    "GET",
    buildUrl(`${CHAT}${space}/messages`, { pageSize, pageToken, orderBy: "createTime desc" }),
  );
  return { messages: (found.messages ?? []).map((m) => formatMessage(m, space)), next_page_token: found.nextPageToken ?? null };
}

export async function apiMessagesSince(
  env: ApiEnv,
  config: Record<string, string>,
  space: string,
  since: string,
  pageToken?: string,
): Promise<{ messages: EventPayload[]; next_page_token: string | null }> {
  const found = await request<{ messages?: Record<string, unknown>[]; nextPageToken?: string }>(
    env,
    config,
    READ_SCOPE,
    "GET",
    buildUrl(`${CHAT}${space}/messages`, { filter: `createTime > "${since}"`, pageSize: 100, pageToken }),
  );
  return { messages: (found.messages ?? []).map((m) => formatPayload({ message: m })), next_page_token: found.nextPageToken ?? null };
}

export async function apiSendMessage(
  env: ApiEnv,
  config: Record<string, string>,
  space: string,
  text: string,
  thread: string | null,
  requestId?: string,
): Promise<{ name: string; thread: string | null; text: string; create_time: string }> {
  const body = thread ? { text, thread: { name: thread } } : { text };
  const url = buildUrl(`${CHAT}${space}/messages`, {
    messageReplyOption: thread ? FALLBACK : undefined,
    requestId,
  });
  const msg = await request<{ name?: string; thread?: { name?: string }; text?: string; createTime?: string }>(env, config, BOT_SCOPE, "POST", url, body);
  return {
    name: msg.name ?? "",
    thread: msg.thread?.name ?? thread,
    text: msg.text ?? "",
    create_time: msg.createTime ?? "",
  };
}

export async function apiEditMessage(
  env: ApiEnv,
  config: Record<string, string>,
  name: string,
  text: string,
): Promise<{ name: string; text: string }> {
  const msg = await request<{ name?: string; text?: string }>(env, config, BOT_SCOPE, "PATCH", `${CHAT}${name}?updateMask=text`, { text });
  return { name: msg.name ?? "", text: msg.text ?? "" };
}

export async function apiDeleteMessage(env: ApiEnv, config: Record<string, string>, name: string): Promise<void> {
  await request(env, config, BOT_SCOPE, "DELETE", `${CHAT}${name}`);
}

export async function apiSubscribe(
  env: ApiEnv,
  config: Record<string, string>,
  space: string,
  topic: string,
): Promise<{ space: string; subscription: string; expire_time: string | null }> {
  const op = await request<Record<string, unknown>>(env, config, READ_SCOPE, "POST", `${EVENTS}subscriptions`, {
    targetResource: `//chat.googleapis.com/${space}`,
    eventTypes: EVENT_TYPES,
    notificationEndpoint: { pubsubTopic: topic },
    payloadOptions: { includeResource: true },
  });
  const sub = extractSubscription(op);
  return { space, subscription: sub.name, expire_time: sub.expireTime };
}

export async function apiUnsubscribe(env: ApiEnv, config: Record<string, string>, name: string): Promise<void> {
  await request(env, config, BOT_SCOPE, "DELETE", `${EVENTS}${name}?allowMissing=true`);
}

export async function apiSubscriptions(
  env: ApiEnv,
  config: Record<string, string>,
  space: string,
  pageToken?: string,
): Promise<HeldSubscription[]> {
  const filter = `event_types:"${EVENT_TYPES[0]}" AND target_resource="//chat.googleapis.com/${space}"`;
  const found = await request<{ subscriptions?: Record<string, unknown>[]; nextPageToken?: string }>(
    env,
    config,
    BOT_SCOPE,
    "GET",
    buildUrl(`${EVENTS}subscriptions`, { filter, pageToken }),
  );
  const held: HeldSubscription[] = (found.subscriptions ?? []).map((sub) => ({
    space,
    subscription: String(sub.name ?? ""),
    expire_time: typeof sub.expireTime === "string" ? sub.expireTime : null,
    state: typeof sub.state === "string" ? sub.state : null,
    topic: typeof (sub.notificationEndpoint as { pubsubTopic?: unknown } | undefined)?.pubsubTopic === "string"
      ? ((sub.notificationEndpoint as { pubsubTopic: string }).pubsubTopic)
      : null,
  }));
  if (found.nextPageToken) held.push(...(await apiSubscriptions(env, config, space, found.nextPageToken)));
  return held;
}

export async function apiRenew(
  env: ApiEnv,
  config: Record<string, string>,
  name: string,
): Promise<{ ok: true; subscription: string; expire_time: string | null } | { ok: false; notFound: true }> {
  const url = `${EVENTS}${name}?updateMask=ttl`;
  const { status, body } = await rawFetch(env, config, READ_SCOPE, "PATCH", url, { ttl: "0s" });
  if (status >= 200 && status < 300) {
    const sub = extractSubscription(JSON.parse(body) as Record<string, unknown>);
    return { ok: true, subscription: sub.name, expire_time: sub.expireTime };
  }
  if (status === 404) return { ok: false, notFound: true };
  refuseOrThrow(config, READ_SCOPE, "PATCH", url, status, body);
}
