/// <reference path="../plugin-api.d.ts" />

// Runs `opencode run --format json`, which does one turn and exits. It has no way to ask a person for approval:
// OpenCode's own permission settings decide. To approve each step, use the `acp` driver with `opencode acp`.

const COMMAND = "opencode";

function parse(text: string): Json | null {
  return text.startsWith("{") ? JSON.parse(text) : null;
}

export default {
  id: "opencode",
  setup(ctx) {
    const { run, spawn, read, write, kill } = ctx.device.process;

    ctx.contract.provide("SessionDriver", "opencode", {
      describe: async () => ({
        title: "OpenCode",
        options_schema: {
          type: "object",
          properties: {
            variant: { type: "string", title: "Variant", description: "Like high or max. Each model has its own." },
            agent: { type: "string", title: "Agent" },
          },
        },
      }),

      async models({ device }) {
        const result = await run(device, { command: COMMAND, args: ["models"], timeout_ms: 30_000 });
        if (result.code !== 0) throw new Error(`OpenCode couldn't list its models: ${result.stderr.trim()}`);
        return result.stdout.split("\n").map((id) => id.trim()).filter(Boolean).map((id) => ({ id, title: id }));
      },

      async start(turn) {
        const { variant, agent } = turn.options;
        if (variant && !turn.model) throw new Error("Pick a model before you pick a variant.");
        const args = ["run", "--format", "json", "--thinking"];
        if (turn.native_id) args.push("--session", turn.native_id);
        if (turn.model) args.push("--model", variant ? `${turn.model}#${variant}` : turn.model);
        if (agent) args.push("--agent", agent);

        const process = await spawn(turn.device, { command: COMMAND, args, cwd: turn.cwd, signed: turn.signed });
        // There's no flag for extra instructions, so they go in front of the message.
        const instructions = turn.context.map((part) => `# ${part.source}\n\n${part.text}\n\n`).join("");
        const prompt = instructions ? `<instructions>\n${instructions}</instructions>\n\n${turn.prompt}` : turn.prompt;
        await write(turn.device, process.id, prompt, { end: true });
        return { device: turn.device, process: process.id, native_id: turn.native_id, interrupted: false };
      },

      async poll(previous) {
        const state = { ...previous };
        const events: DriverEvent[] = [];
        const output = await read(state.device, state.process, { wait_ms: 1000 });

        for (const message of output.lines.map(parse)) {
          if (!message) continue;
          if (message.sessionID) state.native_id = message.sessionID;
          const { part } = message;
          if (message.type === "text") {
            events.push({ type: "delta", channel: "text", text: `${part.text}\n\n` });
          } else if (message.type === "reasoning") {
            events.push({ type: "delta", channel: "thinking", text: `${part.text}\n\n` });
          } else if (message.type === "tool_use") {
            // OpenCode only reports a tool once it has finished.
            const ok = part.state.status === "completed";
            events.push({ type: "tool_start", id: part.id, name: part.tool, input: part.state.input });
            events.push({ type: "tool_end", id: part.id, ok, output: (ok ? part.state.output : part.state.error) ?? "" });
          } else if (message.type === "error") {
            await kill(state.device, state.process);
            events.push({ type: "error", message: message.error.message ?? message.error.type });
            return { state, events };
          }
        }

        if (output.exited) {
          if (state.interrupted) events.push({ type: "done", status: "interrupted" });
          else if (output.code === 0) events.push({ type: "done", status: "completed" });
          else events.push({ type: "error", message: output.stderr.trim() || `OpenCode stopped with code ${output.code}.` });
        }
        return { state, events };
      },

      async answer() {
        throw new Error("OpenCode doesn't ask for approval in this driver.");
      },

      kill: (state) => kill(state.device, state.process),

      async interrupt(state) {
        await kill(state.device, state.process);
        return { ...state, interrupted: true };
      },
    });
  },
} satisfies OnePlugin;
