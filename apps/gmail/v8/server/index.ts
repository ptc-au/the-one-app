// Gmail: the person's own Gmail accounts through Gmail's API (v1). Every call goes through `env.FETCH` with the
// `google-account` Vault item, whose OAuth token the edge adds and refreshes. Nothing is kept, so it has no database.
import { defineApp, mutation, onHook, query, RefusedError, type Env, type InferSchema } from "one";
import { account, googleFetch, googleJson, segment, type GoogleInit } from "../../../google-account/v8/server/google.ts";
import * as Message from "./message.ts";
import { boundary, concat, recipients, rfc822, type Mail } from "./mime.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
const UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me/";

export const app = defineApp({
  name: "gmail",
  title: "Gmail",
  subtitle: "Your Gmail, for you and your AI",
  about: "Your AI searches, reads, labels and drafts email in all your Gmail accounts. It sends one only when you ask.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your mail" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/gmail.modify"],
});

const writing = {
  account,
  to: { type: "array", items: { type: "string" }, description: "Who it's to. A reply goes to the sender unless given" },
  cc: { type: "array", items: { type: "string" }, description: "Copied to" },
  bcc: { type: "array", items: { type: "string" }, description: "Copied to, unseen" },
  subject: { type: "string", description: "The subject. A reply keeps the original's, with Re:, unless given" },
  body: { type: "string", description: "The email's text, as plain text" },
  html: { type: "string", description: "The email as HTML. It's sent with body, or without it, the HTML made plain, as its text, so mail apps show the one they prefer" },
  reply_to: { type: "string", description: "A message's id, from gmail_search or gmail_read, to reply to it: the reply goes in its thread" },
  attachments: {
    type: "array",
    description: "Files to attach, up to 50 and 25 MB in all",
    items: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "The file's name, like receipt.pdf" },
        type: { type: "string", description: "Its MIME type, like application/pdf. Guessed from the name if left out" },
        upload: { type: "string", format: "upload", description: "Or the file, uploaded" },
        base64: { type: "string", contentEncoding: "base64", description: "Its bytes, in base64" },
      },
    },
  },
} as const;

const str = (description: string) => ({ type: "string", description });
const ids = (description: string) => ({ type: "array", items: { type: "string" }, description });

const messageFields = {
  id: str("The message's id"),
  threadId: str("Its thread's id"),
  date: str("When it came, to the minute: ISO 8601, in UTC"),
  from: { type: "string" },
  to: { type: "string" },
  subject: { type: "string" },
  labels: { type: "array", items: { type: "string" }, description: "Its labels' names, but Gmail's categories" },
} as const;

const foundSchema = {
  type: "object",
  properties: { ...messageFields, snippet: str("The start of its text") },
  required: ["id", "threadId", "date", "from", "to", "subject", "labels", "snippet"],
} as const;

const messageSchema = {
  type: "object",
  properties: {
    ...messageFields,
    cc: { type: "string" },
    replyTo: { type: "string" },
    attachments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          number: { type: "integer", description: "Which it is, for gmail_attachment: 1 the first" },
          name: { type: "string" },
          type: str("Its MIME type"),
          size: { type: "integer", description: "In bytes" },
        },
        required: ["number", "name", "type", "size"],
      },
    },
    text: str("Its text: its plain text, or its HTML made plain"),
  },
  required: ["id", "threadId", "date", "subject", "from", "to", "cc", "replyTo", "labels", "attachments", "text"],
} as const;

const nextPage = { type: ["string", "null"], description: "The next page's pageToken, if there are more" } as const;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  json: "application/json",
  xml: "application/xml",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const mimeFromName = (name: string) => MIME_BY_EXT[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

const gmail = <T>(env: Env<"FETCH">, acct: string | undefined, method: string, path: string, init?: GoogleInit) =>
  googleJson<T>(env, "Gmail", acct, method, API + path, init);

const noMessage = (id: string) => `No message ${id}: message ids come from gmail_search.`;
const noDraft = (id: string) => `No draft ${id}: draft ids come from gmail_drafts.`;
const most = (given: number | undefined) => Math.min(given ?? 20, 100);
const list = (given: readonly string[] | undefined) =>
  (given ?? []).flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);

