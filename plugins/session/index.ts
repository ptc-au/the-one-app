/// <reference path="../plugin-api.d.ts" />

// Core takes a signed message before this plugin sees it, and the session's device runs the agent. So this has no
// turns of its own: it defines the Thing, reads its transcript and moves it between devices.

export default {
  id: "session",
  setup(ctx) {
    ctx.contract.define({ name: "SessionDriver", methods: ["describe"] });

    ctx.thing.register({
      type_id: "session",
      title: "Session",
      is_workspace: true,
      leaf: true,
      permissions: [
        { permission: "read", title: "Read the conversation", role: "viewer" },
        { permission: "send", title: "Send messages", role: "editor" },
        { permission: "approve", title: "Answer the agent's requests", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          driver: { type: "string" },
          model: { type: "string" },
          options: { type: "object" },
          device: { type: "string" },
          cwd: { type: "string" },
          status: { enum: ["idle", "running", "needs-approval", "failed"] },
          parent_session: { type: "string" },
        },
        required: ["driver", "device"],
      },
      tools: [
        {
          name: "session_send",
          description: "Send a message to the agent. If it's busy, the message waits its turn. Doesn't work yet without `signed`: Core can't ask your devices to sign. A person can use `one session send` or the One App.",
          permission: "send",
          input_schema: {
            type: "object",
            properties: { prompt: { type: "string" }, signed: { type: "object", description: "The prompt, signed on one of your devices." } },
            required: ["prompt"],
          },
          // Core delivers a signed message itself. One that gets here has nobody to vouch for it.
          handler() {
            throw new Error("A message to an agent has to be signed on one of your devices. Send it from the One App, or with `one session send`.");
          },
        },
        {
          name: "session_read",
          description: "Read the conversation from its signed transcript. Pass the last seq as after to get what's new.",
          permission: "read",
          input_schema: {
            type: "object",
            properties: { after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 500 } },
          },
          handler: async ({ after, limit }, { call: { thing } }) => ({
            status: thing.config.status ?? "idle",
            frames: await ctx.device.transcript.read(thing.id, { after: after ?? 0, limit: limit ?? 200 }),
          }),
        },
        {
          name: "handoff",
          description: "Move this session to another device, with its work and its conversation.",
          permission: "send",
          input_schema: { type: "object", properties: { device: { type: "string" } }, required: ["device"] },
          async handler({ device }, { call: { thing, actor } }) {
            // All of this comes before session.carry, because that already changes repos on both devices.
            if (actor.kind === "agent") throw new Error("Only a person can move a session to another device.");
            if (typeof device !== "string" || !device.trim()) throw new Error("Pick a device to move this session to.");
            if (device === thing.config.device) return { device, cwd: thing.config.cwd ?? null };
            if (thing.config.status === "running") throw new Error("Stop the session before moving it to another device.");
            const old_cwd: string | null = thing.config.cwd ?? null;
            const moved = await ctx.hook.apply("session.carry", {
              session_id: thing.id, from_device: thing.config.device, to_device: device, cwd: old_cwd, carried: false,
            });
            // Keeps the folder a plugin gave for the new device: `carried` is set, or the path changed. An untouched path
            // is a folder on the old device. The agent can't start in one that's missing, so it gets the device's default.
            const cwd = moved.carried || moved.cwd !== old_cwd ? moved.cwd ?? null : null;
            // Only Core has the device table, so turning a name into a device's id happens there.
            const updated = await ctx.thing.update(thing.id, { config: { device, cwd } });
            return { device: updated.config.device ?? device, cwd };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
