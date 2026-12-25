/// <reference path="../plugin-api.d.ts" />

export default {
  id: "terminal",
  setup(ctx) {
    function shellOf(thing: Thing): [string, string] {
      if (!thing.config.pty) throw new Error(`${thing.title} isn't running. Use terminal_spawn first.`);
      return [thing.config.device, thing.config.pty];
    }

    ctx.thing.register({
      type_id: "terminal",
      title: "Terminal",
      is_workspace: false,
      leaf: true,
      // A shell can do anything its device's user can, and its screen can show secrets. So there's no read-only role.
      permissions: [{ permission: "use", title: "Use the shell", role: "editor" }],
      config_schema: {
        type: "object",
        properties: {
          device: { type: "string" },
          cwd: { type: "string" },
          command: { type: "string", description: "Leave out for the device's own shell." },
          args: { type: "array", items: { type: "string" } },
          pty: { type: "string" },
        },
        required: ["device"],
      },
      tools: [
        {
          name: "terminal_spawn",
          description: "Start the shell. If it's already running, this returns the running one.",
          permission: "use",
          input_schema: {
            type: "object",
            properties: { cols: { type: "integer", minimum: 1 }, rows: { type: "integer", minimum: 1 } },
          },
          async handler({ cols, rows }, { call: { thing } }) {
            const { device, command, args, cwd, pty } = thing.config;
            if (!device) throw new Error(`Pick a device for ${thing.title} first.`);
            if (pty && !(await ctx.device.pty.read(device, pty, { after: 0, wait_ms: 0 })).exited) return { pty, started: false };
            const shell = await ctx.device.pty.spawn(device, { command, args, cwd, cols: cols ?? 80, rows: rows ?? 24 });
            await ctx.thing.update(thing.id, { config: { pty: shell.id } });
            return { pty: shell.id, started: true };
          },
        },
        {
          name: "terminal_write",
          description: "Type into the shell. End with \\r to press Enter.",
          permission: "use",
          input_schema: { type: "object", properties: { data: { type: "string" } }, required: ["data"] },
          async handler({ data }, { call: { thing } }) {
            await ctx.device.pty.write(...shellOf(thing), data);
            return { ok: true };
          },
        },
        {
          name: "terminal_read",
          description: "Read new output, and the screen as it is now. Pass the last `next` as `after`.",
          permission: "use",
          input_schema: {
            type: "object",
            properties: { after: { type: "integer", minimum: 0 }, wait_ms: { type: "integer", minimum: 0, maximum: 30000 } },
          },
          async handler({ after, wait_ms }, { call: { thing } }) {
            const output = await ctx.device.pty.read(...shellOf(thing), { after: after ?? 0, wait_ms: wait_ms ?? 0 });
            if (output.exited) await ctx.thing.update(thing.id, { config: { pty: null } });
            return output;
          },
        },
        {
          name: "terminal_resize",
          description: "Change how many columns and rows the shell has.",
          permission: "use",
          input_schema: {
            type: "object",
            properties: { cols: { type: "integer", minimum: 1 }, rows: { type: "integer", minimum: 1 } },
            required: ["cols", "rows"],
          },
          async handler({ cols, rows }, { call: { thing } }) {
            await ctx.device.pty.resize(...shellOf(thing), cols, rows);
            return { ok: true };
          },
        },
        {
          name: "terminal_close",
          description: "Stop the shell and everything running in it.",
          permission: "use",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            await ctx.device.pty.close(...shellOf(thing));
            await ctx.thing.update(thing.id, { config: { pty: null } });
            return { ok: true };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
