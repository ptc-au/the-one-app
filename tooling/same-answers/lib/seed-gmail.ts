// What the emulated Google's mailboxes hold when Gmail's corpus plays: a few kinds of mail (with files, HTML, a thread,
// one starred, one in spam), put in through the emulator's own Gmail API as Google would hold mail that came in.
import { png } from "./steps.ts";

const base64url = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64url");
const lines = (text: string) => Buffer.from(text).toString("base64").replace(/.{76}/g, "$&\r\n");

function mime({ from, to, subject, cc, text, html, files = [], replyTo, id }: { from: string; to: string; subject: string; cc?: string; text?: string; html?: string; files?: { name: string; type: string; bytes: Uint8Array }[]; replyTo?: string; id: string }) {
  const head = [`From: ${from}`, `To: ${to}`, ...(cc ? [`Cc: ${cc}`] : []), `Subject: ${subject}`, `Message-ID: <${id}@example.com>`, ...(replyTo ? [`In-Reply-To: <${replyTo}@example.com>`] : []), "MIME-Version: 1.0"];
  const body = (type: string, content: string) => `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(content)}`;
  const alternative = html && text ? `Content-Type: multipart/alternative; boundary=alt\r\n\r\n--alt\r\n${body("text/plain", text)}\r\n--alt\r\n${body("text/html", html)}\r\n--alt--` : html ? body("text/html", html) : body("text/plain", text ?? "");
  if (!files.length) return [...head, alternative].join("\r\n");
  const parts = files.map((file) => `--mix\r\nContent-Type: ${file.type}; name="${file.name}"\r\nContent-Disposition: attachment; filename="${file.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(file.bytes).toString("base64").replace(/.{76}/g, "$&\r\n")}`);
  return [...head, `Content-Type: multipart/mixed; boundary=mix\r\n\r\n--mix\r\n${alternative}\r\n${parts.join("\r\n")}\r\n--mix--`].join("\r\n");
}

export async function seedGmail(google: string) {
  const put = async (user: string, labelIds: string[], message: Parameters<typeof mime>[0], threadId?: string) => {
    const response = await fetch(`${google}gmail/v1/users/me/messages/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${user}`, "content-type": "application/json" },
      body: JSON.stringify({ raw: base64url(mime(message)), labelIds, ...(threadId && { threadId }) }),
    });
    if (!response.ok) throw new Error(`seeding ${user}'s mail was refused: ${response.status}`);
    return (await response.json()).threadId as string;
  };
  const [owner, alice, bob] = ["owner", "alice", "bob"].map((name) => `${name[0].toUpperCase() + name.slice(1)} <${name}@example.com>`);
  await put("owner", ["INBOX", "UNREAD"], { id: "m1", from: alice, to: owner, subject: "Invoice for November", text: "The invoice is attached.\nPay by Friday.", files: [{ name: "invoice.txt", type: "text/plain", bytes: Buffer.from("Total: 120.00\n") }, { name: "logo.png", type: "image/png", bytes: await png(1) }] });
  await put("owner", ["INBOX", "CATEGORY_PROMOTIONS"], { id: "m2", from: "News <news@example.org>", to: owner, subject: "This week's news", text: "News in plain text.", html: "<h1>News</h1><p>In <b>HTML</b>.</p>" });
  const thread = await put("owner", ["INBOX"], { id: "t1", from: bob, to: owner, cc: alice, subject: "Plan for Saturday", text: "Shall we meet at ten?" });
  await put("owner", ["INBOX", "UNREAD"], { id: "t2", from: owner, to: bob, subject: "Re: Plan for Saturday", text: "Ten is fine.", replyTo: "t1" }, thread);
  await put("owner", ["INBOX", "UNREAD", "STARRED"], { id: "t3", from: bob, to: owner, subject: "Re: Plan for Saturday", text: "See you then.", replyTo: "t2" }, thread);
  await put("owner", ["SPAM"], { id: "s1", from: "Prize <win@example.net>", to: owner, subject: "You won", text: "Click here." });
  await put("owner", ["INBOX"], { id: "u1", from: alice, to: owner, subject: "Ünïcödé subject ✓", text: `A long one. ${"Words go on and on. ".repeat(60)}` });
  await put("alice", ["INBOX", "UNREAD"], { id: "a1", from: owner, to: alice, subject: "For Alice", text: "Hello Alice." });
  await put("alice", ["INBOX"], { id: "a2", from: bob, to: alice, subject: "Photo", text: "A photo.", files: [{ name: "photo.png", type: "image/png", bytes: await png(2) }] });
  await put("bob", ["INBOX", "UNREAD"], { id: "b1", from: alice, to: bob, subject: "For Bob", text: "Hello Bob." });
}
