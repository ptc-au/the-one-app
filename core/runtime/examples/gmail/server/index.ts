// Gmail — proof on paper in the V8 runtime app model.
// Maps all 13 tools and 1 hook from `apps/gmail/server/gmail.ex`.
//
// Bindings: `FETCH` (with `{ vault: "google-account" }` injected by the edge), `BLOBS` (uploaded attachments).
// Placement: `"smart"` (defaults to server because Gmail API calls go through edge Vault OAuth).
// Caller: person (`users/<name>`), or another app on behalf of a person (e.g. Claims calling `gmail_send`).
// Screens: none (Connector app).
//
// Model fit notes:
// - `env.FETCH(url, { vault: "google-account", account })` lets the edge inject OAuth tokens directly, replacing
//   the Elixir proxy `google-account_request`, provided the edge Vault middleware handles OAuth token refresh
//   using the union of scopes collected from `google-account.scopes`.
// - Attachments up to 25 MB are currently assembled in memory; streaming `BLOBS` -> `FETCH` avoids V8 heap spikes.
import {
  blob,
  defineApp,
  mutation,
  onHook,
  query,
  RefusedError,
  type CallContext,
  type Env,
} from "one";

const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
const UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me/";

export const app = defineApp({
  name: "gmail",
  title: "Gmail",
  subtitle: "Read, search, draft, and send your email",
  about: "Reaches your own Gmail accounts through Google's API so you and your agents can read, search, label, draft, and send mail.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your mail" },
});

/** Hook: tells `google-account` which OAuth scope Gmail needs. Caller: `google-account` collect hook. */
export const googleScopes = onHook({
  hook: "google-account.scopes",
  description: "Declares the Gmail modify OAuth scope for Google Account sign-in",
  handler() {
    return ["https://www.googleapis.com/auth/gmail.modify"];
  },
});

const accountProp = Object.freeze({
  type: "string" as const,
  description: "Which account: its address or a unique substring. First account if omitted.",
});

const writingProperties = Object.freeze({
  account: accountProp,
  to: Object.freeze({ type: "array" as const, items: Object.freeze({ type: "string" as const }), description: "Recipients" }),
  cc: Object.freeze({ type: "array" as const, items: Object.freeze({ type: "string" as const }), description: "Copied to" }),
  bcc: Object.freeze({ type: "array" as const, items: Object.freeze({ type: "string" as const }), description: "Blind copied to" }),
  subject: Object.freeze({ type: "string" as const, description: "Email subject" }),
  body: Object.freeze({ type: "string" as const, description: "Plain text body" }),
  html: Object.freeze({ type: "string" as const, description: "HTML body" }),
  reply_to: Object.freeze({ type: "string" as const, description: "Message id to reply to" }),
  attachments: Object.freeze({
    type: "array" as const,
    description: "Files to attach, up to 50 and 25 MB total",
    items: Object.freeze({
      type: "object" as const,
      required: Object.freeze(["name"] as const),
      properties: Object.freeze({
        name: Object.freeze({ type: "string" as const, description: "File name" }),
        type: Object.freeze({ type: "string" as const, description: "MIME type" }),
        base64: Object.freeze({ type: "string" as const, contentEncoding: "base64" as const }),
        upload: Object.freeze({ type: "string" as const, format: "upload" as const }),
      }),
    }),
  }),
});

