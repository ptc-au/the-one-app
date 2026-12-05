// Google Docs' corpus, against the emulated Google a local network has (`tooling/network google`), which has no
// documents: a journey that makes a document as the owner, reads it, writes, appends and replaces in it, and the errors
// for documents that aren't there or aren't theirs, then calls made from every tool's schema.
import { Builder, from, fromSchemas, sentence, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const docs: unknown[] = ["doc_missing"];
  const id = (step: number) => from(step, "structuredContent.id");

  const notes = b.add("owner", "google-docs_create", { title: "Meeting notes", markdown: "# Meeting notes\n\nWe met on **Monday**.\n\n- one\n- two\n\n1. first\n2. second\n" });
  const plain = b.add("owner", "google-docs_create", { title: "Plain", text: "Just some text." });
  const empty = b.add("owner", "google-docs_create", { title: "Empty" });
  const table = b.add("owner", "google-docs_create", { title: "Table", markdown: "| Name | Amount |\n| --- | --- |\n| Rent | 400 |\n| Food | 90 |\n" });
  docs.push(id(notes), id(plain), id(empty), id(table));

  // Reading.
  b.add("owner", "google-docs_read", { documentId: id(notes) });
  b.add("owner", "google-docs_read", { documentId: id(notes), format: "text" });
  b.add("owner", "google-docs_read", { documentId: id(plain), format: "markdown" });
  b.add("owner", "google-docs_read", { documentId: id(empty) });
  b.add("owner", "google-docs_read", { documentId: id(table) });
  b.add("owner", "google-docs_read", { documentId: from(notes, "structuredContent.url") });
  b.add("owner", "google-docs_read", { documentId: id(notes), tab: "Nothing" });
  b.add("owner", "google-docs_read", { documentId: "doc_missing" });
  b.add("owner", "google-docs_read", { documentId: "https://docs.google.com/document/d/doc_missing/edit" });
  b.add("owner", "google-docs_read", { documentId: "" });
  b.add("owner", "google-docs_read", {});
  b.add("owner", "google-docs_read", { documentId: id(notes), account: "nobody@example.com" });

  // Writing.
  b.add("owner", "google-docs_append", { documentId: id(notes), text: "Added at the end." });
  b.add("owner", "google-docs_append", { documentId: id(empty), text: "First line." });
  b.add("owner", "google-docs_append", { documentId: "doc_missing", text: "Nowhere." });
  b.add("owner", "google-docs_append", { documentId: id(notes) });
  b.add("owner", "google-docs_read", { documentId: id(notes), format: "text" });
  b.add("owner", "google-docs_replace", { documentId: id(notes), find: "Monday", replace: "Tuesday" });
  b.add("owner", "google-docs_replace", { documentId: id(notes), find: "monday", replace: "Friday", matchCase: true });
  b.add("owner", "google-docs_replace", { documentId: id(notes), find: "Added", replace: "" });
  b.add("owner", "google-docs_replace", { documentId: id(notes), find: "nothing like this", replace: "x" });
  b.add("owner", "google-docs_replace", { documentId: "doc_missing", find: "a", replace: "b" });
  b.add("owner", "google-docs_replace", { documentId: id(notes) });
  b.add("owner", "google-docs_read", { documentId: id(notes) });
  b.add("owner", "google-docs_write", { documentId: id(plain), markdown: "## Rewritten\n\nAll new, with *style* and a [link](https://example.com).\n" });
  b.add("owner", "google-docs_write", { documentId: id(empty), markdown: "Now it has text." });
  b.add("owner", "google-docs_write", { documentId: id(notes), markdown: "> quoted\n\n```\ncode\n```\n\n---\n" });
  b.add("owner", "google-docs_write", { documentId: id(notes), markdown: "x", tab: "Nothing" });
  b.add("owner", "google-docs_write", { documentId: "doc_missing", markdown: "x" });
  b.add("owner", "google-docs_write", { documentId: id(notes) });
  b.add("owner", "google-docs_read", { documentId: id(plain) });
  b.add("owner", "google-docs_read", { documentId: id(notes), format: "text" });

  // Others.
  const aliceDoc = b.add("alice", "google-docs_create", { title: "Alice's list", markdown: "- eggs\n- milk\n" });
  docs.push(id(aliceDoc));
  b.add("alice", "google-docs_read", { documentId: id(aliceDoc) });
  b.add("alice", "google-docs_read", { documentId: id(notes) });
  b.add("alice", "google-docs_append", { documentId: id(notes), text: "Alice was here." });
  b.add("alice", "google-docs_replace", { documentId: id(notes), find: "Tuesday", replace: "Alice" });
  b.add("alice", "google-docs_write", { documentId: id(notes), markdown: "Alice's." });
  b.add("bob", "google-docs_read", { documentId: id(aliceDoc) });
  b.add("owner", "google-docs_read", { documentId: id(aliceDoc) });
  b.add("owner", "google-docs_create", { title: "" });
  b.add("owner", "google-docs_create", {});
  b.add("owner", "google-docs_create", { title: "Both", markdown: "# One", text: "two" });
  b.add("owner", "google-docs_create", { title: "Wrong account", account: "nobody@example.com" });

  const counts = shares(weights, tools.map((tool) => tool.name), 50, 4);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "documentId") return b.pick(docs);
    if (name === "account") return b.chance(0.85) ? skip : b.pick(["owner@example.com", "alice@example.com", "nobody@example.com"]);
    if (name === "tab") return skip;
    if (name === "format") return b.pick(["markdown", "text"]);
    if (name === "title") return sentence(b, 2);
    if (name === "markdown") return b.pick(["# Heading\n\nA paragraph.", "- a\n- b", "plain words"]);
    if (name === "text" || name === "replace") return sentence(b, 3);
    if (name === "find") return b.pick(["Monday", "Tuesday", "alpha", "first"]);
    return undefined;
  });
  return b.corpus();
}