async function labelNames(env: Env<"FETCH">, acct: string | undefined): Promise<Map<string, string>> {
  const { labels = [] } = await gmail<{ labels?: { id: string; name: string }[] }>(env, acct, "GET", "labels");
  return new Map(labels.map((l) => [l.id, l.name]));
}

// Each message's headers, ten at a time: Gmail's per-user rate limit answers 429 to a hundred at once.
async function metadata(env: Env<"FETCH">, acct: string | undefined, ids: readonly string[]): Promise<Message.Message[]> {
  const messages: Message.Message[] = [];
  for (let i = 0; i < ids.length; i += 10) {
    messages.push(
      ...(await Promise.all(
        ids.slice(i, i + 10).map((id) =>
          gmail<Message.Message>(env, acct, "GET", `messages/${segment(id)}`, {
            query: { format: "metadata", metadataHeaders: ["From", "To", "Subject", "Date"] },
          }),
        ),
      )),
    );
  }
  return messages;
}

export const profile = query({
  description: "The account's address and how many messages and threads it has.",
  args: { type: "object", properties: { account } },
  returns: {
    type: "object",
    properties: { emailAddress: str("The account's address"), messagesTotal: { type: "integer" }, threadsTotal: { type: "integer" } },
    required: ["emailAddress", "messagesTotal", "threadsTotal"],
  },
  async handler(args, env: Env<"FETCH">) {
    const { emailAddress, messagesTotal, threadsTotal } = await gmail<{ emailAddress: string; messagesTotal: number; threadsTotal: number }>(
      env, args.account, "GET", "profile",
    );
    return { emailAddress, messagesTotal, threadsTotal };
  },
});

export const search = query({
  description:
    "Finds email messages (Gmail's messages.list), newest first, such as unread mail or what's in the inbox: each message's id, when it came, sender, subject, label names and a snippet. With no q, all mail but spam and trash. Read one with gmail_read, its conversation with gmail_thread. Where there are more, nextPageToken is the next page's pageToken.",
  args: {
    type: "object",
    properties: {
      account,
      q: { type: "string", description: "A search as in Gmail's search box, like in:inbox is:unread from:someone@example.com newer_than:7d" },
      labelIds: { type: "array", items: { type: "string" }, description: "Only messages with all these labels: label ids, as gmail_labels lists them" },
      maxResults: { type: "integer", description: "At most this many. 20 if left out, and at most 100" },
      pageToken: { type: "string", description: "The next page: the nextPageToken the last search gave, with the same other inputs" },
    },
  },
  returns: {
    type: "object",
    properties: { messages: { type: "array", items: foundSchema }, nextPageToken: nextPage },
    required: ["messages", "nextPageToken"],
  },
  async handler(args, env: Env<"FETCH">) {
    const labelIds = list(args.labelIds);
    const found = await gmail<{ messages?: { id: string }[]; nextPageToken?: string }>(env, args.account, "GET", "messages", {
      query: { q: args.q, labelIds: labelIds.length > 0 ? labelIds : undefined, maxResults: most(args.maxResults), pageToken: args.pageToken },
    });
    const ids = (found.messages ?? []).map((m) => m.id);
    if (ids.length === 0) return { messages: [], nextPageToken: found.nextPageToken ?? null };
    const [names, messages] = await Promise.all([labelNames(env, args.account), metadata(env, args.account, ids)]);
    return { messages: messages.map((m) => Message.found(m, names)), nextPageToken: found.nextPageToken ?? null };
  },
});

export const read = query({
  description:
    "One message in full: its headers, when it came, labels, attachments (numbered, for gmail_attachment) and its text. gmail_thread gives the replies around it.",
  args: { type: "object", properties: { account, id: { type: "string", description: "The message's id, from gmail_search" } }, required: ["id"] },
  returns: messageSchema,
  async handler(args, env: Env<"FETCH">) {
    const [message, names] = await Promise.all([
      gmail<Message.Message>(env, args.account, "GET", `messages/${segment(args.id)}`, { query: { format: "full" }, missing: noMessage(args.id) }),
      labelNames(env, args.account),
    ]);
    return Message.message(message, names);
  },
});

