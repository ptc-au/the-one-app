// Gmail: the person's own Gmail accounts through Google's API, as `apps/gmail` does today.
// Every call is the person's (or another app's on their behalf), through `env.FETCH` with the `google-account` Vault
// item, whose OAuth token the edge adds and refreshes. Nothing is kept, so it has no database.
import { defineApp, mutation, onHook, query, RefusedError, type Env, type InferSchema } from "one";
import * as Message from "./message.ts";
import { boundary, concat, recipients, rfc822, type Mail } from "./mime.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
const UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me/";

export const app = defineApp({
  name: "gmail",
  title: "Gmail",
  subtitle: "Read, search, draft and send your email",
  about: "Reaches your own Gmail accounts through Google's API, so you and your agents can read, search, label, draft and send mail.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your mail" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/gmail.modify"],
});

const account = {
  type: "string",
  description: "Which account: its address or a unique part of it. The first one if left out.",
} as const;

const writing = {
  account,
  to: { type: "array", items: { type: "string" }, description: "Who it's to" },
  cc: { type: "array", items: { type: "string" } },
  bcc: { type: "array", items: { type: "string" } },
  subject: { type: "string" },
  body: { type: "string", description: "Its text" },
  html: { type: "string", description: "Its HTML, with body as its text, or the HTML made plain if not" },
  reply_to: { type: "string", description: "The id of the message it answers: it takes its thread, sender and subject" },
  attachments: {
    type: "array",
    description: "Files to attach, at most 50 and 25 MB in all, each uploaded or in base64",
    items: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string" },
        type: { type: "string", description: "Its MIME type, from its name if left out" },
        upload: { type: "string", format: "upload" },
        base64: { type: "string", contentEncoding: "base64" },
      },
    },
  },
} as const;

type Init = { readonly query?: Record<string, string | number | readonly string[] | undefined>; readonly json?: unknown; readonly missing?: string };

