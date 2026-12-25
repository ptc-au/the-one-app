/// <reference path="../plugin-api.d.ts" />

// This only offers the agent. The device a session is on runs it, in `core/device_link/src/drivers.blood`.
export default {
  id: "claude-code",
  setup(ctx) {
    ctx.contract.provide("SessionDriver", "claude-code", {
      describe: async () => ({
        title: "Claude Code",
        options_schema: {
          type: "object",
          properties: {
            effort: { enum: ["low", "medium", "high", "xhigh", "max"], title: "Effort" },
            mode: { enum: ["approval-required", "auto-accept-edits", "auto", "full-access", "plan"], default: "full-access", title: "When to ask first" },
          },
        },
      }),
    });
  },
} satisfies OnePlugin;
