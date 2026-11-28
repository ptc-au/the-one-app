// Google Docs (API v1): a document is its tabs, a tab is its paragraphs, and a paragraph is its text with a text style on
// each UTF-16 code unit (as Docs counts its indexes) and a paragraph style. `documents.create`, `documents.get` (with or
// without `includeTabsContent`) and `documents.batchUpdate` with the requests the google-docs app and a person's tools
// make: insertText, deleteContentRange, updateTextStyle, updateParagraphStyle, createParagraphBullets,
// deleteParagraphBullets, replaceAllText and addDocumentTab. A batch is all or nothing, as Docs' is.
import type { Context } from "./google-workspace.ts";

type Style = Record<string, any>;
type Paragraph = { text: string; styles: Style[]; style: Style; bullet?: { listId: string; nestingLevel?: number } };
type Tab = { id: string; title: string; parent?: string; paragraphs: Paragraph[]; lists: Record<string, any> };
export type Document = { id: string; owner: string; title: string; revision: number; tabs: Tab[] };

const GLYPHS: Record<string, any[]> = {
  BULLET_DISC_CIRCLE_SQUARE: ["●", "○", "■"].map((glyphSymbol) => ({ glyphType: "GLYPH_TYPE_UNSPECIFIED", glyphSymbol })),
  NUMBERED_DECIMAL_ALPHA_ROMAN: ["DECIMAL", "ALPHA", "ROMAN"].map((glyphType) => ({ glyphType, glyphFormat: "%0." })),
};

class Invalid extends Error {}

