/// <reference path="../plugin-api.d.ts" />

// Core takes a signed message before this plugin sees it, and the thread's device runs the agent. So this has no
// turns of its own: it defines the Thing, reads its transcript and moves it between devices.

export default {
  id: "thread",
  setup(ctx) {
    ctx.contract.define({ name: "ThreadDriver", methods: ["describe"] });

    ctx.thing.register({
      type_id: "thread",
      title: "Thread",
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
          parent_thread: { type: "string" },
        },
        required: ["driver", "device"],
      },
      tools: [
        {
          name: "thread_send",
          description: "Send a message to the agent. If it's busy, the message waits its turn. Doesn't work yet without `signed`: Core can't ask your devices to sign. A person can use `one thread send` or the One App.",
          permission: "send",
          input_schema: {
            type: "object",
            properties: { prompt: { type: "string" }, signed: { type: "object", description: "The prompt, signed on one of your devices." } },
            required: ["prompt"],
          },
          // Core delivers a signed message itself. One that gets here has nobody to vouch for it.
          handler() {
            throw new Error("A message to an agent has to be signed on one of your devices. Send it from the One App, or with `one thread send`.");
          },
        },
        {
          name: "thread_read",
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
          name: "thread_handoff",
          description: "Move this thread to another device, with its work and its conversation.",
          permission: "send",
          input_schema: { type: "object", properties: { device: { type: "string" } }, required: ["device"] },
          async handler({ device }, { call: { thing, actor } }) {
            // All of this comes before thread.carry, because that already changes repos on both devices.
            if (actor.kind === "agent") throw new Error("Only a person can move a thread to another device.");
            if (typeof device !== "string" || !device.trim()) throw new Error("Pick a device to move this thread to.");
            if (device === thing.config.device) return { device, cwd: thing.config.cwd ?? null };
            if (thing.config.status === "running") throw new Error("Stop the thread before moving it to another device.");
            const old_cwd: string | null = thing.config.cwd ?? null;
            const moved = await ctx.hook.apply("thread.carry", {
              thread_id: thing.id, from_device: thing.config.device, to_device: device, cwd: old_cwd, carried: false,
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
