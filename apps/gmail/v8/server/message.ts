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
const FILLER = /[\u200b-\u200d\u2060\ufeff\u034f\u00ad]/gu;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

export function header(part: Part | undefined, name: string): string {
  const wanted = name.toLowerCase();
  return part?.headers?.find((h) => h.name.toLowerCase() === wanted)?.value ?? "";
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
export function bytes(data: string | undefined): Uint8Array<ArrayBuffer> {
  if (!data) return new Uint8Array(0);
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
    snippet: unescape(message.snippet ?? "").replace(FILLER, "").trim().split(/\s+/).filter(Boolean).join(" "),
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
  const { plain, html } = texts(payload, {});
  if (plain?.trim()) return plain.replaceAll("\r\n", "\n").replace(FILLER, "").replace(/[ \t\u00a0]+\n/gu, "\n").trim();
  return plainHtml(html ?? "");
}

function texts(part: Part, acc: { plain?: string; html?: string }): { plain?: string; html?: string } {
  if (part.filename) return acc;
  if (part.mimeType?.startsWith("multipart/")) {
    return (part.parts ?? []).reduce((a, child) => texts(child, a), acc);
  }
  if (part.mimeType === "text/plain" && acc.plain === undefined) return { ...acc, plain: decode(part) };
  if (part.mimeType === "text/html" && acc.html === undefined) return { ...acc, html: decode(part) };
  return acc;
}

function decode(part: Part): string {
  const raw = bytes(part.body?.data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    return new TextDecoder("iso-8859-1").decode(raw);
  }
}

function unescape(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return codepoint(Number.parseInt(entity.slice(2), 16), all);
    }
    if (entity.startsWith("#")) {
      return codepoint(Number.parseInt(entity.slice(1), 10), all);
    }
    return ENTITIES[entity.toLowerCase()] ?? all;
  });
}

function codepoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

export function plainHtml(html: string): string {
  return unescape(
    html
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<br\s*\/?>|<\/(p|div|tr|h[1-6]|table|ul|ol|blockquote)\s*>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<[^>]*>/g, ""),
  )
    .replace(FILLER, "")
    .replace(/[ \t\u00a0]+/gu, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}