export const thread = query({
  description: "A whole conversation, oldest first, each message as gmail_read gives it. gmail_read gives just the one.",
  args: {
    type: "object",
    properties: { account, id: { type: "string", description: "The thread's id: threadId of any message gmail_search, gmail_read or gmail_send gives" } },
    required: ["id"],
  },
  returns: {
    type: "object",
    properties: { id: str("The thread's id"), messages: { type: "array", items: messageSchema, description: "Oldest first" } },
    required: ["id", "messages"],
  },
  async handler(args, env: Env<"FETCH">) {
    const [found, names] = await Promise.all([
      gmail<{ id: string; messages: Message.Message[] }>(env, args.account, "GET", `threads/${segment(args.id)}`, {
        query: { format: "full" },
        missing: noMessage(args.id),
      }),
      labelNames(env, args.account),
    ]);
    return { id: found.id, messages: found.messages.map((m) => Message.message(m, names)) };
  },
});

export const attachment = query({
  description:
    "One of a message's attachments, as a file: an agent sees it, and the command writes it out (one gmail attachment --id ... > receipt.pdf).",
  args: {
    type: "object",
    properties: {
      account,
      id: { type: "string", description: "The message's id, from gmail_search" },
      name: { type: "string", description: "The attachment's file name, or a part of it, as gmail_read lists them. Or give number" },
      number: { type: "integer", description: "Which attachment, as gmail_read numbers them, 1 the first. The first when neither is given" },
    },
    required: ["id"],
  },
  returns: {
    type: "object",
    description: "The file: an agent sees it, and the command writes it out",
    properties: { mimeType: { type: "string" }, size: { type: "integer", description: "In bytes" } },
    required: ["mimeType"],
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
      : file.data;
    return new Response(Message.bytes(data), { headers: { "content-type": file.type } });
  },
});

export const labels = query({
  description:
    "The account's labels, Gmail's own (INBOX, UNREAD, STARRED, ...) first, then the person's: each its name, and its id where that differs. gmail_label and gmail_search's labelIds take either.",
  args: { type: "object", properties: { account } },
  returns: {
    type: "object",
    properties: {
      labels: {
        type: "array",
        description: "Gmail's own first, then the person's",
        items: {
          type: "object",
          properties: { id: str("Its id: INBOX, or Label_12"), name: str("Its name"), type: str("system for Gmail's own, user for the person's") },
          required: ["id", "name", "type"],
        },
      },
    },
    required: ["labels"],
  },
  async handler(args, env: Env<"FETCH">) {
    const { labels = [] } = await gmail<{ labels?: { id: string; name: string; type: string }[] }>(env, args.account, "GET", "labels");
    const sorted = labels.toSorted((a, b) => a.type.localeCompare(b.type) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    return { labels: sorted.map(({ id, name, type }) => ({ id, name, type })) };
  },
});

export const label = mutation({
  description: "Adds labels to and removes labels from messages (Gmail's messages.batchModify). Archive: remove INBOX. Mark read: remove UNREAD. Star: add STARRED. Says what changed.",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      account,
      ids: { type: "array", items: { type: "string" }, description: "The messages' ids, from gmail_search" },
      addLabelIds: { type: "array", items: { type: "string" }, description: "Labels to add: ids or names, as gmail_labels lists them" },
      removeLabelIds: { type: "array", items: { type: "string" }, description: "Labels to remove: ids or names" },
    },
    required: ["ids"],
  },
  returns: {
    type: "object",
    properties: { ids: ids("The messages changed"), added: ids("The names of the labels added"), removed: ids("The names of the labels removed") },
    required: ["ids", "added", "removed"],
  },
  async handler(args, env: Env<"FETCH">) {
    const which = list(args.ids);
    if (which.length === 0) throw new RefusedError("Give ids: messages' ids, from gmail_search.");
    const given = [list(args.addLabelIds), list(args.removeLabelIds)] as const;
    if (given[0].length + given[1].length === 0) {
      throw new RefusedError("Give addLabelIds or removeLabelIds: label ids or names, as gmail_labels lists them.");
    }
    const { labels = [] } = await gmail<{ labels?: { id: string; name: string }[] }>(env, args.account, "GET", "labels");
    const resolve = (names: readonly string[]) =>
      names.map((name) => {
        const found = labels.find((l) => l.id === name || l.name.toLowerCase() === name.toLowerCase());
        if (!found) throw new RefusedError(`No label "${name}": gmail_labels lists them.`);
        return found;
      });
    const [adding, removing] = [resolve(given[0]), resolve(given[1])];
    await gmail(env, args.account, "POST", "messages/batchModify", {
      json: { ids: which, addLabelIds: adding.map((l) => l.id), removeLabelIds: removing.map((l) => l.id) },
      missing: `No message among ${which.join(", ")}: message ids come from gmail_search.`,
    });
    return { ids: which, added: adding.map((l) => l.name), removed: removing.map((l) => l.name) };
  },
});