const id = (prefix = "") => prefix + Array.from({ length: 12 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
const total = (tab: Tab) => 1 + tab.paragraphs.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
const blank = (): Paragraph => ({ text: "\n", styles: [{}], style: {} });
const tabOf = (title: string, tabId: string, parent?: string): Tab => ({ id: tabId, title, ...(parent ? { parent } : {}), paragraphs: [blank()], lists: {} });

// The tab a request's range or location names (the first, if it names none), and each paragraph's start index.
function tabFor(doc: Document, tabId?: string) {
  const tab = tabId ? doc.tabs.find((it) => it.id === tabId) : doc.tabs[0];
  if (!tab) throw new Invalid(`Tab ${tabId} not found.`);
  return tab;
}
function starts(tab: Tab) {
  let at = 1;
  return tab.paragraphs.map((paragraph) => {
    const start = at;
    at += paragraph.text.length;
    return start;
  });
}
function checkRange(tab: Tab, start: number, end: number) {
  if (!(start >= 1) || !(end > start) || end > total(tab)) throw new Invalid(`Invalid range [${start}, ${end}): it must be in [1, ${total(tab)}] and not empty.`);
}
// The paragraphs a range touches: those with a character in [start, end).
function touching(tab: Tab, start: number, end: number) {
  const at = starts(tab);
  return tab.paragraphs.filter((paragraph, i) => at[i] < end && at[i] + paragraph.text.length > start).map((paragraph) => ({ paragraph, start: at[tab.paragraphs.indexOf(paragraph)] }));
}

// A paragraph's text as the paragraphs a newline in it makes, each with the paragraph's style and its list.
function split(paragraph: Paragraph): Paragraph[] {
  const out: Paragraph[] = [];
  let from = 0;
  for (let i = 0; i < paragraph.text.length; i++) {
    if (paragraph.text[i] !== "\n") continue;
    out.push({ style: structuredClone(paragraph.style), ...(paragraph.bullet ? { bullet: { ...paragraph.bullet } } : {}), text: paragraph.text.slice(from, i + 1), styles: paragraph.styles.slice(from, i + 1) });
    from = i + 1;
  }
  return out;
}

function insertText(doc: Document, tab: Tab, index: number, text: string) {
  if (!(index >= 1) || index >= total(tab)) throw new Invalid(`Index ${index} must be less than the end index of the referenced segment, ${total(tab)}.`);
  const at = starts(tab);
  const found = at.findLastIndex((start) => start <= index);
  const paragraph = tab.paragraphs[found];
  const offset = index - at[found];
  // The new text takes the style of the character before it, and no link.
  const near = { ...(paragraph.styles[offset - 1] ?? paragraph.styles[offset] ?? {}) };
  delete near.link;
  const joined: Paragraph = {
    ...paragraph,
    text: paragraph.text.slice(0, offset) + text + paragraph.text.slice(offset),
    styles: [...paragraph.styles.slice(0, offset), ...Array.from({ length: text.length }, () => ({ ...near })), ...paragraph.styles.slice(offset)],
  };
  tab.paragraphs.splice(found, 1, ...split(joined));
}

function deleteRange(tab: Tab, start: number, end: number) {
  checkRange(tab, start, end);
  if (end === total(tab)) throw new Invalid("The range cannot include the newline character at the end of the segment.");
  const at = starts(tab);
  const out: Paragraph[] = [];
  let carry: Paragraph | undefined;
  tab.paragraphs.forEach((paragraph, i) => {
    const keep = paragraph.text.split("").map((_, k) => !(at[i] + k >= start && at[i] + k < end));
    const kept: Paragraph = {
      ...paragraph,
      text: paragraph.text.split("").filter((_, k) => keep[k]).join(""),
      styles: paragraph.styles.filter((_, k) => keep[k]),
    };
    // Paragraphs a deleted newline joins are the first one's, unless nothing of it is left.
    const joined = carry ? { ...(carry.text === "" ? kept : carry), text: carry.text + kept.text, styles: [...carry.styles, ...kept.styles] } : kept;
    if (keep[paragraph.text.length - 1]) {
      out.push(joined);
      carry = undefined;
    } else carry = joined;
  });
  tab.paragraphs = out;
}

function apply(target: Style, given: Style, fields: string) {
  const names = fields === "*" ? Object.keys(given) : fields.split(",").map((name) => name.trim().split(".")[0]);
  for (const name of names) {
    if (name in given) target[name] = given[name];
    else delete target[name];
  }
}

function updateTextStyle(tab: Tab, range: any, style: Style, fields: string) {
  checkRange(tab, range.startIndex, range.endIndex);
  for (const { paragraph, start } of touching(tab, range.startIndex, range.endIndex))
    paragraph.styles.forEach((own, k) => {
      if (start + k >= range.startIndex && start + k < range.endIndex) apply(own, style, fields);
    });
}

function updateParagraphStyle(tab: Tab, range: any, style: Style, fields: string) {
  checkRange(tab, range.startIndex, range.endIndex);
  for (const { paragraph } of touching(tab, range.startIndex, range.endIndex)) apply(paragraph.style, style, fields);
}

function deleteBullets(tab: Tab, range: any) {
  checkRange(tab, range.startIndex, range.endIndex);
  for (const { paragraph } of touching(tab, range.startIndex, range.endIndex)) delete paragraph.bullet;
}

// A bullet takes the tabs that start an item out of its text, and each one is a level of nesting.
function createBullets(tab: Tab, range: any, preset: string) {
  checkRange(tab, range.startIndex, range.endIndex);
  if (!GLYPHS[preset]) throw new Invalid(`Unsupported bulletPreset ${preset}.`);
  const listId = id("kix.");
  tab.lists[listId] = { listProperties: { nestingLevels: GLYPHS[preset] } };
  for (const { paragraph } of touching(tab, range.startIndex, range.endIndex)) {
    const level = /^\t*/.exec(paragraph.text)![0].length;
    paragraph.text = paragraph.text.slice(level);
    paragraph.styles = paragraph.styles.slice(level);
    paragraph.bullet = { listId, ...(level ? { nestingLevel: level } : {}) };
  }
}

function replaceAll(doc: Document, request: any) {
  const { text, matchCase } = request.containsText ?? {};
  if (!text) throw new Invalid("replaceAllText: containsText.text must not be empty.");
  const tabs = request.tabsCriteria?.tabIds ? doc.tabs.filter((tab) => request.tabsCriteria.tabIds.includes(tab.id)) : doc.tabs;
  const replacement = request.replaceText ?? "";
  const find = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "g" : "gi");
  let count = 0;
  for (const tab of tabs) {
    tab.paragraphs = tab.paragraphs.flatMap((paragraph) => {
      const matches = [...paragraph.text.matchAll(find)];
      if (!matches.length) return [paragraph];
      count += matches.length;
      let at = 0;
      const texts: string[] = [];
      const styles: Style[] = [];
      for (const match of matches) {
        texts.push(paragraph.text.slice(at, match.index), replacement);
        styles.push(...paragraph.styles.slice(at, match.index), ...Array.from({ length: replacement.length }, () => ({ ...paragraph.styles[match.index!] })));
        at = match.index! + match[0].length;
      }
      texts.push(paragraph.text.slice(at));
      styles.push(...paragraph.styles.slice(at));
      return split({ ...paragraph, text: texts.join(""), styles });
    });
  }
  return { replaceAllText: { occurrencesChanged: count } };
}

const location = (given: any) => ({ tab: given?.tabId, index: given?.index });

function change(doc: Document, request: any, at: number) {
  const [kind] = Object.keys(request);
  const body = request[kind];
  try {
    switch (kind) {
      case "insertText": {
        const where = body.endOfSegmentLocation ? { tab: body.endOfSegmentLocation.tabId, index: undefined } : location(body.location);
        const tab = tabFor(doc, where.tab);
        insertText(doc, tab, where.index ?? total(tab) - 1, body.text ?? "");
        return {};
      }
      case "deleteContentRange":
        deleteRange(tabFor(doc, body.range?.tabId), body.range?.startIndex, body.range?.endIndex);
        return {};
      case "updateTextStyle":
        updateTextStyle(tabFor(doc, body.range?.tabId), body.range, body.textStyle ?? {}, body.fields ?? "");
        return {};
      case "updateParagraphStyle":
        updateParagraphStyle(tabFor(doc, body.range?.tabId), body.range, body.paragraphStyle ?? {}, body.fields ?? "");
        return {};
      case "createParagraphBullets":
        createBullets(tabFor(doc, body.range?.tabId), body.range, body.bulletPreset);
        return {};
      case "deleteParagraphBullets":
        deleteBullets(tabFor(doc, body.range?.tabId), body.range);
        return {};
      case "replaceAllText":
        return replaceAll(doc, body);
      case "addDocumentTab": {
        const properties = body.tabProperties ?? {};
        if (properties.parentTabId) tabFor(doc, properties.parentTabId);
        const tab = tabOf(properties.title ?? "Untitled tab", `t.${id()}`, properties.parentTabId);
        doc.tabs.push(tab);
        return { addDocumentTab: { tabProperties: tabProperties(doc, tab) } };
      }
      default:
        throw new Invalid(`Unsupported request ${kind}: this emulator takes insertText, deleteContentRange, updateTextStyle, updateParagraphStyle, createParagraphBullets, deleteParagraphBullets, replaceAllText and addDocumentTab.`);
    }
  } catch (error) {
    if (error instanceof Invalid) throw new Invalid(`Invalid requests[${at}].${kind}: ${error.message}`);
    throw error;
  }
}

// Docs' own shapes.
function tabProperties(doc: Document, tab: Tab) {
  const siblings = doc.tabs.filter((it) => it.parent === tab.parent);
  const depth = (it: Tab): number => (it.parent ? 1 + depth(doc.tabs.find((p) => p.id === it.parent)!) : 0);
  return { tabId: tab.id, title: tab.title, index: siblings.indexOf(tab), ...(tab.parent ? { parentTabId: tab.parent } : {}), ...(depth(tab) ? { nestingLevel: depth(tab) } : {}) };
}

function render(tab: Tab) {
  const at = starts(tab);
  const content: any[] = [{ endIndex: 1, sectionBreak: { sectionStyle: { columnSeparatorStyle: "NONE", contentDirection: "LEFT_TO_RIGHT", sectionType: "CONTINUOUS" } } }];
  tab.paragraphs.forEach((paragraph, i) => {
    const elements: any[] = [];
    let from = 0;
    for (let k = 1; k <= paragraph.text.length; k++) {
      if (k < paragraph.text.length && JSON.stringify(paragraph.styles[k]) === JSON.stringify(paragraph.styles[from])) continue;
      elements.push({ startIndex: at[i] + from, endIndex: at[i] + k, textRun: { content: paragraph.text.slice(from, k), textStyle: paragraph.styles[from] } });
      from = k;
    }
    content.push({
      startIndex: at[i],
      endIndex: at[i] + paragraph.text.length,
      paragraph: { elements, paragraphStyle: { namedStyleType: "NORMAL_TEXT", direction: "LEFT_TO_RIGHT", ...paragraph.style }, ...(paragraph.bullet ? { bullet: { ...paragraph.bullet, textStyle: {} } } : {}) },
    });
  });
  return { body: { content }, lists: tab.lists, documentStyle: {}, namedStyles: { styles: [] } };
}

function resource(doc: Document, tabs: boolean) {
  const base = { documentId: doc.id, title: doc.title, revisionId: `r${doc.revision}`, suggestionsViewMode: "SUGGESTIONS_INLINE" };
  if (!tabs) return { ...base, ...render(doc.tabs[0]) };
  const nest = (parent?: string): any[] =>
    doc.tabs.filter((tab) => tab.parent === parent).map((tab) => ({ tabProperties: tabProperties(doc, tab), childTabs: nest(tab.id), documentTab: render(tab) }));
  return { ...base, tabs: nest() };
}

export default function docs({ app, state, who, error, drive }: Context) {
  const store = state.docs as Record<string, Document>;

  // `/v1/documents/<id>` and `/v1/documents/<id>:batchUpdate`: the router would take the colon for a parameter.
  const named = (c: any) => {
    const [, rest] = new URL(c.req.url).pathname.split("/v1/documents/");
    const [document, action] = decodeURIComponent(rest ?? "").split(/:(?=[a-zA-Z]+$)/);
    return { document, action };
  };
  const find = async (c: any, document: string) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = store[document];
    if (!found) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    if (found.owner !== user) return c.json(error(403, "PERMISSION_DENIED", "The caller does not have permission"), 403);
    return found;
  };

  app.post("/v1/documents", async (c) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const body = await c.req.json().catch(() => ({}));
    const title = body.title ?? "Untitled document";
    const made = await drive(c, title, "application/vnd.google-apps.document");
    const doc: Document = { id: made, owner: user, title, revision: 1, tabs: [tabOf("Tab 1", "t.0")] };
    store[doc.id] = doc;
    return c.json(resource(doc, true));
  });

  app.get("/v1/documents/*", async (c) => {
    const found = await find(c, named(c).document);
    if (found instanceof Response) return found;
    return c.json(resource(found, c.req.query("includeTabsContent") === "true"));
  });

  app.post("/v1/documents/*", async (c) => {
    const { document, action } = named(c);
    if (action !== "batchUpdate") return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    const found = await find(c, document);
    if (found instanceof Response) return found;
    const { requests } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(requests)) return c.json(error(400, "INVALID_ARGUMENT", "Invalid JSON payload: requests must be a list."), 400);
    const next = structuredClone(found);
    try {
      const replies = requests.map((request, at) => change(next, request, at));
      next.revision++;
      store[document] = next;
      return c.json({ documentId: document, replies, writeControl: { requiredRevisionId: `r${next.revision}` } });
    } catch (failed) {
      if (failed instanceof Invalid) return c.json(error(400, "INVALID_ARGUMENT", failed.message), 400);
      throw failed;
    }
  });
}
