// @pure
// Pure Workspace Events reconciliation, Google Chat payload formatting, and shared schemas for `google-chat` and `google-chat-app`.
import type { JsonObject } from "one";

export const EVENT_TYPES = [
  "google.workspace.chat.message.v1.created",
  "google.workspace.chat.message.v1.updated",
  "google.workspace.chat.message.v1.deleted",
  "google.workspace.chat.reaction.v1.created",
  "google.workspace.chat.reaction.v1.deleted",
] as const;

export const HAPPENED: Readonly<Record<string, string>> = {
  "google.workspace.chat.message.v1.created": "message_created",
  "google.workspace.chat.message.v1.updated": "message_updated",
  "google.workspace.chat.message.v1.deleted": "message_deleted",
  "google.workspace.chat.reaction.v1.created": "reaction_created",
  "google.workspace.chat.reaction.v1.deleted": "reaction_deleted",
};

export interface HeldSubscription {
  readonly space: string;
  readonly subscription: string;
  readonly expire_time: string | null;
  readonly state: string | null;
  readonly topic: string | null;
}

export interface ReconcileStep {
  readonly delete: readonly string[];
  readonly keep: HeldSubscription | null;
  readonly then: "create" | "renew" | "none";
}

const TWO_HOURS_MS = 2 * 3600 * 1000;

function endsBy(expireTime: string | null, timeMs: number): boolean {
  if (!expireTime) return true;
  const parsed = Date.parse(expireTime);
  return Number.isNaN(parsed) || parsed <= timeMs;
}

/**
 * The step for a space, given whether anyone watches it, the subscriptions Google holds of it, the topic and the time.
 * While anyone watches a space, Google should hold one active subscription sending to `topic` (the first by name); once
 * nobody does, none.
 */
export function nextStep(watched: boolean, held: readonly HeldSubscription[], topic: string, nowMs: number): ReconcileStep {
  if (!watched) return { delete: held.map((s) => s.subscription), keep: null, then: "none" };
  const usable: HeldSubscription[] = [];
  const other: HeldSubscription[] = [];
  for (const sub of held) {
    if (sub.state === "ACTIVE" && sub.topic === topic && !endsBy(sub.expire_time, nowMs)) usable.push(sub);
    else other.push(sub);
  }
  usable.sort((a, b) => (a.subscription < b.subscription ? -1 : a.subscription > b.subscription ? 1 : 0));
  if (usable.length === 0) return { delete: other.map((s) => s.subscription), keep: null, then: "create" };
  const [kept, ...extra] = usable;
  return {
    delete: [...other, ...extra].map((s) => s.subscription),
    keep: kept,
    then: endsBy(kept.expire_time, nowMs + TWO_HOURS_MS) ? "renew" : "none",
  };
}

export function subscriptionOf(source: unknown): string | null {
  return typeof source === "string" && source.startsWith("//workspaceevents.googleapis.com/")
    ? source.slice("//workspaceevents.googleapis.com/".length)
    : null;
}

function parts(name: unknown, count: number): string | null {
  if (typeof name !== "string") return null;
  const split = name.split("/");
  return split.length >= count ? split.slice(0, count).join("/") : null;
}

export function emojiText(emoji: unknown): string | null {
  if (!emoji || typeof emoji !== "object") return null;
  const e = emoji as { unicode?: unknown; customEmoji?: { name?: unknown; uid?: unknown } };
  if (typeof e.unicode === "string") return e.unicode;
  if (e.customEmoji && typeof e.customEmoji === "object") {
    if (typeof e.customEmoji.name === "string") return e.customEmoji.name;
    if (typeof e.customEmoji.uid === "string") return e.customEmoji.uid;
  }
  return null;
}

export interface SpaceInfo {
  readonly name: string;
  readonly display_name: string | null;
  readonly type: string | null;
}

export interface MessagePayload {
  readonly space: string | null;
  readonly thread: string | null;
  readonly message: string | null;
  readonly text: string | null;
  readonly sender: string | null;
  readonly sender_name: string | null;
  readonly sender_type: string | null;
  readonly create_time: string | null;
}

