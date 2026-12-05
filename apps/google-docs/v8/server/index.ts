// Google Docs: the person's own documents, through Docs' API (v1), read and written as markdown or plain text.
// Every call goes through `env.FETCH` with the `google-account` Vault item. Nothing is kept, so it has no database.
import { defineApp, mutation, onHook, query, RefusedError, type Env } from "one";
import { account, driveId, googleJson, segment, type GoogleInit } from "../../../google-account/v8/server/google.ts";
import { requests as markdownRequests } from "./markdown.ts";

const API = "https://docs.googleapis.com/v1/";
const ORDERED = /DECIMAL|ALPHA|ROMAN|ZERO/;
const MARKDOWN_DESC =
  "Its text as markdown: headings (#), paragraphs, bold, italic, strikethrough, `code`, links, bulleted and numbered lists with nesting, quotes, code blocks, horizontal rules, and tables as lines of cells apart by |";

export const app = defineApp({
  name: "google-docs",
  title: "Google Docs",
  subtitle: "Your Google Docs",
  about: "Your AI reads your Google Docs, writes in them and makes new ones.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your documents" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/documents"],
});

const str = (description: string) => ({ type: "string", description: description });

const documentId = {
  type: "string",
  description: "The document's id, or its address, like https://docs.google.com/document/d/1AbC.../edit. google-drive_files_list finds documents (q mimeType = 'application/vnd.google-apps.document' and name contains '...')",
} as const;

type TextStyle = {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly strikethrough?: boolean;
  readonly weightedFontFamily?: { readonly fontFamily?: string };
  readonly link?: { readonly url?: string };
};
type ParagraphElement = {
  readonly textRun?: { readonly content?: string; readonly textStyle?: TextStyle };
  readonly person?: { readonly personProperties?: { readonly name?: string; readonly email?: string } };
  readonly richLink?: { readonly richLinkProperties?: { readonly title?: string; readonly uri?: string } };
};
type Paragraph = {
  readonly elements?: readonly ParagraphElement[];
  readonly bullet?: { readonly listId?: string; readonly nestingLevel?: number };
  readonly paragraphStyle?: { readonly namedStyleType?: string };
};
type StructuralElement = {
  readonly endIndex?: number;
  readonly paragraph?: Paragraph;
  readonly table?: { readonly tableRows?: readonly { readonly tableCells?: readonly { readonly content?: readonly StructuralElement[] }[] }[] };
  readonly tableOfContents?: { readonly content?: readonly StructuralElement[] };
};
type ListDef = { readonly listProperties?: { readonly nestingLevels?: readonly { readonly glyphType?: string }[] } };
type DocumentTab = { readonly body?: { readonly content?: readonly StructuralElement[] }; readonly lists?: Readonly<Record<string, ListDef>> };
type RawTab = {
  readonly tabProperties?: { readonly tabId?: string; readonly title?: string };
  readonly documentTab?: DocumentTab;
  readonly childTabs?: readonly RawTab[];
};
type RawDoc = { readonly documentId: string; readonly title: string; readonly tabs?: readonly RawTab[] };
type FlatTab = { readonly id: string; readonly title: string; readonly content: DocumentTab };

const docsApi = <T>(env: Env<"FETCH">, acct: string | undefined, method: string, path: string, init?: GoogleInit) =>
  googleJson<T>(env, "Google Docs", acct, method, API + path, init);

const docUrl = (id: string) => `https://docs.google.com/document/d/${id}/edit`;
const noDocument = (id: string) =>
  `No document ${id}: give its id or its address (docs.google.com/document/d/...). google-drive_files_list finds documents.`;

const batch = (env: Env<"FETCH">, acct: string | undefined, id: string, requests: readonly Record<string, unknown>[]) =>
  docsApi<{ replies?: readonly { readonly replaceAllText?: { readonly occurrencesChanged?: number } }[] }>(
    env,
    acct,
    "POST",
    `documents/${segment(id)}:batchUpdate`,
    { json: { requests }, missing: noDocument(id) },
  );