export const trash = mutation({
  description: "Moves messages to the trash. They stay there 30 days, where the person can take them out again in Gmail.",
  idempotent: true,
  args: { type: "object", properties: { account, ids: { type: "array", items: { type: "string" }, description: "The messages' ids, from gmail_search" } }, required: ["ids"] },
  returns: { type: "object", properties: { trashed: ids("The messages moved to the trash") }, required: ["trashed"] },
  async handler(args, env: Env<"FETCH">) {
    const which = list(args.ids);
    if (which.length === 0) throw new RefusedError("Give ids: messages' ids, from gmail_search.");
    for (const [done, id] of which.entries()) {
      try {
        await gmail(env, args.account, "POST", `messages/${segment(id)}/trash`, { missing: noMessage(id) });
      } catch (error) {
        if (done === 0) throw error;
        const message = `Trashed ${done} of ${which.length}, then: ${(error as Error).message}`;
        throw error instanceof RefusedError ? new RefusedError(message) : new Error(message);
      }
    }
    return { trashed: which };
  },
});

export const drafts = query({
  description:
    "The account's drafts (Gmail's drafts.list), newest first: each draft's id, when it was saved, who it's to and its subject. Where there are more, nextPageToken is the next page's pageToken.",
  args: {
    type: "object",
    properties: {
      account,
      maxResults: { type: "integer", description: "At most this many. 20 if left out, and at most 100" },
      pageToken: { type: "string", description: "The next page: the nextPageToken the last drafts gave, with the same other inputs" },
    },
  },
  returns: {
    type: "object",
    properties: {
      drafts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: str("The draft's id"),
            messageId: str("Its message's id"),
            date: str("When it was saved: ISO 8601, in UTC"),
            to: str("Who it's to, empty for nobody yet"),
            subject: { type: "string" },
          },
          required: ["id", "messageId", "date", "to", "subject"],
        },
      },
      nextPageToken: nextPage,
    },
    required: ["drafts", "nextPageToken"],
  },
  async handler(args, env: Env<"FETCH">) {
    const found = await gmail<{ drafts?: { id: string; message: { id: string } }[]; nextPageToken?: string }>(env, args.account, "GET", "drafts", {
      query: { maxResults: most(args.maxResults), pageToken: args.pageToken },
    });
    const items = found.drafts ?? [];
    const messages = await metadata(env, args.account, items.map((d) => d.message.id));
    return {
      drafts: items.map((d, i) => {
        const m = messages[i]!;
        return { id: d.id, messageId: m.id, date: Message.time(m), to: Message.header(m.payload, "To"), subject: Message.header(m.payload, "Subject") };
      }),
      nextPageToken: found.nextPageToken ?? null,
    };
  },
});

type Writing = InferSchema<{ type: "object"; properties: typeof writing }>;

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