/** Gmail's API as the account names it; a 404 is the caller's mistake, said as `missing`. */
async function gmail<T>(env: Env<"FETCH">, account: string | undefined, method: string, path: string, init: Init = {}): Promise<T> {
  const url = new URL(API + path);
  for (const [key, value] of Object.entries(init.query ?? {})) {
    for (const v of [value].flat()) if (v !== undefined) url.searchParams.append(key, String(v));
  }
  const response = await env.FETCH(url, {
    method,
    vault: "google-account",
    account,
    headers: init.json === undefined ? undefined : { "content-type": "application/json" },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  if (response.status === 404 && init.missing) throw new RefusedError(init.missing);
  if (!response.ok) throw new Error(`Gmail ${method} ${path}: ${response.status} ${await response.text()}`);
  return response.status === 204 ? (undefined as T) : response.json();
}

const segment = (id: string) => encodeURIComponent(id);
const noMessage = (id: string) => `No message ${id}: message ids come from gmail_search.`;
const noDraft = (id: string) => `No draft ${id}: draft ids come from gmail_drafts.`;
const most = (given: number | undefined) => Math.min(given ?? 20, 100);

async function labelNames(env: Env<"FETCH">, account: string | undefined): Promise<Map<string, string>> {
  const { labels = [] } = await gmail<{ labels?: { id: string; name: string }[] }>(env, account, "GET", "labels");
  return new Map(labels.map((l) => [l.id, l.name]));
}

/** Each message's headers. */
function metadata(env: Env<"FETCH">, account: string | undefined, ids: readonly string[]): Promise<Message.Message[]> {
  return Promise.all(
    ids.map((id) =>
      gmail<Message.Message>(env, account, "GET", `messages/${segment(id)}`, {
        query: { format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"] },
      }),
    ),
  );
}

export const profile = query({
  description: "The account's address, and how many messages and threads it has.",
  args: { type: "object", properties: { account } },
  async handler(args, env: Env<"FETCH">) {
    const { emailAddress, messagesTotal, threadsTotal } = await gmail<{ emailAddress: string; messagesTotal: number; threadsTotal: number }>(
      env, args.account, "GET", "profile",
    );
    return { emailAddress, messagesTotal, threadsTotal };
  },
});

export const search = query({
  description: "Finds messages with Gmail's search, newest first: each one's sender, subject, labels and snippet.",
  args: {
    type: "object",
    properties: {
      account,
      q: { type: "string", description: "Gmail's search, such as `from:anna is:unread`" },
      labelIds: { type: "array", items: { type: "string" }, description: "Only messages with all these labels" },
      maxResults: { type: "integer", description: "At most this many, 20 if left out, up to 100" },
      pageToken: { type: "string", description: "The nextPageToken of the search before" },
    },
  },
  async handler(args, env: Env<"FETCH">) {
    const found = await gmail<{ messages?: { id: string }[]; nextPageToken?: string }>(env, args.account, "GET", "messages", {
      query: { q: args.q, labelIds: args.labelIds, maxResults: most(args.maxResults), pageToken: args.pageToken },
    });
    const ids = (found.messages ?? []).map((m) => m.id);
    const [names, messages] = await Promise.all([labelNames(env, args.account), metadata(env, args.account, ids)]);
    return { messages: messages.map((m) => Message.found(m, names)), nextPageToken: found.nextPageToken ?? null };
  },
});

export const read = query({
  description: "One message in full: its headers, when it came, its labels, its attachments and its text.",
  args: { type: "object", properties: { account, id: { type: "string", description: "The message's id" } }, required: ["id"] },
  async handler(args, env: Env<"FETCH">) {
    const [message, names] = await Promise.all([
      gmail<Message.Message>(env, args.account, "GET", `messages/${segment(args.id)}`, { query: { format: "full" }, missing: noMessage(args.id) }),
      labelNames(env, args.account),
    ]);
    return Message.message(message, names);
  },
});

export const thread = query({
  description: "A whole conversation, oldest message first.",
  args: { type: "object", properties: { account, id: { type: "string", description: "The thread's id" } }, required: ["id"] },
  async handler(args, env: Env<"FETCH">) {
    const [thread, names] = await Promise.all([
      gmail<{ id: string; messages: Message.Message[] }>(env, args.account, "GET", `threads/${segment(args.id)}`, {
        query: { format: "full" },
        missing: noMessage(args.id),
      }),
      labelNames(env, args.account),
    ]);
    return { id: thread.id, messages: thread.messages.map((m) => Message.message(m, names)) };
  },
});

export const attachment = query({
  description: "One of a message's files, by its name or its number in gmail_read's list.",
  args: {
    type: "object",
    properties: {
      account,
      id: { type: "string", description: "The message's id" },
      name: { type: "string", description: "Its file name, or a part of it" },
      number: { type: "integer", description: "Its number, 1 for the first" },
    },
    required: ["id"],
  },
  // Gmail gives a file's bytes inside JSON, as base64, so they pass through V8 once (25 MB at most).
  async handler(args, env: Env<"FETCH">) {
    const message = await gmail<Message.Message>(env, args.account, "GET", `messages/${segment(args.id)}`, {
      query: { format: "full" },
      missing: noMessage(args.id),
    });
    const all = Message.attachments(message.payload);
    if (all.length === 0) throw new RefusedError(`Message ${args.id} has no attachments.`);
    const wanted = args.name?.toLowerCase();
    const file = wanted
      ? (all.find((f) => f.name === args.name) ?? all.find((f) => f.name.toLowerCase().includes(wanted)))
      : all[(args.number ?? 1) - 1];
    if (!file) {
      const has = all.map((f, i) => `${i + 1}. ${f.name}`).join(", ");
      throw new RefusedError(`No attachment ${args.name ?? args.number} on message ${args.id}. It has: ${has}.`);
    }
    const data = file.id
      ? (await gmail<{ data: string }>(env, args.account, "GET", `messages/${segment(message.id)}/attachments/${segment(file.id)}`)).data
      : (file.data ?? "");
    return new Response(Message.bytes(data), { headers: { "content-type": file.type } });
  },
});

export const labels = query({
  description: "The account's labels, Gmail's own first.",
  args: { type: "object", properties: { account } },
  async handler(args, env: Env<"FETCH">) {
    const { labels = [] } = await gmail<{ labels?: { id: string; name: string; type: string }[] }>(env, args.account, "GET", "labels");
    const sorted = labels.toSorted((a, b) => a.type.localeCompare(b.type) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return { labels: sorted.map(({ id, name, type }) => ({ id, name, type })) };
  },
});

export const label = mutation({
  description: "Adds and removes labels on messages: archive (remove INBOX), mark read (remove UNREAD), star (add STARRED).",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      account,
      ids: { type: "array", items: { type: "string" }, description: "Messages' ids, from gmail_search" },
      addLabelIds: { type: "array", items: { type: "string" }, description: "Label ids or names" },
      removeLabelIds: { type: "array", items: { type: "string" }, description: "Label ids or names" },
    },
    required: ["ids"],
  },
  async handler(args, env: Env<"FETCH">) {
    if (args.ids.length === 0) throw new RefusedError("Give ids: messages' ids, from gmail_search.");
    const given = [args.addLabelIds ?? [], args.removeLabelIds ?? []] as const;
    if (given[0].length + given[1].length === 0) throw new RefusedError("Give addLabelIds or removeLabelIds: label ids or names, as gmail_labels lists them.");
    const { labels = [] } = await gmail<{ labels?: { id: string; name: string }[] }>(env, args.account, "GET", "labels");
    const [adding, removing] = given.map((names) =>
      names.map((name) => {
        const found = labels.find((l) => l.id === name || l.name.toLowerCase() === name.toLowerCase());
        if (!found) throw new RefusedError(`No label "${name}": gmail_labels lists them.`);
        return found;
      }),
    ) as [typeof labels, typeof labels];
    await gmail(env, args.account, "POST", "messages/batchModify", {
      json: { ids: args.ids, addLabelIds: adding.map((l) => l.id), removeLabelIds: removing.map((l) => l.id) },
      missing: `No message among ${args.ids.join(", ")}: message ids come from gmail_search.`,
    });
    return { ids: args.ids, added: adding.map((l) => l.name), removed: removing.map((l) => l.name) };
  },
});

export const trash = mutation({
  description: "Moves messages to the trash, where Gmail keeps them 30 days.",
  idempotent: true,
  args: { type: "object", properties: { account, ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
  async handler(args, env: Env<"FETCH">) {
    if (args.ids.length === 0) throw new RefusedError("Give ids: messages' ids, from gmail_search.");
    for (const [done, id] of args.ids.entries()) {
      try {
        await gmail(env, args.account, "POST", `messages/${segment(id)}/trash`, { missing: noMessage(id) });
      } catch (error) {
        if (done === 0) throw error;
        throw new Error(`Trashed ${done} of ${args.ids.length}, then: ${(error as Error).message}`);
      }
    }
    return { trashed: args.ids };
  },
});

export const drafts = query({
  description: "The account's drafts, newest first.",
  args: { type: "object", properties: { account, maxResults: { type: "integer" }, pageToken: { type: "string" } } },
  async handler(args, env: Env<"FETCH">) {
    const found = await gmail<{ drafts?: { id: string; message: { id: string } }[]; nextPageToken?: string }>(env, args.account, "GET", "drafts", {
      query: { maxResults: most(args.maxResults), pageToken: args.pageToken },
    });
    const drafts = found.drafts ?? [];
    const messages = await metadata(env, args.account, drafts.map((d) => d.message.id));
    return {
      drafts: drafts.map((draft, i) => {
        const m = messages[i]!;
        return { id: draft.id, messageId: m.id, date: Message.time(m), to: Message.header(m.payload, "To"), subject: Message.header(m.payload, "Subject") };
      }),
      nextPageToken: found.nextPageToken ?? null,
    };
  },
});

type Writing = InferSchema<{ type: "object"; properties: typeof writing }>;

/** The email the args say: a reply takes its thread, who it goes to and its subject from what it answers. */
async function compose(env: Env<"FETCH" | "BLOBS">, args: Writing): Promise<{ mail: Mail; thread?: string }> {
  const files = await attach(env, args.attachments ?? []);
  const mail = { to: recipients(args.to), cc: recipients(args.cc), bcc: recipients(args.bcc), subject: args.subject ?? "", text: args.body, html: args.html, files };
  if (!args.reply_to) return { mail };
  const original = await gmail<Message.Message>(env, args.account, "GET", `messages/${segment(args.reply_to)}`, {
    query: { format: "metadata", metadataHeaders: ["From", "Reply-To", "Subject", "Message-ID", "References"] },
    missing: noMessage(args.reply_to),
  });
  const header = (name: string) => Message.header(original.payload, name);
  const subject = header("Subject");
  return {
    thread: original.threadId,
    mail: {
      ...mail,
      inReplyTo: header("Message-ID"),
      references: `${header("References")} ${header("Message-ID")}`.trim(),
      to: mail.to.length > 0 ? mail.to : recipients([header("Reply-To") || header("From")]),
      subject: mail.subject || (/^re:/i.test(subject) ? subject : `Re: ${subject}`),
    },
  };
}

/** The files to attach, each streaming from Gmail's own artifact (an upload) or from its base64. */
async function attach(env: Env<"BLOBS">, given: NonNullable<Writing["attachments"]>): Promise<Mail["files"]> {
  if (given.length > 50) throw new RefusedError("At most 50 attachments.");
  let total = 0;
  const files = await Promise.all(
    given.map(async (file) => {
      const name = file.name.replace(/[\r\n"]/g, "");
      const type = file.type ?? "application/octet-stream";
      if (file.upload) {
        const blob = await env.BLOBS.get(file.upload);
        if (!blob) throw new RefusedError(`Attachment ${name} wasn't uploaded.`);
        total += blob.size;
        return { name, type: file.type ?? blob.httpMetadata?.contentType ?? type, body: blob.body };
      }
      if (file.base64) {
        const bytes = Message.bytes(file.base64);
        total += bytes.length;
        return { name, type, body: new Blob([bytes]).stream() };
      }
      throw new RefusedError(`Attachment ${name} needs base64 or upload.`);
    }),
  );
  if (total > 25 * 1024 * 1024) throw new RefusedError("Attachments may be 25 MB in all.");
  return files;
}

/** Sends or saves an email through Gmail's upload address, with what it belongs to (its thread, its draft) beside it. */
async function upload(env: Env<"FETCH">, account: string | undefined, method: string, path: string, mail: Mail, meta: object, missing?: string) {
  const b = boundary("upload");
  const body = concat([
    `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: message/rfc822\r\n\r\n`,
    rfc822(mail),
    `\r\n--${b}--\r\n`,
  ]);
  const response = await env.FETCH(`${UPLOAD}${path}?uploadType=multipart`, {
    method,
    vault: "google-account",
    account,
    headers: { "content-type": `multipart/related; boundary=${b}` },
    body,
  });
  if (response.status === 404 && missing) throw new RefusedError(missing);
  if (!response.ok) throw new Error(`Gmail ${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json() as Promise<{ id: string; threadId?: string; message?: { id: string } }>;
}

export const draft = mutation({
  description: "Saves an email as a draft, or replaces a draft's.",
  args: { type: "object", properties: { ...writing, id: { type: "string", description: "The draft to replace, from gmail_drafts" } } },
  async handler(args, env: Env<"FETCH" | "BLOBS">) {
    const { mail, thread } = await compose(env, args);
    const message = thread ? { threadId: thread } : {};
    const saved = args.id
      ? await upload(env, args.account, "PUT", `drafts/${segment(args.id)}`, mail, { id: args.id, message }, noDraft(args.id))
      : await upload(env, args.account, "POST", "drafts", mail, { message });
    return { id: saved.id, messageId: saved.message?.id };
  },
});

export const send_draft = mutation({
  description: "Sends a draft as it is.",
  args: { type: "object", properties: { account, id: { type: "string", description: "The draft's id" } }, required: ["id"] },
  async handler(args, env: Env<"FETCH">) {
    const { id, threadId } = await gmail<{ id: string; threadId: string }>(env, args.account, "POST", "drafts/send", {
      json: { id: args.id },
      missing: noDraft(args.id),
    });
    return { id, threadId };
  },
});

export const delete_draft = mutation({
  description: "Deletes a draft for good.",
  idempotent: true,
  args: { type: "object", properties: { account, id: { type: "string", description: "The draft's id" } }, required: ["id"] },
  async handler(args, env: Env<"FETCH">) {
    await gmail(env, args.account, "DELETE", `drafts/${segment(args.id)}`, { missing: noDraft(args.id) });
    return { id: args.id };
  },
});

export const send = mutation({
  description: "Sends an email, or a reply.",
  args: { type: "object", properties: writing },
  async handler(args, env: Env<"FETCH" | "BLOBS">) {
    const { mail, thread } = await compose(env, args);
    if (mail.to.length + mail.cc.length + mail.bcc.length === 0) throw new RefusedError("Give to: who it's to, or reply_to a message.");
    const { id, threadId } = await upload(env, args.account, "POST", "messages/send", mail, thread ? { threadId: thread } : {});
    return { id, threadId };
  },
});
