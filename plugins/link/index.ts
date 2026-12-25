/// <reference path="../plugin-api.d.ts" />

// Links open in a browser tab, so only web addresses are allowed. `javascript:` and `file:` are not.
function checkUrl(text: string): string {
  if (!URL.canParse(text)) throw new Error(`"${text}" isn't a web address. Use one like https://example.com.`);
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("A link must start with https:// or http://.");
  return url.href;
}

export default {
  id: "link",
  setup(ctx) {
    ctx.thing.register({
      type_id: "link",
      title: "Link",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "open", title: "Open", role: "viewer" },
        { permission: "edit", title: "Change", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: { url: { type: "string", pattern: "^https?://" }, icon: { type: "string" } },
        required: ["url"],
      },
      tools: [
        {
          name: "link_get",
          description: "Get a link's address.",
          permission: "open",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) => ({ title: thing.title, url: checkUrl(thing.config.url), icon: thing.config.icon ?? null }),
        },
        {
          name: "link_set",
          description: "Change a link's address, title or icon.",
          permission: "edit",
          input_schema: {
            type: "object",
            properties: { url: { type: "string" }, title: { type: "string" }, icon: { type: "string" } },
          },
          async handler({ url, title, icon }, { call: { thing } }) {
            const config: Record<string, string> = {};
            if (url !== undefined) config.url = checkUrl(url);
            if (icon !== undefined) config.icon = icon;
            const link = await ctx.thing.update(thing.id, { title: title ?? thing.title, config });
            return { title: link.title, url: link.config.url, icon: link.config.icon ?? null };
          },
        },
      ],
      methods: {
        // The shell gives `open_url` to whichever surface opens web addresses.
        open: { permission: "open", handler: (_input, { call: { thing } }) => ({ open_url: checkUrl(thing.config.url) }) },
      },
    });
  },
} satisfies OnePlugin;
