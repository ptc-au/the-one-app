// A message as Gmail's API gives it (its Message resource, with its payload of MessageParts), as Gmail's tools answer
// it: its headers, when it came, its labels, its attachments and its body, plain text first, else its HTML made plain.

export interface Part {
  readonly mimeType?: string;
  readonly filename?: string;
  readonly headers?: readonly { readonly name: string; readonly value: string }[];
  readonly body?: { readonly size?: number; readonly data?: string; readonly attachmentId?: string };
  readonly parts?: readonly Part[];
}

export interface Message {
  readonly id: string;
  readonly threadId: string;
  readonly internalDate: string;
  readonly labelIds?: readonly string[];
  readonly snippet?: string;
  readonly payload: Part;
}

/** The invisible padding marketing emails use. */
const FILLER = /[​-‍⁠﻿͏­]/gu;

export function header(part: Part, name: string): string {
  const wanted = name.toLowerCase();
  return part.headers?.find((h) => h.name.toLowerCase() === wanted)?.value ?? "";
}

/** When it came, to the minute, in UTC. */
export function time(message: Message): string {
  return new Date(Number(message.internalDate)).toISOString().slice(0, 16) + "Z";
}

/** Its labels' names, but Gmail's categories. */
export function labels(message: Message, names: ReadonlyMap<string, string>): string[] {
  return (message.labelIds ?? []).filter((id) => !id.startsWith("CATEGORY_")).map((id) => names.get(id) ?? id);
}

/** The files in a message, each its name, type, size, and its attachment's id or its data. */
export function attachments(part: Part): { name: string; type: string; size: number; id?: string; data?: string }[] {
  const own = part.filename
    ? [{ name: part.filename, type: part.mimeType ?? "application/octet-stream", size: part.body?.size ?? 0, id: part.body?.attachmentId, data: part.body?.data }]
    : [];
  return [...own, ...(part.parts ?? []).flatMap(attachments)];
}

/** Bytes from Gmail's base64, which is the URL's kind, padded or not. */
export function bytes(data: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(data.replace(/[\s=]/g, "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

export function found(message: Message, names: ReadonlyMap<string, string>) {
  return {
    id: message.id,
    threadId: message.threadId,
    date: time(message),
    from: header(message.payload, "From"),
    to: header(message.payload, "To"),
    subject: header(message.payload, "Subject"),
    labels: labels(message, names),
    snippet: (message.snippet ?? "").replace(FILLER, "").split(/\s+/).join(" ").trim(),
  };
}

export function message(message: Message, names: ReadonlyMap<string, string>) {
  const p = message.payload;
  return {
    id: message.id,
    threadId: message.threadId,
    date: time(message),
    subject: header(p, "Subject"),
    from: header(p, "From"),
    to: header(p, "To"),
    cc: header(p, "Cc"),
    replyTo: header(p, "Reply-To"),
    labels: labels(message, names),
    attachments: attachments(p).map((file, i) => ({ number: i + 1, name: file.name, type: file.type, size: file.size })),
    text: body(p),
  };
}

/** A message's text: its plain text, or its HTML made plain. */
function body(payload: Part): string {
  const texts = (part: Part, type: string): string | undefined =>
    part.mimeType === type && part.body?.data && !part.filename
      ? new TextDecoder().decode(bytes(part.body.data))
      : part.parts?.map((p) => texts(p, type)).find((t) => t !== undefined);
  const plain = texts(payload, "text/plain");
  if (plain?.trim()) return plain.replaceAll("\r\n", "\n").replace(FILLER, "").replace(/[ \t ]+\n/g, "\n").trim();
  return plainHtml(texts(payload, "text/html") ?? "");
}

export function plainHtml(html: string): string {
  return html
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " })[e] ?? "")
    .replace(FILLER, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
