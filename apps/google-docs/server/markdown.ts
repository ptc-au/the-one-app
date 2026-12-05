// Markdown as Google Docs `batchUpdate` requests for an empty document or tab: one `insertText`, then paragraph
// styles, text styles, and `createParagraphBullets` in reverse order (so stripped leading tabs never shift earlier
// indexes). JavaScript string `.length` counts UTF-16 code units, matching Docs' index units directly.

const CODE_FONT = "Courier New";
const RESET = "bold,italic,strikethrough,underline,link,weightedFontFamily";

type InlineStyle = { readonly bold?: true; readonly italic?: true; readonly strikethrough?: true; readonly code?: true; readonly link?: string };
type Run = readonly [text: string, style: InlineStyle];
type Paragraph = { readonly runs: readonly Run[]; readonly style: Record<string, unknown>; readonly list?: readonly [number, boolean] };
type Placed = Paragraph & { readonly text: string; readonly start: number };

const pt = (magnitude: number) => ({ magnitude, unit: "PT" });
const at = (index: number, tab: string | null) => (tab ? { index, tabId: tab } : { index });
const range = (startIndex: number, endIndex: number, tab: string | null) => (tab ? { startIndex, endIndex, tabId: tab } : { startIndex, endIndex });
const border = (width: number, padding: number) => ({
  color: { color: { rgbColor: { red: 0.7, green: 0.7, blue: 0.7 } } },
  width: pt(width),
  padding: pt(padding),
  dashStyle: "SOLID",
});

function normal(quoted: boolean): Record<string, unknown> {
  const base = { namedStyleType: "NORMAL_TEXT", spaceBelow: pt(8), indentStart: pt(0), indentFirstLine: pt(0) };
  return quoted ? { ...base, indentStart: pt(36), indentFirstLine: pt(36), borderLeft: border(3, 8) } : base;
}

/** The `batchUpdate` requests that write `markdown` at the start of `tab` (or the first tab if `null`). */
export function requests(markdown: string, tab: string | null): Record<string, unknown>[] {
  const blocks = parseBlocks(markdown.replace(/\r\n?/g, "\n"), false, { nextList: 1 });
  if (blocks.length === 0) return [];
  let cursor = 1;
  const placed: Placed[] = blocks.map((p) => {
    const text = p.runs.map(([t]) => t).join("");
    const start = cursor;
    cursor += text.length + 1;
    return { ...p, text, start };
  });
  const all = range(1, cursor, tab);
  return [
    { insertText: { text: placed.map((p) => p.text).join("\n"), location: at(1, tab) } },
    { updateTextStyle: { range: all, textStyle: {}, fields: RESET } },
    { deleteParagraphBullets: { range: all } },
    ...paragraphStyles(placed, tab),
    ...textStyles(placed, tab),
    ...bullets(placed, tab),
  ];
}