function flattenTabs(list: readonly RawTab[], parent: string | null): FlatTab[] {
  return list.flatMap((tab) => {
    const props = tab.tabProperties ?? {};
    const title = [parent, props.title ?? ""].filter(Boolean).join(" / ");
    const current: FlatTab = { id: props.tabId ?? "", title, content: tab.documentTab ?? {} };
    return [current, ...flattenTabs(tab.childTabs ?? [], title)];
  });
}

const matchesTab = (tab: FlatTab, given: string | undefined) =>
  given === undefined || given === tab.id || given.toLowerCase() === tab.title.toLowerCase();

function blocks(content: readonly StructuralElement[], top: boolean): ({ kind: "paragraph"; value: Paragraph } | { kind: "table"; value: NonNullable<StructuralElement["table"]> })[] {
  return content.flatMap((el) => {
    if (el.paragraph) return [{ kind: "paragraph" as const, value: el.paragraph }];
    if (el.table) return [{ kind: "table" as const, value: el.table }];
    if (el.tableOfContents && top) return blocks(el.tableOfContents.content ?? [], false);
    return [];
  });
}

function styled(text: string, style: TextStyle): string {
  const [, lead = "", core = "", trail = ""] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? [];
  const font = style.weightedFontFamily?.fontFamily ?? "";
  let body = core;
  if (/mono|courier|consol/i.test(font)) {
    body = `\`${body}\``;
  } else {
    if (style.bold) body = `**${body}**`;
    if (style.italic) body = `*${body}*`;
    if (style.strikethrough) body = `~~${body}~~`;
  }
  if (style.link?.url) body = `[${body}](${style.link.url})`;
  return lead + body + trail;
}

function runs(paragraph: Paragraph, markdown: boolean): string {
  return (paragraph.elements ?? [])
    .map((el) => {
      if (el.textRun) {
        const text = (el.textRun.content ?? "").replace(/\n$/, "").replaceAll("\v", "\n");
        return markdown && text.trim() ? styled(text, el.textRun.textStyle ?? {}) : text;
      }
      if (el.person) return el.person.personProperties?.name || el.person.personProperties?.email || "";
      if (el.richLink) {
        const p = el.richLink.richLinkProperties ?? {};
        return markdown ? `[${p.title ?? ""}](${p.uri ?? ""})` : (p.uri ?? "");
      }
      return "";
    })
    .join("");
}

function renderTable(table: NonNullable<StructuralElement["table"]>, markdown: boolean): string[] {
  const rows = (table.tableRows ?? []).map((row) =>
    (row.tableCells ?? []).map((cell) => {
      const joined = (cell.content ?? [])
        .filter((el): el is { paragraph: Paragraph } => Boolean(el.paragraph))
        .map((el) => runs(el.paragraph, markdown))
        .join(markdown ? "<br>" : " ");
      return (markdown ? joined.replaceAll("|", "\\|") : joined).trim();
    }),
  );
  if (markdown && rows.length > 0) {
    const [head, ...rest] = rows;
    return [
      "",
      `| ${head!.join(" | ")} |`,
      `| ${head!.map(() => "---").join(" | ")} |`,
      ...rest.map((r) => `| ${r.join(" | ")} |`),
      "",
    ];
  }
  return rows.map((r) => r.join("\t"));
}

