// Google Slides (API v1): `presentations.create`, `presentations.get` and `presentations.batchUpdate` with createSlide,
// createShape, insertText, replaceAllText and deleteObject, which is enough to make a presentation and read it with
// google-slides. A slide has the placeholders its layout names, text boxes, and a notes page whose one shape is its
// speaker notes. Text is a string that ends with a newline, as Slides keeps it. Not here: masters, themes, images, tables.
import type { Context } from "./google-workspace.ts";

type Shape = { objectId: string; placeholder?: { type: string; index?: number }; text: string };
type Slide = { objectId: string; layout: string; shapes: Shape[]; notes: Shape; notesPage: string };
export type Presentation = { id: string; owner: string; title: string; slides: Slide[] };

const LAYOUTS: Record<string, string[]> = {
  BLANK: [],
  TITLE: ["CENTERED_TITLE", "SUBTITLE"],
  TITLE_AND_BODY: ["TITLE", "BODY"],
  TITLE_AND_TWO_COLUMNS: ["TITLE", "BODY", "BODY"],
  TITLE_ONLY: ["TITLE"],
  SECTION_HEADER: ["TITLE", "SUBTITLE"],
  SECTION_TITLE_AND_DESCRIPTION: ["TITLE", "SUBTITLE"],
  ONE_COLUMN_TEXT: ["TITLE", "BODY"],
  MAIN_POINT: ["TITLE"],
  BIG_NUMBER: ["TITLE", "BODY"],
};

class Invalid extends Error {}

const id = () => "g" + Array.from({ length: 12 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");

function slide(layout: string, objectId = id(), mapping: Record<string, string> = {}): Slide {
  const types = LAYOUTS[layout];
  if (!types) throw new Invalid(`Unsupported predefinedLayout ${layout}.`);
  const seen: Record<string, number> = {};
  const shapes = types.map((type) => {
    const index = (seen[type] = (seen[type] ?? -1) + 1);
    return { objectId: mapping[`${type}:${index}`] ?? id(), placeholder: { type, index }, text: "\n" };
  });
  return { objectId, layout, shapes, notes: { objectId: id(), placeholder: { type: "BODY" }, text: "\n" }, notesPage: id() };
}

// Every shape a slide holds, its speaker notes too: where an insertText or a replaceAllText can reach.
const every = (it: Presentation) => it.slides.flatMap((s) => [...s.shapes, s.notes]);

function textOf(shape: Shape) {
  const elements: any[] = [];
  let from = 0;
  for (let i = 0; i < shape.text.length; i++) {
    if (shape.text[i] !== "\n") continue;
    elements.push({ startIndex: from || undefined, endIndex: i + 1, paragraphMarker: { style: {} } }, { startIndex: from || undefined, endIndex: i + 1, textRun: { content: shape.text.slice(from, i + 1), style: {} } });
    from = i + 1;
  }
  return { textElements: elements };
}

const element = (shape: Shape) => ({
  objectId: shape.objectId,
  size: { width: { magnitude: 3000000, unit: "EMU" }, height: { magnitude: 3000000, unit: "EMU" } },
  transform: { scaleX: 1, scaleY: 1, unit: "EMU" },
  shape: { shapeType: "TEXT_BOX", ...(shape.placeholder ? { placeholder: shape.placeholder } : {}), text: textOf(shape) },
});

function resource(it: Presentation) {
  return {
    presentationId: it.id,
    pageSize: { width: { magnitude: 9144000, unit: "EMU" }, height: { magnitude: 5143500, unit: "EMU" } },
    title: it.title,
    locale: "en",
    revisionId: "1",
    slides: it.slides.map((s) => ({
      objectId: s.objectId,
      pageElements: s.shapes.map(element),
      slideProperties: {
        layoutObjectId: "layout_" + s.layout.toLowerCase(),
        masterObjectId: "master",
        notesPage: { objectId: s.notesPage, pageType: "NOTES", pageElements: [element(s.notes)], notesProperties: { speakerNotesObjectId: s.notes.objectId } },
      },
    })),
  };
}

function change(it: Presentation, request: any, at: number) {
  const [kind] = Object.keys(request);
  const body = request[kind];
  try {
    switch (kind) {
      case "createSlide": {
        const mapping = Object.fromEntries((body.placeholderIdMappings ?? []).map((m: any) => [`${m.layoutPlaceholder.type}:${m.layoutPlaceholder.index ?? 0}`, m.objectId]));
        const made = slide(body.slideLayoutReference?.predefinedLayout ?? "BLANK", body.objectId, mapping);
        it.slides.splice(Math.min(body.insertionIndex ?? it.slides.length, it.slides.length), 0, made);
        return { createSlide: { objectId: made.objectId } };
      }
      case "createShape": {
        const page = it.slides.find((s) => s.objectId === body.elementProperties?.pageObjectId);
        if (!page) throw new Invalid(`The page ${body.elementProperties?.pageObjectId} was not found.`);
        const shape: Shape = { objectId: body.objectId ?? id(), text: "\n" };
        page.shapes.push(shape);
        return { createShape: { objectId: shape.objectId } };
      }
      case "insertText": {
        const shape = every(it).find((s) => s.objectId === body.objectId);
        if (!shape) throw new Invalid(`The object (${body.objectId}) could not be found.`);
        const index = body.insertionIndex ?? 0;
        if (index < 0 || index >= shape.text.length) throw new Invalid(`Index ${index} must be less than the end index of the text, ${shape.text.length}.`);
        shape.text = shape.text.slice(0, index) + (body.text ?? "") + shape.text.slice(index);
        return {};
      }
      case "replaceAllText": {
        const { text, matchCase } = body.containsText ?? {};
        if (!text) throw new Invalid("containsText.text must not be empty.");
        const find = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), matchCase ? "g" : "gi");
        let count = 0;
        const only = body.pageObjectIds as string[] | undefined;
        for (const s of it.slides.filter((s) => !only || only.includes(s.objectId)))
          for (const shape of [...s.shapes, s.notes]) {
            const found = shape.text.match(find)?.length ?? 0;
            count += found;
            if (found) shape.text = shape.text.replace(find, () => body.replaceText ?? "");
          }
        return { replaceAllText: { occurrencesChanged: count } };
      }
      case "deleteObject": {
        const gone = it.slides.findIndex((s) => s.objectId === body.objectId);
        if (gone >= 0) it.slides.splice(gone, 1);
        else {
          const holder = it.slides.find((s) => s.shapes.some((shape) => shape.objectId === body.objectId));
          if (!holder) throw new Invalid(`The object (${body.objectId}) could not be found.`);
          holder.shapes = holder.shapes.filter((shape) => shape.objectId !== body.objectId);
        }
        return {};
      }
      default:
        throw new Invalid(`Unsupported request ${kind}: this emulator takes createSlide, createShape, insertText, replaceAllText and deleteObject.`);
    }
  } catch (error) {
    if (error instanceof Invalid) throw new Invalid(`Invalid requests[${at}].${kind}: ${error.message}`);
    throw error;
  }
}

