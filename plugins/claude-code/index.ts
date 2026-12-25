/// <reference path="../plugin-api.d.ts" />

// Talks to `claude -p` over stream-json. Permission requests arrive on stdout and are answered on stdin.

const COMMAND = "claude";
const STREAM = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];
const MODELS_TIMEOUT_MS = 30_000;

const MODES: Record<string, string> = {
  "approval-required": "manual",
  "auto-accept-edits": "acceptEdits",
  auto: "auto",
  "full-access": "bypassPermissions",
  plan: "plan",
};

/** What a session runs in when nobody picked a mode. */
const DEFAULT_MODE = "full-access";

const line = (message: Json) => `${JSON.stringify(message)}\n`;

function parse(text: string): Json | null {
  try {
    return text.startsWith("{") ? JSON.parse(text) : null;
  } catch {
    return null; // A log line that only looks like a message.
  }
}

function textOf(content: Json): string {
  if (typeof content === "string") return content;
  return (content ?? []).filter((part: Json) => part.type === "text").map((part: Json) => part.text).join("\n");
}

export default {
  id: "claude-code",
  setup(ctx) {
    const { spawn, read, write, kill } = ctx.device.process;

    ctx.contract.provide("SessionDriver", "claude-code", {
      describe: async () => ({
        title: "Claude Code",
        options_schema: {
          type: "object",
          properties: {
            effort: { enum: ["low", "medium", "high", "xhigh", "max"], title: "Effort" },
            mode: { enum: Object.keys(MODES), default: DEFAULT_MODE, title: "When to ask first" },
          },
        },
      }),

      // The CLI lists its models when it starts, before it sends anything to a model.
      async models({ device }) {
        const process = await spawn(device, { command: COMMAND, args: STREAM });
        try {
          await write(device, process.id, line({ type: "control_request", request_id: "models", request: { subtype: "initialize" } }));
          const deadline = Date.now() + MODELS_TIMEOUT_MS;
          while (Date.now() < deadline) {
            const output = await read(device, process.id, { wait_ms: 1000 });
            for (const message of output.lines.map(parse)) {
              if (message?.type !== "control_response" || message.response.request_id !== "models") continue;
              return message.response.response.models.map((model: Json) => ({
                id: model.value, title: model.displayName, efforts: model.supportedEffortLevels ?? [],
              }));
            }
            if (output.exited) throw new Error(`Claude Code stopped: ${output.stderr.trim() || `code ${output.code}`}`);
          }
          throw new Error("Claude Code took too long to list its models.");
        } finally {
          await kill(device, process.id);
        }
      },

      async start(turn) {
        const { effort, mode = DEFAULT_MODE } = turn.options;
        if (!MODES[mode]) throw new Error(`Claude Code has no mode called ${mode}. Pick one of: ${Object.keys(MODES).join(", ")}.`);
        const args = [...STREAM, "--include-partial-messages", "--permission-prompt-tool", "stdio", "--permission-mode", MODES[mode]];
        // Claude Code refuses to bypass permissions without this.
        if (mode === "full-access") args.push("--allow-dangerously-skip-permissions");
        if (turn.model) args.push("--model", turn.model);
        if (effort) args.push("--effort", effort);
        if (turn.native_id) args.push("--resume", turn.native_id);

        const process = await spawn(turn.device, { command: COMMAND, args, cwd: turn.cwd, signed: turn.signed });
        const instructions = turn.context.map((part) => `# ${part.source}\n\n${part.text}`).join("\n\n");
        await write(turn.device, process.id, line({
          type: "control_request",
          request_id: "start",
          request: { subtype: "initialize", ...(instructions ? { appendSystemPrompt: instructions } : {}) },
        }));
        await write(turn.device, process.id, line({
          type: "user", message: { role: "user", content: [{ type: "text", text: turn.prompt }] },
        }));
        return { device: turn.device, process: process.id, native_id: turn.native_id, asked: {}, interrupted: false };
      },

      async poll(previous) {
        const state: DriverState = { ...previous, asked: { ...previous.asked } };
        const events: DriverEvent[] = [];
        const output = await read(state.device, state.process, { wait_ms: 1000 });

        for (const message of output.lines.map(parse)) {
          if (!message) continue;
          // Messages from Claude's own subagents have a parent. They're part of one tool call, so they aren't shown.
          if (message.parent_tool_use_id) continue;

          if (message.type === "system" && message.subtype === "init") {
            state.native_id = message.session_id;
          } else if (message.type === "stream_event" && message.event.type === "content_block_delta") {
            const { delta } = message.event;
            if (delta.type === "text_delta") events.push({ type: "delta", channel: "text", text: delta.text });
            if (delta.type === "thinking_delta") events.push({ type: "delta", channel: "thinking", text: delta.thinking });
          } else if (message.type === "assistant") {
            for (const part of message.message.content) {
              if (part.type === "tool_use") events.push({ type: "tool_start", id: part.id, name: part.name, input: part.input });
            }
          } else if (message.type === "user" && Array.isArray(message.message.content)) {
            for (const part of message.message.content) {
              if (part.type !== "tool_result") continue;
              events.push({ type: "tool_end", id: part.tool_use_id, ok: part.is_error !== true, output: textOf(part.content) });
            }
          } else if (message.type === "control_request") {
            const { request_id, request } = message;
            if (request.subtype === "can_use_tool") {
              state.asked[request_id] = request.input;
              events.push({
                type: "approval_request",
                id: request_id,
                title: [request.display_name ?? request.tool_name, request.description].filter(Boolean).join(": "),
                detail: { tool: request.tool_name, input: request.input },
              });
            } else {
              await write(state.device, state.process, line({
                type: "control_response", response: { subtype: "error", request_id, error: "Not supported" },
              }));
            }
          } else if (message.type === "result") {
            await write(state.device, state.process, "", { end: true });
            if (state.interrupted) events.push({ type: "done", status: "interrupted" });
            else if (message.is_error) events.push({ type: "error", message: message.result ?? message.errors?.join("\n") ?? message.subtype });
            else events.push({ type: "done", status: "completed" });
            return { state, events };
          }
        }

        if (output.exited) {
          if (state.interrupted) events.push({ type: "done", status: "interrupted" });
          else events.push({ type: "error", message: output.stderr.trim() || `Claude Code stopped with code ${output.code}.` });
        }
        return { state, events };
      },

      async answer({ state, id, allow, signed }) {
        const { [id]: input, ...asked } = state.asked;
        const response = allow
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: "The person said no to this." };
        await write(state.device, state.process, line({
          type: "control_response", response: { subtype: "success", request_id: id, response },
        }), { signed });
        return { ...state, asked };
      },

      kill: (state) => kill(state.device, state.process),

      async interrupt(state) {
        await write(state.device, state.process, line({
          type: "control_request", request_id: "interrupt", request: { subtype: "interrupt" },
        }));
        return { ...state, interrupted: true };
      },
    });
  },
} satisfies OnePlugin;