function render(doc: DocumentTab, markdown: boolean): string {
  const lines: string[] = [];
  let counters = new Map<string, number>();
  for (const block of blocks(doc.body?.content ?? [], true)) {
    if (block.kind === "table") {
      lines.push(...renderTable(block.value, markdown));
      counters = new Map();
      continue;
    }
    const p = block.value;
    const text = runs(p, markdown);
    if (p.bullet?.listId) {
      const level = p.bullet.nestingLevel ?? 0;
      const glyph = doc.lists?.[p.bullet.listId]?.listProperties?.nestingLevels?.[level]?.glyphType ?? "";
      const key = `${p.bullet.listId}:${level}`;
      const count = (counters.get(key) ?? 0) + 1;
      counters.set(key, count);
      const mark = ORDERED.test(glyph) ? `${count}.` : "-";
      lines.push(`${"  ".repeat(level)}${mark} ${text}`);
    } else {
      const style = p.paragraphStyle?.namedStyleType ?? "";
      const m = /^HEADING_(\d)$/.exec(style);
      const level = m ? Number(m[1]) : style === "TITLE" ? 1 : style === "SUBTITLE" ? 2 : null;
      lines.push(markdown && level && text.trim() ? `${"#".repeat(level)} ${text}` : text);
      counters = new Map();
    }
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export const read = query({
  description:
    "A document (Docs' documents.get): its title, address and body, as markdown (headings, lists, tables, bold, italic, links) or plain text. A document with tabs gives every tab in order, each headed by its title (a nested tab's is its parents' too, as Parent / Child), or the one tab asked for.",
  args: {
    type: "object",
    properties: {
      account,
      documentId,
      format: { type: "string", enum: ["markdown", "text"], description: "markdown, the default, or text" },
      tab: { type: "string", description: "Read only this tab: its title (or Parent / Child) or its id, as a document's tabs list gives. Every tab if left out" },
    },
    required: ["documentId"],
  },
  returns: {
    type: "object",
    properties: {
      id: str("The document's id"),
      title: { type: "string" },
      url: str("Its address"),
      text: str("Its body, as markdown or plain text, as format asked"),
      tabs: {
        type: "array",
        description: "Its tabs, in order, when it has more than one: each tab's id and title (Parent / Child when nested)",
        items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } }, required: ["id", "title"] },
      },
    },
    required: ["id", "title", "url", "text"],
  },
  async handler(args, env: Env<"FETCH">) {
    const id = driveId(args.documentId, "documentId", "document");
    const doc = await docsApi<RawDoc>(env, args.account, "GET", `documents/${segment(id)}`, {
      query: { includeTabsContent: "true" },
      missing: noDocument(id),
    });
    const markdown = args.format !== "text";
    const tabs = flattenTabs(doc.tabs ?? [], null);
    const chosen = tabs.filter((t) => matchesTab(t, args.tab));
    if (chosen.length === 0) {
      throw new RefusedError(`No tab ${JSON.stringify(args.tab)} in ${id}. Its tabs: ${tabs.map((t) => t.title).join(", ")}.`);
    }
    const text =
      tabs.length === 1 && chosen.length === 1
        ? render(chosen[0]!.content, markdown)
        : chosen.map((t) => `${markdown ? "# " : ""}${t.title}\n\n${render(t.content, markdown)}`).join("\n\n");
    return {
      id: doc.documentId,
      title: doc.title,
      url: docUrl(doc.documentId),
      text,
      ...(tabs.length > 1 ? { tabs: tabs.map(({ id: tabId, title }) => ({ id: tabId, title })) } : {}),
    };
  },
});

export const create = mutation({
  description:
    "Makes a document in the person's Drive (in My Drive, Docs' documents.create), with its first text if given, as markdown formatted as Docs does (see write) or plain text. Gives {id, title, url}.",
  args: {
    type: "object",
    properties: {
      account,
      title: { type: "string", description: "Its title, like Meeting notes 2026-11-03" },
      markdown: { type: "string", description: MARKDOWN_DESC },
      text: { type: "string", description: "Or its first text, as plain text: markdown stays as typed" },
    },
    required: ["title"],
  },
  returns: {
    type: "object",
    properties: { id: str("The document's id"), title: { type: "string" }, url: str("Its address") },
    required: ["id", "title", "url"],
  },
  async handler(args, env: Env<"FETCH">) {
    const doc = await docsApi<RawDoc>(env, args.account, "POST", "documents", { json: { title: args.title } });
    if (args.markdown) {
      const reqs = markdownRequests(args.markdown, null);
      if (reqs.length > 0) await batch(env, args.account, doc.documentId, reqs);
    } else if (args.text) {
      await batch(env, args.account, doc.documentId, [{ insertText: { text: args.text, location: { index: 1 } } }]);
    }
    return { id: doc.documentId, title: doc.title, url: docUrl(doc.documentId) };
  },
});