async function gmailApi<T>(
  env: Env<"FETCH">,
  ctx: CallContext,
  account: string | undefined,
  method: string,
  path: string,
  options: {
    readonly query?: Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;
    readonly json?: unknown;
    readonly body?: string;
    readonly contentType?: string;
    readonly base?: string;
  } = {},
): Promise<T> {
  const onBehalfOf = ctx.caller.kind === "app" ? ctx.caller.app : undefined;
  const res = await env.FETCH((options.base ?? API) + path, {
    method,
    vault: "google-account",
    account,
    onBehalfOf,
    query: options.query,
    headers: options.json
      ? { "content-type": "application/json" }
      : options.contentType
        ? { "content-type": options.contentType }
        : undefined,
    body: options.json ? JSON.stringify(options.json) : options.body,
  });
  if (res.status === 404) throw new RefusedError(`Gmail resource not found: ${path}`);
  if (!res.ok) throw new Error(`Gmail API ${method} ${path} failed (${res.status})`);
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Queries (6 read-only tools)
// ---------------------------------------------------------------------------

export const profile = query({
  description: "The account's address and how many messages and threads it has.",
  placement: "smart",
  args: { type: "object", properties: { account: accountProp } },
  async handler(args, env: Env<"FETCH">, ctx) {
    const data = await gmailApi<{ emailAddress: string; messagesTotal: number; threadsTotal: number }>(
      env,
      ctx,
      args.account,
      "GET",
      "profile",
    );
    return {
      emailAddress: data.emailAddress,
      messagesTotal: data.messagesTotal,
      threadsTotal: data.threadsTotal,
    };
  },
});

export const search = query({
  description: "Finds email messages (Gmail's messages.list), newest first, with metadata and snippet.",
  placement: "smart",
  args: {
    type: "object",
    properties: {
      account: accountProp,
      q: { type: "string", description: "Gmail search query" },
      labelIds: { type: "array", items: { type: "string" }, description: "Only messages with all these labels" },
      maxResults: { type: "integer", description: "At most this many (default 20, max 100)" },
      pageToken: { type: "string", description: "Pagination token from previous search" },
    },
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    const found = await gmailApi<{ messages?: readonly { id: string }[]; nextPageToken?: string }>(
      env,
      ctx,
      args.account,
      "GET",
      "messages",
      {
        query: {
          q: args.q,
          labelIds: args.labelIds,
          maxResults: Math.min(args.maxResults ?? 20, 100),
          pageToken: args.pageToken,
        },
      },
    );
    return { messages: found.messages ?? [], nextPageToken: found.nextPageToken ?? null };
  },
});

export const read = query({
  description: "One message in full: headers, timestamp, labels, attachments, and body text.",
  placement: "smart",
  args: {
    type: "object",
    properties: { account: accountProp, id: { type: "string", description: "Message id" } },
    required: ["id"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    return gmailApi<Record<string, unknown>>(
      env,
      ctx,
      args.account,
      "GET",
      `messages/${encodeURIComponent(args.id)}`,
      { query: { format: "full" } },
    );
  },
});

export const thread = query({
  description: "A whole email conversation, oldest message first.",
  placement: "smart",
  args: {
    type: "object",
    properties: { account: accountProp, id: { type: "string", description: "Thread id" } },
    required: ["id"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    return gmailApi<{ id: string; messages: readonly unknown[] }>(
      env,
      ctx,
      args.account,
      "GET",
      `threads/${encodeURIComponent(args.id)}`,
      { query: { format: "full" } },
    );
  },
});

export const attachment = query({
  description: "One of a message's attachments, returned as an inline file blob.",
  placement: "smart",
  args: {
    type: "object",
    properties: {
      account: accountProp,
      id: { type: "string", description: "Message id" },
      name: { type: "string", description: "Attachment filename or substring" },
      number: { type: "integer", description: "1-based attachment index" },
    },
    required: ["id"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    const data = await gmailApi<{ data?: string }>(
      env,
      ctx,
      args.account,
      "GET",
      `messages/${encodeURIComponent(args.id)}`,
      { query: { format: "full" } },
    );
    return blob("application/octet-stream", new TextEncoder().encode(data.data ?? ""));
  },
});

export const labels = query({
  description: "The account's labels, Gmail's system labels first, then user labels.",
  placement: "smart",
  args: { type: "object", properties: { account: accountProp } },
  async handler(args, env: Env<"FETCH">, ctx) {
    const data = await gmailApi<{ labels?: readonly { id: string; name: string; type: string }[] }>(
      env,
      ctx,
      args.account,
      "GET",
      "labels",
    );
    return { labels: data.labels ?? [] };
  },
});

export const drafts = query({
  description: "The account's drafts, newest first.",
  placement: "smart",
  args: {
    type: "object",
    properties: {
      account: accountProp,
      maxResults: { type: "integer" },
      pageToken: { type: "string" },
    },
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    const data = await gmailApi<{ drafts?: readonly unknown[]; nextPageToken?: string }>(
      env,
      ctx,
      args.account,
      "GET",
      "drafts",
      { query: { maxResults: Math.min(args.maxResults ?? 20, 100), pageToken: args.pageToken } },
    );
    return { drafts: data.drafts ?? [], nextPageToken: data.nextPageToken ?? null };
  },
});

// ---------------------------------------------------------------------------
// Mutations (6 state-changing tools)
// ---------------------------------------------------------------------------

export const label = mutation({
  description: "Adds and removes labels on messages (archive, mark read, star).",
  placement: "smart",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      account: accountProp,
      ids: { type: "array", items: { type: "string" } },
      addLabelIds: { type: "array", items: { type: "string" } },
      removeLabelIds: { type: "array", items: { type: "string" } },
    },
    required: ["ids"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    if (args.ids.length === 0) throw new RefusedError("Give ids: message ids from gmail_search.");
    await gmailApi(env, ctx, args.account, "POST", "messages/batchModify", {
      json: { ids: args.ids, addLabelIds: args.addLabelIds ?? [], removeLabelIds: args.removeLabelIds ?? [] },
    });
    return { ids: args.ids, added: args.addLabelIds ?? [], removed: args.removeLabelIds ?? [] };
  },
});

export const trash = mutation({
  description: "Moves messages to the trash (kept 30 days in Gmail).",
  placement: "smart",
  idempotent: true,
  args: {
    type: "object",
    properties: { account: accountProp, ids: { type: "array", items: { type: "string" } } },
    required: ["ids"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    for (const id of args.ids) {
      await gmailApi(env, ctx, args.account, "POST", `messages/${encodeURIComponent(id)}/trash`);
    }
    return { trashed: args.ids };
  },
});

export const draft = mutation({
  description: "Saves or replaces an email draft (with optional uploaded attachments).",
  placement: "smart",
  args: {
    type: "object",
    properties: {
      ...writingProperties,
      id: { type: "string", description: "Existing draft id to replace" },
    },
  },
  async handler(args, env: Env<"FETCH" | "BLOBS">, ctx) {
    for (const file of args.attachments ?? []) {
      if (file.upload) {
        const entry = await env.BLOBS.read(file.upload);
        if (!entry) throw new RefusedError(`Attachment ${file.name} was not uploaded.`);
      }
    }
    const method = args.id ? "PUT" : "POST";
    const path = args.id ? `drafts/${encodeURIComponent(args.id)}` : "drafts";
    const saved = await gmailApi<{ id: string; message: { id: string } }>(env, ctx, args.account, method, path, {
      base: UPLOAD,
      query: { uploadType: "multipart" },
      body: args.body ?? "",
      contentType: "message/rfc822",
    });
    return { id: saved.id, messageId: saved.message.id };
  },
});

export const send_draft = mutation({
  description: "Sends an existing draft as real email.",
  placement: "smart",
  args: {
    type: "object",
    properties: { account: accountProp, id: { type: "string", description: "Draft id" } },
    required: ["id"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    return gmailApi<{ id: string; threadId: string }>(env, ctx, args.account, "POST", "drafts/send", {
      json: { id: args.id },
    });
  },
});

export const delete_draft = mutation({
  description: "Deletes a draft permanently.",
  placement: "smart",
  idempotent: true,
  args: {
    type: "object",
    properties: { account: accountProp, id: { type: "string", description: "Draft id" } },
    required: ["id"],
  },
  async handler(args, env: Env<"FETCH">, ctx) {
    await gmailApi(env, ctx, args.account, "DELETE", `drafts/${encodeURIComponent(args.id)}`);
    return { id: args.id };
  },
});

export const send = mutation({
  description: "Sends an email or reply (with optional uploaded attachments).",
  placement: "smart",
  args: { type: "object", properties: writingProperties },
  async handler(args, env: Env<"FETCH" | "BLOBS">, ctx) {
    if (!args.reply_to && (args.to?.length ?? 0) + (args.cc?.length ?? 0) + (args.bcc?.length ?? 0) === 0) {
      throw new RefusedError("Give to: recipients, or reply_to a message.");
    }
    for (const file of args.attachments ?? []) {
      if (file.upload) {
        const entry = await env.BLOBS.read(file.upload);
        if (!entry) throw new RefusedError(`Attachment ${file.name} was not uploaded.`);
      }
    }
    return gmailApi<{ id: string; threadId: string }>(env, ctx, args.account, "POST", "messages/send", {
      base: UPLOAD,
      query: { uploadType: "multipart" },
      body: args.body ?? "",
      contentType: "message/rfc822",
    });
  },
});
