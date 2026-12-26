/// <reference path="../plugin-api.d.ts" />

// This only offers the agent. The device a thread is on runs it, in `core/device_link/src/drivers.blood`.
export default {
  id: "acp",
  setup(ctx) {
    ctx.contract.provide("ThreadDriver", "acp", {
      describe: async () => ({
        title: "ACP Agent",
        options_schema: {
          type: "object",
          properties: {
            command: { type: "string", title: "Command" },
            args: { type: "array", items: { type: "string" }, title: "Arguments" },
            mode: { enum: ["approval-required", "auto-accept-edits", "full-access"], default: "full-access", title: "When to ask first" },
          },
          required: ["command"],
        },
      }),
    });
  },
} satisfies OnePlugin;