export interface EventPayload extends MessagePayload {
  readonly emoji: string | null;
  readonly reaction: string | null;
}

const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" ? (v as Record<string, unknown>) : undefined);

export const formatSpace = (s: Record<string, unknown>): SpaceInfo => ({
  name: String(s.name ?? ""),
  display_name: strOrNull(s.displayName),
  type: strOrNull(s.type),
});

export function formatMessage(m: Record<string, unknown>, space: string | null): MessagePayload {
  const sender = obj(m.sender);
  return {
    space,
    thread: strOrNull(obj(m.thread)?.name),
    message: strOrNull(m.name),
    text: strOrNull(m.text),
    sender: strOrNull(sender?.name),
    sender_name: strOrNull(sender?.displayName),
    sender_type: strOrNull(sender?.type),
    create_time: strOrNull(m.createTime),
  };
}

export function formatPayload(event: Record<string, unknown>): EventPayload {
  const message = obj(event.message);
  if (message) {
    const space = strOrNull(obj(message.space)?.name) ?? parts(message.name, 2) ?? strOrNull(obj(event.space)?.name);
    return { ...formatMessage(message, space), emoji: null, reaction: null };
  }
  const reaction = obj(event.reaction) ?? {};
  const user = obj(reaction.user);
  return {
    space: parts(reaction.name, 2),
    thread: null,
    message: parts(reaction.name, 4),
    text: null,
    sender: strOrNull(user?.name),
    sender_name: null,
    sender_type: strOrNull(user?.type),
    emoji: emojiText(reaction.emoji),
    reaction: strOrNull(reaction.name),
    create_time: null,
  };
}

export const createdId = (message: string | null): string => `created:${message ?? ""}`;

export function maxTime(since: string, times: readonly (string | null | undefined)[]): string {
  let best = since;
  let bestMs = Date.parse(since);
  for (const at of times) {
    if (!at) continue;
    const ms = Date.parse(at);
    if (!Number.isNaN(ms) && (Number.isNaN(bestMs) || ms > bestMs)) {
      best = at;
      bestMs = ms;
    }
  }
  return best;
}

export function extractSubscription(operation: Record<string, unknown>): { name: string; expireTime: string | null } {
  const response = obj(operation.response);
  if (response && typeof response.name === "string") return { name: response.name, expireTime: strOrNull(response.expireTime) };
  const error = obj(operation.error);
  if (error && typeof error.message === "string") throw new Error(`Google Workspace Events failed: ${error.message}`);
  throw new Error(`Google Workspace Events gave no subscription: ${JSON.stringify(operation).slice(0, 300)}`);
}

export const webhookPath = (url: string): string => (url.startsWith("/") ? url : new URL(url).pathname);

export function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export type ParsedPubSub =
  | { readonly kind: "ok"; readonly event: string; readonly id: string; readonly subscription: string | null; readonly data: JsonObject }
  | { readonly kind: "ignore" }
  | { readonly kind: "bad" };

/** Parses a Pub/Sub push message carrying a Workspace Events CloudEvent. */
export function parsePubSubMessage(msg: { data?: unknown; messageId?: unknown; attributes?: Record<string, unknown> }): ParsedPubSub {
  if (typeof msg.data !== "string") return { kind: "bad" };
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(decodeBase64Utf8(msg.data)) as Record<string, unknown>;
  } catch {
    return { kind: "bad" };
  }
  const attrs = msg.attributes ?? {};
  const name = typeof attrs["ce-type"] === "string" ? HAPPENED[attrs["ce-type"]] : undefined;
  const rawId = typeof attrs["ce-id"] === "string" ? attrs["ce-id"] : typeof msg.messageId === "string" ? msg.messageId : null;
  if (!name) return { kind: "ignore" };
  if (!(event.message && typeof event.message === "object") && !(event.reaction && typeof event.reaction === "object")) return { kind: "ignore" };
  if (!rawId) return { kind: "bad" };
  const data = formatPayload(event);
  return {
    kind: "ok",
    event: name,
    id: name === "message_created" ? createdId(data.message) : rawId,
    subscription: subscriptionOf(attrs["ce-source"]),
    data: data as unknown as JsonObject,
  };
}

