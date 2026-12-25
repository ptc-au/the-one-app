/// <reference path="../plugin-api.d.ts" />

// Core checks the signature itself, and leaves only `refused` in the config when it doesn't hold.
function signedIn(thing: Thing): SignedCommand | undefined {
  const { signed, refused } = thing.config;
  if (refused) throw new Error(`${thing.title} can't be used: ${refused}.`);
  if (!signed) return undefined;
  if (signed.kind !== "SyncAgentContext" || !signed.signature || signed.payload?.type !== "agents-md" || signed.payload.thing_id !== thing.id) {
    throw new Error(`${thing.title} can't be used: it isn't signed for this place.`);
  }
  return signed;
}

export default {
  id: "agents-md",
  setup(ctx) {
    ctx.thing.register({
      type_id: "agents-md",
      title: "AGENTS.md",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "Read", role: "viewer" },
        { permission: "write", title: "Change what agents are told", role: "admin" },
      ],
      // `signed_as` makes Core refuse a config that no device of the owner signed, or that was changed after.
      config_schema: { type: "object", properties: { signed: { type: "object", signed_as: "SyncAgentContext" } } },
      tools: [
        {
          name: "agents_md_read",
          description: "Read this place's instructions for agents.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) => {
            const signed = signedIn(thing);
            return { text: signed?.payload.text ?? "", signed: signed ?? null };
          },
        },
        {
          name: "agents_md_write",
          description: "Replace this place's instructions for agents. Everything inside this workspace gets them too. Doesn't work yet: Core can't ask your devices to sign.",
          permission: "write",
          input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          async handler({ text }, { call: { thing } }) {
            const signed = await ctx.sign.request({
              kind: "SyncAgentContext", device: null, payload: { type: "agents-md", thing_id: thing.id, text },
            });
            await ctx.thing.update(thing.id, { config: { signed } });
            return { saved: true };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
