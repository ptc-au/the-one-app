// An email as RFC 5322 text, all of it ASCII: its text, or its text and HTML as multipart/alternative, and its files
// after them in multipart/mixed. Gmail adds From, Date and Message-ID. Every part is base64, and a header that isn't
// plain ASCII is an RFC 2047 encoded word, so no line is too long and nothing in it says `{{...}}`, which the Vault
// would fill in on its way to Gmail. Files stream from the host through it, never whole in V8.
import { RefusedError } from "one";
import { plainHtml } from "./message.ts";

export interface Mail {
  readonly to: readonly string[];
  readonly cc: readonly string[];
  readonly bcc: readonly string[];
  readonly subject: string;
  readonly text?: string;
  readonly html?: string;
  readonly inReplyTo?: string;
  readonly references?: string;
  readonly files: readonly { readonly name: string; readonly type: string; readonly body: ReadableStream<Uint8Array> }[];
}

/** Who an email goes to, each an address as a header says it, from addresses or lists of them in one text. */
export function recipients(given: readonly string[] | undefined): string[] {
  return (given ?? []).flatMap(splitAddresses).map(formatAddress);
}

/** A boundary that no part says. */
export function boundary(kind: string): string {
  return `one-${kind}-${crypto.randomUUID()}`;
}

/** The email, as a stream of RFC 5322 text. */
export function rfc822(mail: Mail): ReadableStream<Uint8Array> {
  const fold = (list: readonly string[]) => list.join(",\r\n ");
  const head = [
    mail.to.length > 0 && `To: ${fold(mail.to)}`,
    mail.cc.length > 0 && `Cc: ${fold(mail.cc)}`,
    mail.bcc.length > 0 && `Bcc: ${fold(mail.bcc)}`,
    `Subject: ${word(mail.subject.replace(/[\r\n]+/g, " "))}`,
    mail.inReplyTo && `In-Reply-To: ${mail.inReplyTo}`,
    mail.references && `References: ${mail.references}`,
    "MIME-Version: 1.0",
  ].filter((line): line is string => typeof line === "string");

  let content: string;
  if (mail.html) {
    const b = boundary("alt");
    const text = mail.text ?? plainHtml(mail.html);
    content = `Content-Type: multipart/alternative; boundary="${b}"\r\n\r\n--${b}\r\n${part("text/plain", text)}--${b}\r\n${part("text/html", mail.html)}--${b}--\r\n`;
  } else {
    content = part("text/plain", mail.text ?? "");
  }
  if (mail.files.length === 0) return concat([`${head.join("\r\n")}\r\n${content}`]);

  const b = boundary("mixed");
  const pieces: (string | ReadableStream<Uint8Array>)[] = [
    `${head.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${content}`,
  ];
  for (const file of mail.files) {
    const name = ascii(file.name) ? file.name : word(file.name);
    const star = ascii(file.name) ? "" : `; filename*=UTF-8''${rfc5987(file.name)}`;
    pieces.push(
      `--${b}\r\nContent-Type: ${file.type}; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"${star}\r\nContent-Transfer-Encoding: base64\r\n\r\n`,
      file.body.pipeThrough(base64Lines()),
    );
  }
  pieces.push(`--${b}--\r\n`);
  return concat(pieces);
}

/** A part of text in UTF-8, base64. An empty text is still a blank line, so the next boundary starts its own. */
function part(type: string, text: string): string {
  return `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(new TextEncoder().encode(text.replace(/\r?\n/g, "\r\n"))) || "\r\n"}`;
}

/** Base64 in lines of 76 (57 bytes each), as MIME wants it. */
function lines(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 57) out += `${btoa(String.fromCharCode(...bytes.subarray(i, i + 57)))}\r\n`;
  return out;
}

function base64Lines(): TransformStream<Uint8Array, Uint8Array> {
  let rest = new Uint8Array(0);
  const encoder = new TextEncoder();
  return new TransformStream({
    transform(chunk, controller) {
      const all = new Uint8Array(rest.length + chunk.length);
      all.set(rest);
      all.set(chunk, rest.length);
      const whole = all.length - (all.length % 57);
      rest = all.slice(whole);
      if (whole > 0) controller.enqueue(encoder.encode(lines(all.subarray(0, whole))));
    },
    flush(controller) {
      if (rest.length > 0) controller.enqueue(encoder.encode(lines(rest)));
    },
  });
}

/** The pieces one after another, each text or a stream of bytes. */
export function concat(pieces: readonly (string | ReadableStream<Uint8Array>)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const chunks = (async function* () {
    for (const piece of pieces) {
      if (typeof piece === "string") yield encoder.encode(piece);
      else yield* piece;
    }
  })();
  return new ReadableStream({
    async pull(controller) {
      const next = await chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
}

/** Percent-encoded as RFC 5987 wants a `filename*`: encodeURIComponent leaves ! ' ( ) * as they are. */
const rfc5987 = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function ascii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value) && !value.includes("{{") && !value.includes("=?");
}

/** An RFC 2047 encoded word, or several folded, for text that isn't plain ASCII or would look like a placeholder. */
function word(value: string): string {
  if (ascii(value)) return value;
  const encoder = new TextEncoder();
  const chunks: string[] = [""];
  for (const char of value) {
    const last = chunks[chunks.length - 1] ?? "";
    if (encoder.encode(last + char).length > 45) chunks.push(char);
    else chunks[chunks.length - 1] = last + char;
  }
  return chunks
    .filter(Boolean)
    .map((c) => `=?UTF-8?B?${lines(encoder.encode(c)).trim()}?=`)
    .join("\r\n ");
}

/** Splits one text of addresses at commas and semicolons outside quotes and angle brackets. */
function splitAddresses(text: string): string[] {
  const parts: string[] = [];
  let now = "";
  let quoted = false;
  let angle = false;
  for (const ch of text) {
    if (ch === '"') {
      quoted = !quoted;
      now += ch;
    } else if (ch === "<" && !quoted) {
      angle = true;
      now += ch;
    } else if (ch === ">" && !quoted) {
      angle = false;
      now += ch;
    } else if ((ch === "," || ch === ";") && !quoted && !angle) {
      if (now.trim()) parts.push(now.trim());
      now = "";
    } else {
      now += ch;
    }
  }
  if (now.trim()) parts.push(now.trim());
  return parts;
}

function formatAddress(raw: string): string {
  const match = /^(.*?)\s*<([^<>]+)>$/.exec(raw.trim());
  const email = (match ? match[2]! : raw).trim().replace(/[\r\n]/g, "");
  if (!/^[^\s@<>,{}]+@[^\s@<>,{}]+$/.test(email)) {
    throw new RefusedError(`"${email}" isn't an email address.`);
  }
  const name = match
    ? match[1]!.trim().replace(/^"(.*)"$/, "$1").replace(/\\(.)/g, "$1").replace(/[\r\n]+/g, " ").trim()
    : "";
  if (!name) return email;
  if (!ascii(name)) return `${word(name)} <${email}>`;
  if (/[()<>\[\]:;@\\,."]/.test(name)) return `"${name.replace(/(["\\])/g, "\\$1")}" <${email}>`;
  return `${name} <${email}>`;
}