export const TOPIC_RE = /^projects\/[a-z][a-z0-9-]+\/topics\/[A-Za-z][A-Za-z0-9._~%+-]+$/;
export const SPACE_RE = /^spaces\/[A-Za-z0-9_-]+$/;
export const MESSAGE_RE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+$/;
export const REACTION_RE = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9_.-]+\/reactions\/[A-Za-z0-9_-]+$/;
export const THREAD_RE = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_.-]+$/;
export const SUBSCRIPTION_RE = /^subscriptions\/[A-Za-z0-9_-]+$/;

export const str = (description: string) => ({ type: "string", description }) as const;
export const optStr = (description: string) => ({ type: ["string", "null"] as readonly ["string", "null"], description }) as const;

export const PAGE_TOKEN_ARG = str("The next page: the next_page_token the last page gave, with the same other inputs");
export const PAGE_SIZE_ARG = { type: "integer", description: "At most this many, 100 at most. 25 if left out" } as const;

export const HAPPENED_SCHEMA = {
  type: "object",
  properties: {
    space: optStr("The space's name: spaces/AAAA"),
    thread: optStr("The thread's name: spaces/AAAA/threads/BBBB"),
    message: optStr("The message's name: spaces/AAAA/messages/BBBB"),
    text: optStr("What the message says, in plain text"),
    sender: optStr("Who did it, their Chat user's name: users/CCCC"),
    sender_name: optStr("Their display name"),
    sender_type: optStr("HUMAN or BOT"),
    emoji: optStr("The reaction's emoji, where it's a reaction"),
    reaction: optStr("The reaction's name: spaces/AAAA/messages/BBBB/reactions/CCCC"),
    create_time: optStr("When the message was sent: RFC 3339, in UTC"),
  },
  required: ["space", "thread", "message", "text", "sender", "sender_name", "sender_type", "emoji", "reaction", "create_time"],
} as const;

export const MESSAGE_EVENT_SCHEMA = {
  type: "object",
  properties: {
    space: HAPPENED_SCHEMA.properties.space,
    thread: HAPPENED_SCHEMA.properties.thread,
    message: HAPPENED_SCHEMA.properties.message,
    text: HAPPENED_SCHEMA.properties.text,
    sender: HAPPENED_SCHEMA.properties.sender,
    sender_name: HAPPENED_SCHEMA.properties.sender_name,
    sender_type: HAPPENED_SCHEMA.properties.sender_type,
    create_time: HAPPENED_SCHEMA.properties.create_time,
  },
  required: ["space", "thread", "message", "text", "sender", "sender_name", "sender_type", "create_time"],
} as const;

export const FILTER_SCHEMA = {
  type: "object",
  properties: {
    space: str("The space's name: spaces/AAAA"),
    message: str("The message's name: spaces/AAAA/messages/BBBB"),
    sender: str("Who did it, their Chat user's name: users/CCCC"),
  },
} as const;

export const MESSAGES_RETURNS = {
  type: "object",
  properties: {
    messages: { type: "array", items: MESSAGE_EVENT_SCHEMA },
    next_page_token: optStr("The next page's page_token, if there are more"),
  },
  required: ["messages", "next_page_token"],
} as const;

export const spacesReturns = (spaceArg: ReturnType<typeof str>) =>
  ({
    type: "object",
    properties: {
      spaces: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: spaceArg,
            display_name: optStr("Its name, as people read it"),
            type: optStr("SPACE, GROUP_CHAT or DIRECT_MESSAGE"),
          },
          required: ["name", "display_name", "type"],
        },
      },
      next_page_token: optStr("The next page's page_token, if there are more"),
    },
    required: ["spaces", "next_page_token"],
  }) as const;