export const write = mutation({
  description:
    "Replaces a document's whole body, or one tab's, with markdown formatted as Docs does (Docs' batchUpdate): the document keeps its id and link. This deletes what the document had, which only google-docs_read has kept: do it only when the person asked.",
  args: {
    type: "object",
    properties: {
      account,
      documentId,
      markdown: { type: "string", description: MARKDOWN_DESC },
      tab: { type: "string", description: "The tab to write: its title (or Parent / Child) or its id, as google-docs_read gives its tabs. Needed where the document has several" },
    },
    required: ["documentId", "markdown"],
  },
  returns: {
    type: "object",
    properties: { id: str("The document's id"), url: str("Its address"), tab: str("The id of the tab written") },
    required: ["id", "url", "tab"],
  },
  async handler(args, env: Env<"FETCH">) {
    const id = driveId(args.documentId, "documentId", "document");
    const doc = await docsApi<RawDoc>(env, args.account, "GET", `documents/${segment(id)}`, {
      query: { includeTabsContent: "true" },
      missing: noDocument(id),
    });
    const tabs = flattenTabs(doc.tabs ?? [], null);
    const chosen = tabs.filter((t) => matchesTab(t, args.tab));
    const listing = tabs.map((t) => `${t.title} (${t.id})`).join(", ");
    if (chosen.length === 0) throw new RefusedError(`No tab ${JSON.stringify(args.tab)} in ${id}. Its tabs: ${listing}.`);
    if (chosen.length > 1) throw new RefusedError(`${id} has several tabs: give tab, one of ${listing}.`);
    const tab = chosen[0]!;
    const elements = tab.content.body?.content ?? [];
    const last = elements[elements.length - 1]?.endIndex ?? 1;
    const clear = last > 2 ? [{ deleteContentRange: { range: { startIndex: 1, endIndex: last - 1, tabId: tab.id } } }] : [];
    const reqs = [...clear, ...markdownRequests(args.markdown, tab.id)];
    if (reqs.length > 0) await batch(env, args.account, id, reqs);
    return { id, url: docUrl(id), tab: tab.id };
  },
});

export const append = mutation({
  description:
    "Adds text at the end of a document, as a new paragraph (a batchUpdate insertText). This changes the person's document: do it only when they asked.",
  args: {
    type: "object",
    properties: { account, documentId, text: { type: "string", description: "The text, as plain text: markdown stays as typed" } },
    required: ["documentId", "text"],
  },
  returns: { type: "object", properties: { id: str("The document's id"), url: str("Its address") }, required: ["id", "url"] },
  async handler(args, env: Env<"FETCH">) {
    const id = driveId(args.documentId, "documentId", "document");
    await batch(env, args.account, id, [{ insertText: { text: `\n${args.text}`, endOfSegmentLocation: {} } }]);
    return { id, url: docUrl(id) };
  },
});

export const replace = mutation({
  description:
    "Replaces every match of some text in a document (a batchUpdate replaceAllText), and says how many changed: 0 when it found none, which google-docs_read with format text shows the text to match. Do it only when the person asked.",
  args: {
    type: "object",
    properties: {
      account,
      documentId,
      find: { type: "string", description: "The text to find, exactly as google-docs_read gives it as text" },
      replace: { type: "string", description: "What to put instead, as plain text. Empty removes it" },
      matchCase: { type: "boolean", description: "Match capitals exactly. False if left out" },
    },
    required: ["documentId", "find"],
  },
  returns: {
    type: "object",
    properties: {
      id: str("The document's id"),
      occurrencesChanged: { type: "integer", description: "How many matches were replaced: 0 when none was found" },
    },
    required: ["id", "occurrencesChanged"],
  },
  async handler(args, env: Env<"FETCH">) {
    const id = driveId(args.documentId, "documentId", "document");
    const replaced = await batch(env, args.account, id, [
      { replaceAllText: { containsText: { text: args.find, matchCase: args.matchCase === true }, replaceText: args.replace ?? "" } },
    ]);
    return { id, occurrencesChanged: replaced.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0 };
  },
});
