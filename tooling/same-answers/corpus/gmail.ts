// Gmail's corpus, against the emulated Google a local network has (`tooling/network google`): a journey through
// searching, reading, sending, drafting, replying, labelling and trashing as the owner and alice, who mail each other,
// then calls made from every tool's schema in the proportions the real networks call them.
import { Builder, from, fromSchemas, sentence, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const mail: unknown[] = ["msg_hello"];
  const drafts: number[] = [];
  const threads: unknown[] = ["thr_missing"];
  const file = (name: string) => ({ name, type: "text/plain", base64: Buffer.from(`${name}: ${sentence(b, 5)}`).toString("base64") });

  b.add("owner", "gmail_profile");
  b.add("owner", "gmail_profile", { account: "owner@example.com" });
  b.add("owner", "gmail_profile", { account: "nobody@example.com" });
  b.add("owner", "gmail_labels");
  const inbox = b.add("owner", "gmail_search");
  const found = (subject: string) => b.add("owner", "gmail_search", { q: `subject:${subject}` });
  const invoice = found("Invoice");
  const news = found("news");
  const plan = found("Plan");
  const spam = b.add("owner", "gmail_search", { q: "in:spam" });
  const unicode = found("Ünïcödé");
  const id = (search: number, n = 0) => from(search, `structuredContent.messages.${n}.id`);
  b.add("owner", "gmail_read", { id: id(invoice) });
  b.add("owner", "gmail_read", { id: id(news) });
  b.add("owner", "gmail_read", { id: id(spam) });
  b.add("owner", "gmail_read", { id: id(unicode) });
  const thread = (search: number, n = 0) => from(search, `structuredContent.messages.${n}.threadId`);
  b.add("owner", "gmail_thread", { id: thread(plan) });
  b.add("owner", "gmail_thread", { id: thread(invoice) });
  b.add("owner", "gmail_thread", { id: thread(spam) });
  b.add("owner", "gmail_attachment", { id: id(invoice), name: "invoice" });
  b.add("owner", "gmail_attachment", { id: id(invoice), number: 2 });
  b.add("owner", "gmail_attachment", { id: id(invoice), number: 3 });
  b.add("owner", "gmail_attachment", { id: id(news) });
  b.add("owner", "gmail_search", { q: "has:attachment" });
  b.add("owner", "gmail_search", { q: "is:starred" });
  b.add("owner", "gmail_search", { q: "in:spam" });
  b.add("owner", "gmail_search", { q: "category:promotions" });
  b.add("owner", "gmail_search", { q: "from:bob@example.com" });
  b.add("owner", "gmail_search", { q: "Saturday", maxResults: 2 });
  b.add("owner", "gmail_search", { maxResults: 2 });
  b.add("owner", "gmail_search", { maxResults: 2, pageToken: from(inbox, "structuredContent.nextPageToken") });
  b.add("owner", "gmail_label", { ids: [id(invoice)], removeLabelIds: ["UNREAD"], addLabelIds: ["STARRED"] });
  b.add("owner", "gmail_send", { reply_to: id(invoice), body: "Paid." });
  b.add("owner", "gmail_send", { reply_to: id(plan), to: ["alice@example.com"], body: "Adding Alice.", subject: "Re: Plan for Saturday" });
  b.add("owner", "gmail_trash", { ids: [id(spam)] });
  mail.push(id(invoice), id(news), id(plan), id(plan, 1), id(unicode));
  threads.push(thread(inbox), thread(invoice), thread(plan), thread(news));
  b.add("owner", "gmail_search", { q: "is:unread" });
  b.add("owner", "gmail_search", { q: "from:alice@example.com subject:lunch" });
  b.add("owner", "gmail_search", { q: "in:sent" });
  b.add("owner", "gmail_search", { labelIds: ["INBOX", "UNREAD"], maxResults: 1 });
  b.add("owner", "gmail_search", { q: "nothing matches this", maxResults: 100 });
  b.add("owner", "gmail_search", { pageToken: "not a page" });
  b.add("owner", "gmail_read", { id: "msg_hello" });
  b.add("owner", "gmail_read", { id: "msg_missing" });
  b.add("owner", "gmail_thread", { id: thread(inbox) });
  b.add("owner", "gmail_thread", { id: "thr_missing" });

  // Sending, and what arrives.
  const sent = b.add("owner", "gmail_send", { to: ["alice@example.com"], subject: "Friday", body: "Yes, lunch on Friday works." });
  const withFile = b.add("owner", "gmail_send", { to: ["Alice <alice@example.com>"], cc: ["bob@example.com"], subject: "A file", body: "See attached.", attachments: [file("notes.txt")] });
  const html = b.add("owner", "gmail_send", { to: ["bob@example.com"], subject: "Bold", html: "<p>Hello <b>Bob</b></p>" });
  b.add("owner", "gmail_send", { to: ["bob@example.com"], subject: "Both", body: "plain", html: "<p>html</p>", bcc: ["alice@example.com"] });
  b.add("owner", "gmail_send", { reply_to: "msg_hello", body: "A reply in the thread." });
  b.add("owner", "gmail_send", { reply_to: "msg_hello", to: ["bob@example.com"], body: "A reply to someone else too." });
  b.add("owner", "gmail_send", { subject: "To nobody", body: "no recipient" });
  b.add("owner", "gmail_send", { to: ["not an address"], subject: "Bad address", body: "x" });
  b.add("owner", "gmail_send", { to: ["alice@example.com"], subject: "Nothing in it" });
  b.add("owner", "gmail_send", { to: ["alice@example.com"], subject: "Two files", body: "x", attachments: [file("one.txt"), file("two.txt")] });
  b.add("owner", "gmail_send", { to: ["alice@example.com"], subject: "Missing file", body: "x", attachments: [{ name: "gone.txt", upload: "uploads/nothing" }] });
  mail.push(from(sent), from(withFile), from(html));
  const received = b.add("alice", "gmail_search", { q: "in:inbox" });
  b.add("alice", "gmail_search", { q: "has:attachment" });
  b.add("alice", "gmail_attachment", { id: from(received, "structuredContent.messages.1.id") });
  b.add("alice", "gmail_attachment", { id: from(received, "structuredContent.messages.0.id") });
  b.add("alice", "gmail_read", { id: from(received, "structuredContent.messages.0.id") });
  b.add("alice", "gmail_read", { id: from(withFile) });
  b.add("alice", "gmail_thread", { id: from(received, "structuredContent.messages.0.threadId") });
  b.add("alice", "gmail_send", { reply_to: from(received, "structuredContent.messages.0.id"), body: "Thanks!" });
  b.add("bob", "gmail_search", { q: "subject:Bold" });
  b.add("owner", "gmail_search", { q: "in:sent", maxResults: 3 });
  b.add("owner", "gmail_read", { id: from(withFile) });
  b.add("owner", "gmail_attachment", { id: from(withFile), name: "notes" });
  b.add("owner", "gmail_attachment", { id: from(withFile), number: 1 });
  b.add("owner", "gmail_attachment", { id: from(withFile) });
  b.add("owner", "gmail_attachment", { id: from(withFile), number: 5 });
  b.add("owner", "gmail_attachment", { id: from(sent) });

  // Drafts.
  const draft = b.add("owner", "gmail_draft", { to: ["alice@example.com"], subject: "A draft", body: "Not sent yet." });
  drafts.push(draft);
  b.add("owner", "gmail_drafts");
  b.add("owner", "gmail_draft", { id: from(draft, "structuredContent.id"), body: "Changed.", to: ["bob@example.com"], subject: "A changed draft" });
  const second = b.add("owner", "gmail_draft", { subject: "Another", body: "x", html: "<p>x</p>", attachments: [file("d.txt")] });
  drafts.push(second);
  b.add("owner", "gmail_drafts", { maxResults: 1 });
  b.add("owner", "gmail_send_draft", { id: from(draft, "structuredContent.id") });
  b.add("owner", "gmail_send_draft", { id: from(draft, "structuredContent.id") });
  b.add("owner", "gmail_delete_draft", { id: from(second, "structuredContent.id") });
  b.add("owner", "gmail_delete_draft", { id: from(second, "structuredContent.id") });
  b.add("owner", "gmail_drafts");

  // Labels and trash.
  b.add("owner", "gmail_label", { ids: ["msg_hello"], addLabelIds: ["STARRED"], removeLabelIds: ["UNREAD"] });
  b.add("owner", "gmail_search", { labelIds: ["STARRED"] });
  b.add("owner", "gmail_label", { ids: ["msg_hello"], removeLabelIds: ["STARRED"] });
  b.add("owner", "gmail_label", { ids: ["msg_hello"], addLabelIds: ["NO_SUCH_LABEL"] });
  b.add("owner", "gmail_label", { ids: ["msg_missing"], addLabelIds: ["STARRED"] });
  b.add("owner", "gmail_label", { ids: [from(sent), from(html)], addLabelIds: ["IMPORTANT"] });
  b.add("owner", "gmail_trash", { ids: [from(html)] });
  b.add("owner", "gmail_search", { q: "in:trash" });
  b.add("owner", "gmail_trash", { ids: ["msg_missing"] });
  b.add("owner", "gmail_search");
  b.add("owner", "gmail_labels");

  const counts = shares(weights, tools.map((tool) => tool.name), 80, 5);
  const account = () => b.pick(["owner@example.com", "alice@example.com", "owner", "nobody"]);
  fromSchemas(b, tools, counts, users, (tool, name) => {
    if (tool === "gmail_thread" && name === "id") return b.pick(threads);
    if (name === "id" || name === "reply_to") return b.chance(0.2) ? "msg_missing" : tool.includes("draft") ? (drafts.length ? from(b.pick(drafts), "structuredContent.id") : "r-1") : b.pick(mail);
    if (name === "ids") return [b.pick(mail)];
    if (name === "account") return b.chance(0.8) ? skip : account();
    if (name === "q") return b.pick(["is:unread", "in:inbox", "from:alice@example.com", "lunch", "in:sent", "has:attachment", ""]);
    if (name === "labelIds" || name === "addLabelIds" || name === "removeLabelIds") return [b.pick(["INBOX", "UNREAD", "STARRED", "IMPORTANT", "SENT"])];
    if (name === "to" || name === "cc" || name === "bcc") return [b.pick(["alice@example.com", "bob@example.com", "Owner <owner@example.com>"])];
    if (name === "maxResults") return b.int(1, 5);
    if (name === "pageToken") return skip;
    if (name === "number") return b.int(1, 2);
    if (name === "attachments") return b.chance(0.5) ? [file("fuzz.txt")] : [];
    return undefined;
  });
  return b.corpus();
}
