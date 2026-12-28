/// <reference path="../plugin-api.d.ts" />

const SIZES = ["small", "medium", "large", "bar"];
const PLACEMENTS = ["home", "menu-bar", "widgetkit"];
const NODES = ["column", "col", "list", "row", "text", "badge", "button", "row_item", "image", "progress", "divider", "spacer"];
const MAX_NODES = 200;
// What each part can't be drawn without.
const NEEDS: Record<string, string[]> = {
  text: ["text"], badge: ["text"], button: ["title", "action"], row_item: ["title"], image: ["blob"],
};

// Widgets draw on the menu bar and the phone's home screen, so a bad tree is stopped here and not on a device.
function checkTree(tree: Json): LayoutTree {
  const waiting = [tree];
  let count = 0;
  while (waiting.length) {
    const node = waiting.pop();
    if (!node || !NODES.includes(node.type)) throw new Error(`A widget can't draw "${node?.type}".`);
    if (++count > MAX_NODES) throw new Error(`A widget can have up to ${MAX_NODES} parts.`);
    const missing = NEEDS[node.type]?.find((key) => typeof node[key] !== "string");
    if (missing) throw new Error(`A widget's "${node.type}" needs a ${missing}, as text.`);
    if (["column", "col", "list", "row"].includes(node.type)) {
      if (!Array.isArray(node.children)) throw new Error(`A widget's "${node.type}" needs a list of children.`);
      waiting.push(...node.children);
    }
  }
  return tree;
}

// An error without its stack or the "Error: " that each call it passed through put in front.
const firstLine = (message: string) => message.split("\n")[0].replace(/^(Error: )+/, "");

// What a person sees when a widget's code fails. A plain error was written for people, but a TypeError wasn't.
function explain({ title }: Thing, message: string): string {
  const text = firstLine(message);
  const missing = text.match(/connected as '([^']+)'/);
  if (missing) return `${title} isn't connected to its ${missing[1]} yet.`;
  if (/^[A-Z]\w*Error: /.test(text)) return `${title} can't be shown. Its code has a problem.`;
  return text;
}

export default {
  id: "widget",
  setup(ctx) {
    async function run({ thing, actor }: Call, method: string, input: Json) {
      if (!thing.config.code) throw new Error(`${thing.title} has no code yet.`);
      const result = await ctx.code.run({ thing_id: thing.id, source: thing.config.code, method, input, actor });
      if (result.status === "suspended") throw new Error(`${thing.title} can't use ctx.job.wait. A widget has to answer right away.`);
      if (result.status === "failed") throw new Error(result.error);
      return result.value;
    }

    async function render(call: Call, size: string) {
      const sizes = call.thing.config.sizes;
      if (!sizes?.includes(size)) throw new Error(`${call.thing.title} doesn't come in ${size}.`);
      return checkTree(await run(call, "render", size));
    }

    // Saves new code, but only once it draws at every size this widget comes in.
    async function setCode(call: Call, code: string, source: Json) {
      const { thing } = call;
      const { sizes } = thing.config;
      if (!Array.isArray(sizes) || !sizes.length) throw new Error(`${thing.title} has no sizes yet. Set them in its settings first.`);
      const draft = { ...call, thing: { ...thing, config: { ...thing.config, code } } };
      for (const size of sizes) await render(draft, size);
      await ctx.thing.update(thing.id, { config: { code, source } });
    }

    // For screens. A widget that fails still draws something. `widget_render` gives the error itself.
    async function show(call: Call, size: string): Promise<LayoutTree> {
      try {
        return await render(call, size);
      } catch (error: any) {
        if (size === "bar") return { type: "text", text: "Not available" };
        return {
          type: "column",
          children: [
            { type: "text", text: call.thing.title, style: "title" },
            { type: "text", text: explain(call.thing, error.message), style: "caption" },
          ],
        };
      }
    }

    ctx.thing.register({
      type_id: "widget",
      title: "Widget",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "view", title: "See it", role: "viewer" },
        { permission: "use", title: "Use its buttons", role: "member" },
        { permission: "edit", title: "Change its code", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          code: { type: "string" },
          sizes: { type: "array", items: { enum: SIZES }, minItems: 1 },
          placements: { type: "array", items: { enum: PLACEMENTS }, minItems: 1 },
          refresh_seconds: { type: "integer", minimum: 5 },
          refresh_on: { type: "array", items: { type: "string" }, description: "Events that make it draw again." },
          source: {
            type: "object",
            properties: {
              url: { type: "string" }, ref: { type: "string" }, path: { type: "string" }, signer: { type: "string" }, commit: { type: "string" },
            },
            required: ["url", "ref", "path", "signer"],
          },
        },
        required: ["sizes", "placements"],
      },
      tools: [
        {
          name: "widget_render",
          description: "Draw a widget at one size. If its code fails, this gives the full error.",
          permission: "view",
          input_schema: { type: "object", properties: { size: { enum: SIZES } }, required: ["size"] },
          handler: ({ size }, { call }) => render(call, size),
        },
        {
          name: "widget_edit",
          description: "Replace a widget's code. It must draw at every size before it's saved.",
          permission: "edit",
          input_schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
          async handler({ code }, { call }) {
            await setCode(call, code, null);
            return { saved: true };
          },
        },
        {
          name: "widget_update",
          description: "Get a widget's code from its git source, after checking who signed it. It must draw at every size before it's saved. Doesn't work yet: Core can't get code from git.",
          permission: "edit",
          input_schema: { type: "object", properties: { ref: { type: "string" } } },
          async handler({ ref }, { call }) {
            const { thing } = call;
            if (!thing.config.source) throw new Error(`${thing.title} has no git source.`);
            const { url, path, signer } = thing.config.source;
            const wanted = ref ?? thing.config.source.ref;
            const fetched = await ctx.code.fetch({ url, ref: wanted, signer, path });
            await setCode(call, fetched.code, { url, path, signer, ref: wanted, commit: fetched.commit });
            return { commit: fetched.commit };
          },
        },
      ],
      methods: {
        render: { permission: "view", handler: ({ size }, { call }) => show(call, size) },
        // Gives back the widget drawn again, so it changes as soon as you press. `open` is a page to go to.
        on_action: {
          permission: "use",
          async handler({ id, size }, { call }) {
            let result: Json;
            try {
              result = await run(call, "onAction", id);
            } catch (error: any) {
              const reason = explain(call.thing, error.message);
              const detail = firstLine(error.message);
              throw new Error(reason === detail ? reason : `That didn't work. ${reason} (${detail})`);
            }
            return { open: result?.open ?? null, open_thing: result?.open_thing ?? null, tree: await show(call, size) };
          },
        },
      },
    });
  },
} satisfies OnePlugin;