async function attach(env: Env<"BLOBS">, given: NonNullable<Writing["attachments"]>): Promise<Mail["files"]> {
  if (given.length > 50) throw new RefusedError("At most 50 attachments.");
  let total = 0;
  const files = await Promise.all(
    given.map(async (file) => {
      const name = file.name.replace(/[\r\n"]/g, "");
      if (file.upload) {
        const blob = await env.BLOBS.get(file.upload);
        if (!blob) throw new RefusedError(`Attachment ${name} wasn't uploaded.`);
        total += blob.size;
        return { name, type: file.type ?? blob.httpMetadata?.contentType ?? mimeFromName(name), body: blob.body };
      }
      if (file.base64 !== undefined) {
        let raw: Uint8Array<ArrayBuffer>;
        try {
          raw = Message.bytes(file.base64);
        } catch {
          throw new RefusedError(`Attachment ${name} isn't base64.`);
        }
        total += raw.length;
        return { name, type: file.type ?? mimeFromName(name), body: new Blob([raw]).stream() };
      }
      throw new RefusedError(`Attachment ${name} needs base64 or upload.`);
    }),
  );
  if (total > 25 * 1024 * 1024) throw new RefusedError("Attachments may be 25 MB in all.");
  return files;
}

async function upload(env: Env<"FETCH">, acct: string | undefined, method: string, path: string, mail: Mail, meta: object, missing?: string) {
  const b = boundary("upload");
  const body = concat([
    `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: message/rfc822\r\n\r\n`,
    rfc822(mail),
    `\r\n--${b}--\r\n`,
  ]);
  const response = await googleFetch(env, "Gmail", acct, method, `${UPLOAD}${path}`, {
    query: { uploadType: "multipart" },
    headers: { "content-type": `multipart/related; boundary=${b}` },
    body,
    missing,
  });
  return response.json() as Promise<{ id: string; threadId?: string; message?: { id: string } }>;
}

export const draft = mutation({
  description:
    "Saves an email as a draft (text, HTML or both, with files if given) for the person to check and send, or replaces a draft. Use it rather than gmail_send unless the person asked you to send. Gives the draft's id.",
  args: { type: "object", properties: { ...writing, id: { type: "string", description: "A draft's id, from gmail_drafts, to replace that draft" } } },
  returns: { type: "object", properties: { id: str("The draft's id"), messageId: str("Its message's id") }, required: ["id", "messageId"] },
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
  description: "Sends a draft as it is. This sends real email to real people: only when the person asked to send this one.",
  args: { type: "object", properties: { account, id: { type: "string", description: "The draft's id, from gmail_drafts or gmail_draft" } }, required: ["id"] },
  returns: { type: "object", properties: { id: str("The sent message's id"), threadId: str("Its thread's id") }, required: ["id", "threadId"] },
  async handler(args, env: Env<"FETCH">) {
    const { id, threadId } = await gmail<{ id: string; threadId: string }>(env, args.account, "POST", "drafts/send", {
      json: { id: args.id },
      missing: noDraft(args.id),
    });
    return { id, threadId };
  },
});

export const delete_draft = mutation({
  description: "Deletes a draft for good: it doesn't go to the trash.",
  idempotent: true,
  args: { type: "object", properties: { account, id: { type: "string", description: "The draft's id, from gmail_drafts" } }, required: ["id"] },
  returns: { type: "object", properties: { id: str("The draft deleted") }, required: ["id"] },
  async handler(args, env: Env<"FETCH">) {
    await gmail(env, args.account, "DELETE", `drafts/${segment(args.id)}`, { missing: noDraft(args.id) });
    return { id: args.id };
  },
});

export const send = mutation({
  description: "Sends an email (text, HTML or both, with files if given), or a reply. This sends real email to real people: only what the person asked to send. Otherwise gmail_draft. Gives the sent message's id.",
  args: { type: "object", properties: writing },
  returns: { type: "object", properties: { id: str("The sent message's id"), threadId: str("Its thread's id") }, required: ["id", "threadId"] },
  async handler(args, env: Env<"FETCH" | "BLOBS">) {
    const { mail, thread } = await compose(env, args);
    if (mail.to.length + mail.cc.length + mail.bcc.length === 0) throw new RefusedError("Give to: who it's to, or reply_to a message.");
    const { id, threadId } = await upload(env, args.account, "POST", "messages/send", mail, thread ? { threadId: thread } : {});
    return { id, threadId };
  },
});