function parseBlocks(source: string, quoted: boolean, state: { nextList: number }): Paragraph[] {
  const lines = source.split("\n");
  const out: Paragraph[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }

    const fence = /^(`{3,}|~{3,})/.exec(line.trimStart());
    if (fence) {
      const close = new RegExp(`^\\s*${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      const codeLines: string[] = [];
      for (i++; i < lines.length && !close.test(lines[i]!); i++) codeLines.push(lines[i]!);
      if (i < lines.length) i++;
      const grey = { color: { rgbColor: { red: 0.95, green: 0.95, blue: 0.95 } } };
      codeLines.forEach((l, idx) =>
        out.push({
          runs: [[l, { code: true }]],
          style: { namedStyleType: "NORMAL_TEXT", spaceBelow: pt(idx === codeLines.length - 1 ? 8 : 0), shading: { backgroundColor: grey } },
        }),
      );
      continue;
    }

    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      out.push({ runs: [], style: { ...normal(false), borderBottom: border(1, 1) } });
      i++;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
    if (heading) {
      out.push({ runs: parseInline(heading[2]!, {}), style: { namedStyleType: `HEADING_${heading[1]!.length}` } });
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) inner.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      out.push(...parseBlocks(inner.join("\n"), true, state));
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1]!)) {
      const splitRow = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const pushRow = (cells: string[], style: InlineStyle) => {
        const runs: Run[] = [];
        cells.forEach((cell, idx) => { if (idx > 0) runs.push([" | ", {}]); runs.push(...parseInline(cell, style)); });
        out.push({ runs, style: { ...normal(false), spaceBelow: pt(0) } });
      };
      pushRow(splitRow(line), { bold: true });
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim(); i++) pushRow(splitRow(lines[i]!), {});
      continue;
    }

    if (/^(\s*)(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const listId = state.nextList++;
      const indents: number[] = [];
      for (; i < lines.length; i++) {
        // Blank lines between items keep it one list (else a numbered one starts again at 1); an indented line that
        // starts no item goes on the item before it.
        let next = i;
        while (next < lines.length && !lines[next]!.trim()) next++;
        const m = /^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(lines[next] ?? "");
        if (!m) {
          if (next > i || !/^\s+\S/.test(lines[i] ?? "")) break;
          const item = out[out.length - 1]!;
          out[out.length - 1] = { ...item, runs: [...item.runs, [" ", {}], ...parseInline(lines[i]!.trim(), {})] };
          continue;
        }
        i = next;
        const indent = m[1]!.replace(/\t/g, "  ").length;
        while (indents.length > 0 && indents[indents.length - 1]! > indent) indents.pop();
        if (indents.length === 0 || indents[indents.length - 1]! < indent) indents.push(indent);
        out.push({
          runs: [["\t".repeat(indents.length - 1), {}], ...parseInline(m[4]!, {})],
          style: { namedStyleType: "NORMAL_TEXT", spaceBelow: pt(2) },
          list: [listId, m[3] !== undefined],
        });
      }
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|(`{3,}|~{3,})|\s*>|\s*(?:[-*_]\s*){3,}$|\s*(?:[-*+]|\d+[.)])\s+)/.test(lines[i]!)) {
      para.push(lines[i++]!);
    }
    const joined = para.map((l, idx) => (idx < para.length - 1 && / {2}$/.test(l) ? `${l.trimEnd()}\v` : l.trim())).join(" ").replace(/\v /g, "\v");
    out.push({ runs: parseInline(joined, {}), style: normal(quoted) });
  }
  return out;
}

function parseInline(text: string, style: InlineStyle): Run[] {
  const runs: Run[] = [];
  let plain = "";
  const flush = () => { if (plain) { runs.push([plain, style]); plain = ""; } };
  for (let i = 0; i < text.length; ) {
    const rest = text.slice(i);
    const code = /^`([^`]+)`/.exec(rest);
    if (code) { flush(); runs.push([code[1]!, { ...style, code: true }]); i += code[0].length; continue; }
    const img = /^!\[([^\]]*)\]\(\s*[^)\s]+(?:\s+"[^"]*")?\s*\)/.exec(rest);
    if (img) { flush(); if (img[1]) runs.push([img[1], style]); i += img[0].length; continue; }
    const link = /^\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/.exec(rest);
    if (link) { flush(); runs.push(...parseInline(link[1]!, { ...style, link: link[2]! })); i += link[0].length; continue; }
    // As CommonMark has it: an opening * or _ is followed by a word, not a space, and an _ inside a word (snake_case) is just an _.
    const intraword = /\w/.test(text[i - 1] ?? "");
    const bold = /^\*\*(?!\s)([\s\S]+?)(?<!\s)\*\*/.exec(rest) ?? (intraword ? null : /^__(?!\s)([\s\S]+?)(?<!\s)__(?!\w)/.exec(rest));
    if (bold) { flush(); runs.push(...parseInline(bold[1]!, { ...style, bold: true })); i += bold[0].length; continue; }
    const strike = /^~~([\s\S]+?)~~/.exec(rest);
    if (strike) { flush(); runs.push(...parseInline(strike[1]!, { ...style, strikethrough: true })); i += strike[0].length; continue; }
    const italic = /^\*(?![\s*])([^*]+?)(?<!\s)\*/.exec(rest) ?? (intraword ? null : /^_(?![\s_])([^_]+?)(?<!\s)_(?!\w)/.exec(rest));
    if (italic) { flush(); runs.push(...parseInline(italic[1]!, { ...style, italic: true })); i += italic[0].length; continue; }
    plain += text[i++]!;
  }
  flush();
  return runs;
}

function paragraphStyles(paragraphs: readonly Placed[], tab: string | null): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < paragraphs.length; ) {
    const first = paragraphs[i]!;
    const key = JSON.stringify(first.style);
    let end = i;
    while (end + 1 < paragraphs.length && JSON.stringify(paragraphs[end + 1]!.style) === key) end++;
    const last = paragraphs[end]!;
    out.push({
      updateParagraphStyle: {
        range: range(first.start, last.start + last.text.length + 1, tab),
        paragraphStyle: first.style,
        fields: Object.keys(first.style).sort().join(","),
      },
    });
    i = end + 1;
  }
  return out;
}

function textStyles(paragraphs: readonly Placed[], tab: string | null): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const p of paragraphs) {
    let offset = p.start;
    for (const [text, style] of p.runs) {
      const end = offset + text.length;
      if (Object.keys(style).length > 0 && text.trim()) {
        const textStyle: Record<string, unknown> = {};
        const fields: string[] = [];
        if (style.bold) { textStyle.bold = true; fields.push("bold"); }
        if (style.italic) { textStyle.italic = true; fields.push("italic"); }
        if (style.strikethrough) { textStyle.strikethrough = true; fields.push("strikethrough"); }
        if (style.code) { textStyle.weightedFontFamily = { fontFamily: CODE_FONT }; fields.push("weightedFontFamily"); }
        if (style.link) { textStyle.link = { url: style.link }; fields.push("link"); }
        out.push({ updateTextStyle: { range: range(offset, end, tab), textStyle, fields: fields.sort().join(",") } });
      }
      offset = end;
    }
  }
  return out;
}

function bullets(paragraphs: readonly Placed[], tab: string | null): Record<string, unknown>[] {
  const groups: Placed[][] = [];
  for (const p of paragraphs) {
    if (!p.list) continue;
    const prev = groups[groups.length - 1];
    if (prev && prev[0]!.list![0] === p.list[0] && prev[0]!.list![1] === p.list[1]) prev.push(p);
    else groups.push([p]);
  }
  return groups.reverse().map((items) => {
    const first = items[0]!;
    const last = items[items.length - 1]!;
    return {
      createParagraphBullets: {
        range: range(first.start, last.start + last.text.length + 1, tab),
        bulletPreset: first.list![1] ? "NUMBERED_DECIMAL_ALPHA_ROMAN" : "BULLET_DISC_CIRCLE_SQUARE",
      },
    };
  });
}
