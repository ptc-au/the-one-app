/// <reference path="../plugin-api.d.ts" />

// Talks to `agy acp`, which speaks the Agent Client Protocol: JSON-RPC, one message per line.

const COMMAND = { command: "agy", args: ["acp"], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } };
const MODELS_TIMEOUT_MS = 30_000;
const INITIALIZE_ID = 1;
const SESSION_ID = 2;
const OPTION_ID = 3;
const PROMPT_ID = 4;

const EFFORTS = ["low", "medium", "high", "xhigh"];
const MODES: Record<string, string> = {
  "approval-required": "default",
  "auto-accept-edits": "accept-edits",
  auto: "auto",
  // Antigravity has no such mode. It still asks, and `poll` says yes for the person.
  "full-access": "default",
  plan: "plan",
};

/** What a session runs in when nobody picked a mode. */
const DEFAULT_MODE = "full-access";

const INITIALIZE = {
  id: INITIALIZE_ID,
  method: "initialize",
  params: {
    protocolVersion: 1,
    clientInfo: { name: "the-one-app", title: "the One App", version: "0.1.0" },
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  },
};

const line = (message: Json) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;

function parse(text: string): Json | null {
  try {
    return text.startsWith("{") ? JSON.parse(text) : null;
  } catch {
    return null; // A log line that only looks like a message.
  }
}

function outputOf(content: Json): string {
  return (content ?? []).map((part: Json) => {
    if (part.type === "content") return part.content.text ?? "";
    if (part.type === "diff") return `Changed ${part.path}`;
    return "";
  }).filter(Boolean).join("\n");
}

/** `configOptions` lists model families, and `models` lists every family and effort pair, like `gemini-4-neon-high`. */
function modelsOf(session: Json) {
  const known = new Set((session.models?.availableModels ?? []).map((model: Json) => model.modelId));
  const model = session.configOptions.find((option: Json) => option.category === "model");
  return model.options.flatMap((option: Json) => option.options ?? [option]).map((option: Json) => ({
    id: option.value,
    title: option.name,
    efforts: EFFORTS.filter((effort) => known.has(`${option.value}-${effort}`)),
  }));
}

/** The option that says yes under full access: just this once when the agent offers that. */
function allowOption(options: Json[]): Json | undefined {
  return options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind === "allow_always");
}

