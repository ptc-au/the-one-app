// Google Slides: the person's own presentations, through Slides' API (v1), read as markdown (each slide's title, body
// and speaker notes). Every call goes through `env.FETCH` with the `google-account` Vault item.
import { defineApp, onHook, query, type Env } from "one";
import { account, driveId, googleJson, segment } from "../../../google-account/v8/server/google.ts";

const API = "https://slides.googleapis.com/v1/";
const FIELDS = "presentationId,title,slides(pageElements,slideProperties)";
const TITLES = new Set(["TITLE", "CENTERED_TITLE"]);
const ORDERED = /DECIMAL|ALPHA|ROMAN|ZERO/;

export const app = defineApp({
  name: "google-slides",
  title: "Google Slides",
  subtitle: "Your Google Slides",
  about: "Your AI reads your presentations: each slide's text and speaker notes.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your presentations" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/presentations.readonly"],
});

type ListDef = { readonly listProperties?: { readonly nestingLevels?: readonly { readonly glyphType?: string }[] } };
type TextContent = {
  readonly textElements?: readonly {
    readonly paragraphMarker?: { readonly bullet?: { readonly listId?: string; readonly nestingLevel?: number } };
    readonly textRun?: { readonly content?: string };
    readonly autoText?: { readonly content?: string };
  }[];
  readonly lists?: Readonly<Record<string, ListDef>>;
};
type PageElement = {
  readonly objectId?: string;
  readonly elementGroup?: { readonly children?: readonly PageElement[] };
  readonly shape?: { readonly placeholder?: { readonly type?: string }; readonly text?: TextContent };
  readonly table?: { readonly tableRows?: readonly { readonly tableCells?: readonly { readonly text?: TextContent }[] }[] };
};
type Slide = {
  readonly pageElements?: readonly PageElement[];
  readonly slideProperties?: {
    readonly notesPage?: {
      readonly notesProperties?: { readonly speakerNotesObjectId?: string };
      readonly pageElements?: readonly PageElement[];
    };
  };
};
type Presentation = { readonly presentationId: string; readonly title: string; readonly slides?: readonly Slide[] };

function flatten(elements: readonly PageElement[] | undefined): PageElement[] {
  return (elements ?? []).flatMap((el) => (el.elementGroup ? flatten(el.elementGroup.children) : [el]));
}

function paragraphs(text: TextContent | undefined): string[] {
  if (!text) return [];
  const items: { mark: string; text: string }[] = [];
  let counters = new Map<string, number>();
  const append = (content: string) => {
    const cleaned = content.replace(/\n$/, "").replaceAll("\v", "\n");
    if (items.length === 0) items.push({ mark: "", text: cleaned });
    else items[items.length - 1]!.text += cleaned;
  };
  for (const el of text.textElements ?? []) {
    if (el.paragraphMarker) {
      const b = el.paragraphMarker.bullet;
      if (b?.listId) {
        const level = b.nestingLevel ?? 0;
        const glyph = text.lists?.[b.listId]?.listProperties?.nestingLevels?.[level]?.glyphType ?? "";
        const key = `${b.listId}:${level}`;
        const count = (counters.get(key) ?? 0) + 1;
        counters.set(key, count);
        const mark = ORDERED.test(glyph) ? `${count}.` : "-";
        items.push({ mark: `${"  ".repeat(level)}${mark} `, text: "" });
      } else {
        counters = new Map();
        items.push({ mark: "", text: "" });
      }
    } else if (el.textRun) {
      append(el.textRun.content ?? "");
    } else if (el.autoText) {
      append(el.autoText.content ?? "");
    }
  }
  return items.map(({ mark, text: body }) => mark + body.trimEnd()).filter(Boolean);
}

function elementLines(el: PageElement): string[] {
  if (el.shape?.text) return paragraphs(el.shape.text);
  if (el.table) {
    const rows = (el.table.tableRows ?? []).map((row) =>
      (row.tableCells ?? []).map((cell) =>
        paragraphs(cell.text)
          .map((l) => l.trim())
          .filter(Boolean)
          .join("<br>")
          .replaceAll("|", "\\|"),
      ),
    );
    if (rows.length === 0) return [];
    const [head, ...rest] = rows;
    return [
      `| ${head!.join(" | ")} |`,
      `| ${head!.map(() => "---").join(" | ")} |`,
      ...rest.map((r) => `| ${r.join(" | ")} |`),
    ];
  }
  return [];
}

function renderSlide(slide: Slide, number: number): string {
  const all = flatten(slide.pageElements);
  const titles = all.filter((el) => TITLES.has(el.shape?.placeholder?.type ?? ""));
  const rest = all.filter((el) => !TITLES.has(el.shape?.placeholder?.type ?? ""));
  const title = titles.flatMap(elementLines).join(" ").trim();
  const heading = title ? `## Slide ${number}: ${title}` : `## Slide ${number}`;
  const body = rest.flatMap(elementLines).join("\n").trim();
  const notesPage = slide.slideProperties?.notesPage;
  const notesId = notesPage?.notesProperties?.speakerNotesObjectId;
  const notes = notesId
    ? flatten(notesPage?.pageElements)
        .filter((el) => el.objectId === notesId)
        .flatMap(elementLines)
        .join("\n")
        .trim()
    : "";
  return [heading, body, notes ? `Speaker notes:\n${notes}` : ""].filter(Boolean).join("\n\n");
}

export const read = query({
  description: "A presentation (Slides' presentations.get): its title, address and, slide by slide in order, each one's title, text (text boxes, tables, grouped shapes) and speaker notes, as markdown.",
  args: {
    type: "object",
    properties: {
      account,
      presentationId: {
        type: "string",
        description: "The presentation's id, or its address, like https://docs.google.com/presentation/d/1AbC.../edit. google-drive_files_list finds presentations (q mimeType = 'application/vnd.google-apps.presentation' and name contains '...')",
      },
    },
    required: ["presentationId"],
  },
  returns: {
    type: "object",
    properties: {
      id: { type: "string", description: "The presentation's id" },
      title: { type: "string" },
      url: { type: "string", description: "Its address" },
      slides: { type: "integer", description: "How many slides it has" },
      text: { type: "string", description: "Each slide's title, text and speaker notes, as markdown" },
    },
    required: ["id", "title", "url", "slides", "text"],
  },
  async handler(args, env: Env<"FETCH">) {
    const id = driveId(args.presentationId, "presentationId", "presentation");
    const pres = await googleJson<Presentation>(env, "Google Slides", args.account, "GET", `${API}presentations/${segment(id)}`, {
      query: { fields: FIELDS },
      missing: `No presentation ${id}: give its id or its address (docs.google.com/presentation/d/...). google-drive_files_list finds presentations.`,
    });
    const slides = pres.slides ?? [];
    return {
      id: pres.presentationId,
      title: pres.title,
      url: `https://docs.google.com/presentation/d/${pres.presentationId}/edit`,
      slides: slides.length,
      text: slides.map((s, i) => renderSlide(s, i + 1)).join("\n\n"),
    };
  },
});