export default function slides({ app, state, who, error, drive }: Context) {
  const store = state.slides as Record<string, Presentation>;

  const named = (c: any) => {
    const [, rest] = new URL(c.req.url).pathname.split("/v1/presentations/");
    const [presentation, action] = decodeURIComponent(rest ?? "").split(/:(?=[a-zA-Z]+$)/);
    return { presentation, action };
  };
  const find = async (c: any, presentation: string) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = store[presentation];
    if (!found) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    if (found.owner !== user) return c.json(error(403, "PERMISSION_DENIED", "The caller does not have permission"), 403);
    return found;
  };

  app.post("/v1/presentations", async (c) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const body = await c.req.json().catch(() => ({}));
    const title = body.title ?? "Untitled presentation";
    const made = await drive(c, title, "application/vnd.google-apps.presentation");
    store[made] = { id: made, owner: user, title, slides: [slide("TITLE")] };
    return c.json(resource(store[made]));
  });

  app.get("/v1/presentations/*", async (c) => {
    const found = await find(c, named(c).presentation);
    if (found instanceof Response) return found;
    return c.json(resource(found));
  });

  app.post("/v1/presentations/*", async (c) => {
    const { presentation, action } = named(c);
    if (action !== "batchUpdate") return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    const found = await find(c, presentation);
    if (found instanceof Response) return found;
    const { requests } = await c.req.json().catch(() => ({}));
    if (!Array.isArray(requests)) return c.json(error(400, "INVALID_ARGUMENT", "Invalid JSON payload: requests must be a list."), 400);
    const next = structuredClone(found);
    try {
      const replies = requests.map((request, at) => change(next, request, at));
      store[presentation] = next;
      return c.json({ presentationId: presentation, replies });
    } catch (failed) {
      if (failed instanceof Invalid) return c.json(error(400, "INVALID_ARGUMENT", failed.message), 400);
      throw failed;
    }
  });
}
