/// <reference path="../plugin-api.d.ts" />

// What a device says about a shell it doesn't have.
const UNKNOWN_SHELL = /there is no terminal '/;

// The most columns or rows a device gives a shell.
const MAX_SIZE = 1000;
const MAX_WAIT_MS = 30_000;

const NOT_YET = "Doesn't work yet: Core can't reach a device's shells.";
const SIZE = { cols: { type: "integer", minimum: 1, maximum: MAX_SIZE }, rows: { type: "integer", minimum: 1, maximum: MAX_SIZE } };

export default {
  id: "terminal",
  setup(ctx) {
    function shellOf(thing: Thing): [string, string] {
      if (!thing.config.pty) throw new Error(`${thing.title} isn't running. Use terminal_spawn first.`);
      return [thing.config.device, thing.config.pty];
    }

    // A device that restarted doesn't know the old shell any more. That counts as stopped, so a new one can start. Any
    // other error, like a device that's offline, says nothing about the shell. So it's passed on: a guess of "stopped"
    // would start a second shell and leave the first one running where nobody can reach it.
    async function isRunning(device: string, pty: string): Promise<boolean> {
      try {
        const output = await ctx.device.pty.read(device, pty, { after: 0, wait_ms: 0 });
        return !!output && !output.exited;
      } catch (error: any) {
        if (UNKNOWN_SHELL.test(error.message)) return false;
        throw error;
      }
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
          description: `Start the shell. If it's already running, this returns the running one. ${NOT_YET}`,
          permission: "use",
          input_schema: { type: "object", properties: SIZE },
          async handler({ cols, rows }, { call: { thing } }) {
            const { device, command, args, cwd, pty } = thing.config;
            if (!device) throw new Error(`Pick a device for ${thing.title} first.`);
            if (pty && (await isRunning(device, pty))) return { pty, started: false };
            const shell = await ctx.device.pty.spawn(device, {
              command, args, cwd, cols: cols ?? 80, rows: rows ?? 24,
            });
            try {
              await ctx.thing.update(thing.id, { config: { pty: shell.id } });
            } catch (error) {
              // Nobody would know its id, so it would run on for ever.
              await ctx.device.pty.close(device, shell.id).catch(() => {});
              throw error;
            }
            return { pty: shell.id, started: true };
          },
        },
        {
          name: "terminal_write",
          description: `Type into the shell. End with \\r to press Enter. ${NOT_YET}`,
          permission: "use",
          input_schema: { type: "object", properties: { data: { type: "string" } }, required: ["data"] },
          async handler({ data }, { call: { thing } }) {
            await ctx.device.pty.write(...shellOf(thing), data);
            return { ok: true };
          },
        },
        {
          name: "terminal_read",
          description: "Read new output, and the screen as it is now. Pass the last `next` as `after`. " + NOT_YET,
          permission: "use",
          input_schema: {
            type: "object",
            properties: { after: { type: "integer", minimum: 0 }, wait_ms: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS } },
          },
          async handler({ after, wait_ms }, { call: { thing } }) {
            const output = await ctx.device.pty.read(...shellOf(thing), {
              after: after ?? 0, wait_ms: wait_ms ?? 0,
            });
            if (output.exited) await ctx.thing.update(thing.id, { config: { pty: null } });
            return output;
          },
        },
        {
          name: "terminal_resize",
          description: `Change how many columns and rows the shell has. ${NOT_YET}`,
          permission: "use",
          input_schema: { type: "object", properties: SIZE, required: ["cols", "rows"] },
          async handler({ cols, rows }, { call: { thing } }) {
            await ctx.device.pty.resize(...shellOf(thing), cols, rows);
            return { ok: true };
          },
        },
        {
          name: "terminal_close",
          description: `Stop the shell and everything running in it. ${NOT_YET}`,
          permission: "use",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const [device, pty] = shellOf(thing);
            try {
              await ctx.device.pty.close(device, pty);
            } catch (error) {
              // One that already stopped can't be closed, and that's fine. One that still runs must not be forgotten.
              if (await isRunning(device, pty)) throw error;
            }
            await ctx.thing.update(thing.id, { config: { pty: null } });
            return { ok: true };
          },
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
