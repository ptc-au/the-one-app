// The network's privacy page, `/privacy`, which anyone opens without signing in, as an outside service's consent screen
// (Google's OAuth) links to it. It says what the apps the network has say of the data they keep: each answers the hook
// `privacy.sections` (`core/runtime/skills/privacy/SKILL.md`), asked here as housekeeping, which sees the network's apps.
import MarkdownIt from "markdown-it";
import { hooksRun } from "../platform.ts";
import template from "./page.html";

/** What an app says: Markdown `text`, under `heading` (none is the page's opening), placed by `order`. */
interface Section {
  readonly app: string;
  readonly heading: string | null;
  readonly order: number;
  readonly text: string;
}

/** Markdown as an app writes it: raw HTML is left out, and so is a link that runs a script. */
const markdown = new MarkdownIt();

/** What the network's apps say, as they answer, in the order the page shows it. */
async function sections(env: Env): Promise<Section[]> {
  const answers = await hooksRun(env, "collect", "privacy.sections", {}, { app: "privacy", subject: "network", actor: null, caller: { kind: "housekeeping", permissions: [] } });
  const list: Section[] = [{ app: "vault", heading: "What's kept, and where", order: 3, text: "Accounts and passwords someone adds are kept in their Vault." }];
  for (const [app, answer] of Object.entries(answers as Record<string, unknown>)) {
    for (const entry of Array.isArray(answer) ? answer : answer == null ? [] : [answer]) {
      if (typeof entry?.text !== "string") continue;
      list.push({ app, heading: typeof entry.heading === "string" ? entry.heading : null, order: typeof entry.order === "number" ? entry.order : 0, text: entry.text });
    }
  }
  return list.sort((a, b) => a.order - b.order || a.app.localeCompare(b.app));
}

/** The page's words as HTML: each heading once, over what every app under it says; with no heading, the opening. */
function words(list: Section[]): string {
  return [...new Set(list.map((section) => section.heading))]
    .map((heading) => {
      const html = markdown.render(list.filter((section) => section.heading === heading).map((section) => section.text).join("\n\n"));
      return heading === null ? `<div class="lead">${html}</div>` : `<section><h2>${markdown.utils.escapeHtml(heading)}</h2>${html}</section>`;
    })
    .join("");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname !== "/privacy") return new Response("Not found", { status: 404 });
    try {
      const html = (template as string).replace("<!-- sections -->", words(await sections(env)));
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    } catch (error) {
      return new Response(`This network's privacy page isn't available now: ${(error as Error).message}`, { status: 503 });
    }
  },
};
