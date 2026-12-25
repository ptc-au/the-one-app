/// <reference path="../plugin-api.d.ts" />

// The config keys that change how the browser runs.
const SETTINGS = ["extensions", "one_password", "sync_cookies"];
const ONE_PASSWORD_HOST = "com.1password.1password";

function checkUrl(text: string): string {
  if (!URL.canParse(text)) throw new Error(`"${text}" isn't a web address. Use one like https://example.com.`);
  const url = new URL(text);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only https:// and http:// pages can be opened.");
  return url.href;
}

const TAB = { tab: { type: "string", description: "A tab id from tabs_list or tabs_open." } };
const LIMIT = { limit: { type: "integer", minimum: 1, maximum: 500 } };

export default {
  id: "browser",
  setup(ctx) {
    // Someone allowed to drive one profile must not reach a tab signed in as another.
    async function ownTab(profile: Thing, id: string) {
      const tab = (await ctx.browser.tabs()).find((candidate) => candidate.id === id);
      if (!tab || tab.profile_id !== profile.id) throw new Error(`${profile.title} has no tab ${id}.`);
      return tab;
    }

    function driveTool(name: string, description: string, properties: JsonSchema, required: string[], act: (input: Json) => Promise<Json>): Tool {
      return {
        name,
        description,
        permission: "drive",
        input_schema: { type: "object", properties: { ...TAB, ...properties }, required: ["tab", ...required] },
        async handler(input, { call: { thing } }) {
          await ownTab(thing, input.tab);
          return (await act(input)) ?? { ok: true };
        },
      };
    }

    async function applySettings(profile: Thing) {
      await ctx.browser.configure(profile.id, {
        extensions: profile.config.extensions ?? [],
        native_messaging: profile.config.one_password ? [ONE_PASSWORD_HOST] : [],
        sync_cookies: profile.config.sync_cookies === true,
      });
    }

    ctx.event.on("thing.created", async ({ thing_id, type_id }) => {
      if (type_id === "browser-profile") await applySettings((await ctx.thing.get(thing_id))!);
    });
    ctx.event.on("thing.updated", async ({ thing_id, type_id, changed }) => {
      if (type_id === "browser-profile" && SETTINGS.some((key) => changed.includes(key))) await applySettings((await ctx.thing.get(thing_id))!);
    });

    ctx.surface.register({
      id: "browser",
      title: "Browser",
      icon: "globe",
      placement: "tab",
      view: "web",
      opens: {
        schemes: ["https", "http"],
        // Uses the closest profile: the one in this workspace, or else in the nearest one above it.
        async handler({ url }, { call: { thing } }) {
          const address = checkUrl(url);
          for (const place of (await ctx.thing.path(thing.id)).toReversed()) {
            const [profile] = await ctx.thing.list({ type_id: "browser-profile", parent_id: place.id });
            if (profile) return ctx.browser.open({ profile_id: profile.id, url: address, focus: true });
          }
          throw new Error("There's no browser profile here yet. Add one first.");
        },
      },
    });

    ctx.thing.register({
      type_id: "browser-profile",
      title: "Browser Profile",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "browse", title: "Browse with it", role: "editor" },
        { permission: "drive", title: "Let agents use its tabs", role: "editor" },
        { permission: "manage", title: "Change its settings", role: "admin" },
      ],
      config_schema: {
        type: "object",
        properties: {
          extensions: { type: "array", items: { type: "string" } },
          one_password: { type: "boolean", title: "Connect to the 1Password app" },
          sync_cookies: { type: "boolean", title: "Stay signed in on all your devices" },
        },
      },
      tools: [
        {
          name: "tabs_list",
          description: "List this profile's open tabs.",
          permission: "drive",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            return (await ctx.browser.tabs()).filter((tab) => tab.profile_id === thing.id);
          },
        },
        {
          name: "tabs_open",
          description: "Open a page in a new tab, signed in as this profile.",
          permission: "drive",
          input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          handler: ({ url }, { call: { thing } }) => ctx.browser.open({ profile_id: thing.id, url: checkUrl(url), focus: false }),
        },
        driveTool("tabs_close", "Close a tab.", {}, [], ({ tab }) => ctx.browser.close(tab)),
        driveTool("navigate", "Go to another page in a tab.", { url: { type: "string" } }, ["url"], ({ tab, url }) =>
          ctx.browser.navigate(tab, checkUrl(url))),
        driveTool("snapshot", "Read a page as text. Each element has a ref to use with click and fill.", {}, [], ({ tab }) =>
          ctx.browser.snapshot(tab)),
        driveTool("click", "Click an element.", { ref: { type: "string" } }, ["ref"], ({ tab, ref }) => ctx.browser.click(tab, ref)),
        driveTool("fill", "Replace the text in a field.", { ref: { type: "string" }, text: { type: "string" } }, ["ref", "text"],
          ({ tab, ref, text }) => ctx.browser.fill(tab, ref, text)),
        driveTool("screenshot", "Take a picture of a tab.", {}, [], ({ tab }) => ctx.browser.screenshot(tab)),
        driveTool("console", "Read a tab's latest console messages.", LIMIT, [], ({ tab, limit }) => ctx.browser.console(tab, limit ?? 100)),
        driveTool("network", "List a tab's latest requests.", LIMIT, [], ({ tab, limit }) => ctx.browser.network(tab, limit ?? 100)),
      ],
      methods: {
        open: {
          permission: "browse",
          handler: ({ url }, { call: { thing } }) => ctx.browser.open({ profile_id: thing.id, url: checkUrl(url), focus: true }),
        },
        sync_cookies: {
          permission: "manage",
          handler(_input, { call: { thing } }) {
            if (!thing.config.sync_cookies) throw new Error(`Cookie sync is off for ${thing.title}.`);
            return ctx.browser.sync_cookies(thing.id);
          },
        },
      },
    });
  },
} satisfies OnePlugin;
