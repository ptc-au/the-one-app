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

const TAB = { tab: { type: "string", description: "A tab id from browser_tabs_list or browser_tabs_open." } };
const MAX_LINES = 500;
const LIMIT = { limit: { type: "integer", minimum: 1, maximum: MAX_LINES } };

const NOT_YET = "Doesn't work yet: Core can't reach a browser.";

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
        description: `${description} ${NOT_YET}`,
        permission: "drive",
        input_schema: { type: "object", properties: { ...TAB, ...properties }, required: ["tab", ...required] },
        async handler(input, { call: { thing } }) {
          await ownTab(thing, input.tab);
          return (await act(input)) ?? { ok: true };
        },
      };
    }

    async function applySettings(profile_id: string) {
      const profile = await ctx.thing.get(profile_id);
      if (!profile) return;
      try {
        await ctx.browser.configure(profile.id, {
          extensions: profile.config.extensions ?? [],
          native_messaging: profile.config.one_password ? [ONE_PASSWORD_HOST] : [],
          sync_cookies: profile.config.sync_cookies === true,
        });
        if (profile.config.last_error) await ctx.thing.update(profile.id, { config: { last_error: null } }).catch(() => {});
      } catch (error: any) {
        // Nobody waits for this, so it's kept on the profile where people can see it. That can fail too: a member may
        // make a profile, but not change it.
        const last_error = `The browser doesn't use these settings yet. ${error.message.split("\n")[0]}`;
        await ctx.thing.update(profile.id, { config: { last_error } }).catch(() => {});
      }
    }

    ctx.event.on("thing.created", async ({ thing_id, type_id }) => {
      if (type_id === "browser-profile") await applySettings(thing_id);
    });
    ctx.event.on("thing.updated", async ({ thing_id, type_id, changed }) => {
      if (type_id === "browser-profile" && SETTINGS.some((key) => changed.includes(key))) await applySettings(thing_id);
    });

    ctx.thing.register({
      type_id: "browser-profile",
      title: "Browser Profile",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "browse", title: "Browse with it", role: "editor" },
        { permission: "drive", title: "Let agents use its tabs", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          extensions: { type: "array", items: { type: "string" } },
          one_password: { type: "boolean", title: "Connect to the 1Password app" },
          sync_cookies: { type: "boolean", title: "Stay signed in on all your devices" },
          last_error: { type: "string", description: "Why the browser doesn't use these settings." },
        },
      },
      tools: [
        {
          name: "browser_tabs_list",
          description: `List this profile's open tabs. ${NOT_YET}`,
          permission: "drive",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            return (await ctx.browser.tabs()).filter((tab) => tab.profile_id === thing.id);
          },
        },
        {
          name: "browser_tabs_open",
          description: `Open a page in a new tab, signed in as this profile. ${NOT_YET}`,
          permission: "drive",
          input_schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
          handler: ({ url }, { call: { thing } }) => ctx.browser.open({ profile_id: thing.id, url: checkUrl(url), focus: false }),
        },
        driveTool("browser_tabs_close", "Close a tab.", {}, [], ({ tab }) => ctx.browser.close(tab)),
        driveTool("browser_navigate", "Go to another page in a tab.", { url: { type: "string" } }, ["url"], ({ tab, url }) =>
          ctx.browser.navigate(tab, checkUrl(url))),
        driveTool("browser_snapshot", "Read a page as text. Each element has a ref to use with browser_click and browser_fill.", {}, [], ({ tab }) =>
          ctx.browser.snapshot(tab)),
        driveTool("browser_click", "Click an element.", { ref: { type: "string" } }, ["ref"], ({ tab, ref }) => ctx.browser.click(tab, ref)),
        driveTool("browser_fill", "Replace the text in a field.", { ref: { type: "string" }, text: { type: "string" } }, ["ref", "text"],
          ({ tab, ref, text }) => ctx.browser.fill(tab, ref, text)),
        driveTool("browser_screenshot", "Take a picture of a tab.", {}, [], ({ tab }) => ctx.browser.screenshot(tab)),
        driveTool("browser_console", "Read a tab's latest console messages.", LIMIT, [], ({ tab, limit }) => ctx.browser.console(tab, limit ?? 100)),
        driveTool("browser_network", "List a tab's latest requests.", LIMIT, [], ({ tab, limit }) => ctx.browser.network(tab, limit ?? 100)),
      ],
      methods: {
        open: {
          permission: "browse",
          handler: ({ url }, { call: { thing } }) => ctx.browser.open({ profile_id: thing.id, url: checkUrl(url), focus: true }),
        },
      },
    });
  },
} satisfies OnePlugin;
