// Privacy: collects what each deployed app says of the data it keeps (`privacy.sections`) for the network's `/privacy`
// edge page, which calls `sections` as the holder of a link to the network.
import { defineApp, query, type Env, type JsonValue } from "one";

export const app = defineApp({
  name: "privacy",
  title: "Privacy",
  subtitle: "What your network keeps, and who answers for it",
  about:
    "The network's privacy page, which anyone can open at its address, /privacy, without signing in: who runs the network and what its apps keep, each said by the app that keeps it.",
  category: "Utilities",
  icon: "icon.svg",
  hooks: [
    {
      name: "sections",
      kind: "collect",
      untrusted: true,
      description:
        "What an app says of the data it keeps, on the network's privacy page. It's about nothing. An app answers " +
        "with a list, each a map: `text`, what it says, in Markdown; `heading`, the heading it's under, which " +
        "sections that use the same words share (none is the page's opening); and `order`, a number, lowest first. " +
        "SKILL.md says more.",
    },
  ],
});

interface Section {
  readonly app: string;
  readonly heading: string | null;
  readonly order: number;
  readonly text: string;
}

const isRecord = (v: JsonValue): v is Readonly<Record<string, JsonValue | undefined>> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export const sections = query({
  byLink: true,
  description:
    "What the apps the network has say of the data they keep (`privacy.sections`), in the order the page shows " +
    "them: each with its `text` in Markdown, the `heading` it's under, if it has one, and the `app` that says it.",
  args: { type: "object" },
  returns: {
    type: "object",
    required: ["sections"],
    properties: {
      sections: {
        type: "array",
        items: {
          type: "object",
          required: ["app", "heading", "order", "text"],
          properties: {
            app: { type: "string" },
            heading: { type: ["string", "null"] },
            order: { type: "integer" },
            text: { type: "string" },
          },
        },
      },
    },
  },
  async handler(_args, env: Env<"HOOKS">) {
    const parts = await env.HOOKS.collect("sections", {});
    const list: Section[] = [
      { app: "vault", heading: "What's kept, and where", order: 3, text: "Accounts and passwords someone adds are kept in their Vault." },
    ];
    for (const [appName, part] of Object.entries(parts)) {
      const entries = Array.isArray(part) ? part : part != null ? [part] : [];
      for (const entry of entries) {
        if (!isRecord(entry) || typeof entry.text !== "string") continue;
        list.push({
          app: appName,
          heading: typeof entry.heading === "string" ? entry.heading : null,
          order: typeof entry.order === "number" ? entry.order : 0,
          text: entry.text,
        });
      }
    }
    list.sort((a, b) => a.order - b.order || (a.app < b.app ? -1 : a.app > b.app ? 1 : 0));
    return { sections: list };
  },
});