export default {
  id: "antigravity",
  setup(ctx) {
    const { spawn, read, write, kill } = ctx.device.process;

    ctx.contract.provide("SessionDriver", "antigravity", {
      describe: async () => ({
        title: "Antigravity",
        options_schema: {
          type: "object",
          properties: {
            effort: { enum: EFFORTS, title: "Effort" },
            mode: { enum: Object.keys(MODES), default: DEFAULT_MODE, title: "When to ask first" },
          },
        },
      }),

      // The CLI lists its models when a session opens, so this opens an empty one.
      async models({ device }) {
        const process = await spawn(device, COMMAND);
        try {
          await write(device, process.id, line(INITIALIZE));
          const deadline = Date.now() + MODELS_TIMEOUT_MS;
          while (Date.now() < deadline) {
            const output = await read(device, process.id, { wait_ms: 1000 });
            for (const message of output.lines.map(parse)) {
              if (!message || message.method) continue;
              if (message.error) throw new Error(`Antigravity said: ${message.error.message}`);
              if (message.id === SESSION_ID) return modelsOf(message.result);
              await write(device, process.id, line({ id: SESSION_ID, method: "session/new", params: { cwd: "/", mcpServers: [] } }));
            }
            if (output.exited) throw new Error(`Antigravity stopped: ${output.stderr.trim() || `code ${output.code}`}`);
          }
          throw new Error("Antigravity took too long to list its models.");
        } finally {
          await kill(device, process.id);
        }
      },

      async start(turn) {
        const { effort, mode = DEFAULT_MODE } = turn.options;
        if (!MODES[mode]) throw new Error(`Antigravity has no mode called ${mode}. Pick one of: ${Object.keys(MODES).join(", ")}.`);

        const process = await spawn(turn.device, { ...COMMAND, cwd: turn.cwd, signed: turn.signed });
        await write(turn.device, process.id, line(INITIALIZE));
        return {
          device: turn.device,
          process: process.id,
          native_id: turn.native_id,
          cwd: turn.cwd,
          prompt: turn.prompt,
          instructions: turn.context.map((part) => `# ${part.source}\n\n${part.text}`).join("\n\n"),
          // Set one at a time, model first, because each model has its own effort levels.
          settings: [
            { category: "model", title: "model", value: turn.model },
            { category: "thought_level", title: "effort", value: effort },
            { category: "mode", title: "mode", value: MODES[mode] },
          ].filter((setting) => setting.value),
          full_access: mode === "full-access",
          prompted: false,
          tools: {},
          asked: {},
          interrupted: false,
        };
      },

      async poll(previous) {
        const state: DriverState = { ...previous, tools: { ...previous.tools }, asked: { ...previous.asked } };
        const events: DriverEvent[] = [];
        const send = (message: Json) => write(state.device, state.process, line(message));
        const output = await read(state.device, state.process, { wait_ms: 1000 });

        const end = async (event: DriverEvent) => {
          await kill(state.device, state.process);
          events.push(event);
          return { state, events };
        };

        for (const message of output.lines.map(parse)) {
          if (!message) continue;
          const { id, method, params, result } = message;

          if (!method) {
            if (message.error) return end({ type: "error", message: message.error.message });
            if (id === INITIALIZE_ID) {
              const { instructions } = state;
              if (instructions && !result.agentCapabilities?._meta?.antigravity?.systemPrompt?.append) {
                return end({ type: "error", message: "This version of Antigravity can't take the session's instructions. Run `agy update` on the device." });
              }
              await send({
                id: SESSION_ID,
                method: state.native_id ? "session/resume" : "session/new",
                params: {
                  cwd: state.cwd,
                  mcpServers: [],
                  ...(state.native_id ? { sessionId: state.native_id } : {}),
                  ...(instructions ? { _meta: { antigravity: { systemPrompt: { append: instructions } } } } : {}),
                },
              });
            } else if (id === SESSION_ID || id === OPTION_ID) {
              if (id === SESSION_ID) state.native_id = result.sessionId ?? state.native_id;
              const [setting, ...settings] = state.settings;
              state.settings = settings;
              if (setting) {
                const option = result.configOptions.find((candidate: Json) => candidate.category === setting.category);
                if (!option) return end({ type: "error", message: `This model has no ${setting.title} to pick.` });
                await send({
                  id: OPTION_ID,
                  method: "session/set_config_option",
                  params: { sessionId: state.native_id, configId: option.id, value: setting.value },
                });
              } else {
                state.prompted = true;
                await send({
                  id: PROMPT_ID,
                  method: "session/prompt",
                  params: { sessionId: state.native_id, prompt: [{ type: "text", text: state.prompt }] },
                });
              }
            } else if (id === PROMPT_ID) {
              if (result.stopReason === "cancelled") return end({ type: "done", status: "interrupted" });
              if (result.stopReason === "end_turn") return end({ type: "done", status: "completed" });
              return end({ type: "error", message: `Antigravity stopped early: ${result.stopReason}.` });
            }
            continue;
          }

          if (id !== undefined) {
            const allowed = state.full_access && method === "session/request_permission" ? allowOption(params.options) : undefined;
            if (method !== "session/request_permission") {
              await send({ id, error: { code: -32601, message: "Not supported" } });
            } else if (params.toolCall.toolCallId.startsWith("interaction_")) {
              // A question, not an approval: a yes would pick an answer the person never saw.
              const choices = params.options.map((option: Json) => `- ${option.name}`).join("\n");
              events.push({ type: "delta", channel: "text", text: `\n\n${params.toolCall.title}\n\n${choices}\n\n` });
              await send({ id, result: { outcome: { outcome: "cancelled" } } });
            } else if (allowed) {
              await send({ id, result: { outcome: { outcome: "selected", optionId: allowed.optionId } } });
            } else {
              const request = `antigravity-${id}`;
              state.asked[request] = { id, options: params.options };
              const known = state.tools[params.toolCall.toolCallId];
              events.push({
                type: "approval_request",
                id: request,
                title: params.toolCall.title ?? known?.name ?? "Use a tool",
                detail: { input: params.toolCall.rawInput ?? known?.input ?? null, content: params.toolCall.content ?? null },
              });
            }
            continue;
          }

          if (method !== "session/update" || params.sessionId !== state.native_id) continue;
          const { update } = params;
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            events.push({ type: "delta", channel: "text", text: update.content.text });
          } else if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
            events.push({ type: "delta", channel: "thinking", text: update.content.text });
          } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            const known = state.tools[update.toolCallId] ?? { name: "tool", input: null, started: false };
            const tool = { ...known, name: update.title ?? known.name, input: update.rawInput ?? known.input };
            const status = update.status ?? "pending";
            // A pending call often has no input yet, so it's shown once it really starts.
            if (!tool.started && status !== "pending") {
              tool.started = true;
              events.push({ type: "tool_start", id: update.toolCallId, name: tool.name, input: tool.input });
            }
            if (status === "completed" || status === "failed") {
              events.push({ type: "tool_end", id: update.toolCallId, ok: status === "completed", output: outputOf(update.content) });
              delete state.tools[update.toolCallId];
            } else {
              state.tools[update.toolCallId] = tool;
            }
          }
        }

        if (output.exited) {
          if (state.interrupted) events.push({ type: "done", status: "interrupted" });
          else events.push({ type: "error", message: output.stderr.trim() || `Antigravity stopped with code ${output.code}.` });
        }
        return { state, events };
      },

      async answer({ state, id, allow, signed }) {
        const { [id]: request, ...asked } = state.asked;
        // Only ever allows this one time. "Always allow" would skip the person next time.
        const kind = allow ? "allow_once" : "reject_once";
        const option = request.options.find((candidate: Json) => candidate.kind === kind);
        if (allow && !option) throw new Error("Antigravity can't be allowed to do this just once.");
        const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
        await write(state.device, state.process, line({ id: request.id, result: { outcome } }), { signed });
        return { ...state, asked };
      },

      kill: (state) => kill(state.device, state.process),

      async interrupt(state) {
        // There is nothing to cancel until the prompt is sent.
        if (state.prompted) {
          await write(state.device, state.process, line({ method: "session/cancel", params: { sessionId: state.native_id } }));
          for (const request of Object.values(state.asked) as Json[]) {
            await write(state.device, state.process, line({ id: request.id, result: { outcome: { outcome: "cancelled" } } }));
          }
        } else {
          await kill(state.device, state.process);
        }
        return { ...state, asked: {}, interrupted: true };
      },
    });
  },
} satisfies OnePlugin;
