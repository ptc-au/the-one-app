/// <reference path="../plugin-api.d.ts" />

// Talks to any agent that speaks the Agent Client Protocol, version 1: JSON-RPC, one message per line.
// The session's options say which command to run, like `opencode` with `["acp"]`.

const MODELS_TIMEOUT_MS = 30_000;
const INITIALIZE_ID = 1;
const SESSION_ID = 2;
const MODEL_ID = 3;
const PROMPT_ID = 4;

const MODES = ["approval-required", "auto-accept-edits", "full-access"];
/** The kinds of tool call that `auto-accept-edits` lets through. */
const EDITS = ["edit", "delete", "move"];
/** What a session runs in when nobody picked a mode. */
const DEFAULT_MODE = "full-access";

const INITIALIZE = {
  jsonrpc: "2.0",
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

function commandOf(options: Record<string, Json>) {
  if (!options.command) throw new Error("Say which ACP agent to run. Set the command option.");
  return { command: options.command, args: options.args ?? [] };
}

/** Whether the options are answers to a question, not ways to allow or reject something. A yes would pick an answer the person never saw. */
function isQuestion({ toolCall, options }: Json): boolean {
  const kinds = options.map((option: Json) => option.kind);
  const known = ["allow_once", "allow_always", "reject_once", "reject_always"];
  return toolCall.toolCallId.startsWith("interaction_") || !kinds.some((kind: string) => known.includes(kind))
    || kinds.filter((kind: string) => kind === "allow_once").length > 1;
}

/** The option that says yes under full access: just this once when the agent offers that. */
function allowOption(options: Json[]): Json | undefined {
  return options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind === "allow_always");
}

export default {
  id: "acp",
  setup(ctx) {
    const { spawn, read, write, kill } = ctx.device.process;

    ctx.contract.provide("SessionDriver", "acp", {
      describe: async () => ({
        title: "ACP Agent",
        options_schema: {
          type: "object",
          properties: {
            command: { type: "string", title: "Command" },
            args: { type: "array", items: { type: "string" }, title: "Arguments" },
            mode: { enum: MODES, default: DEFAULT_MODE, title: "When to ask first" },
          },
          required: ["command"],
        },
      }),

      // An agent lists its models when a session opens, so this opens an empty one.
      async models({ device, options }) {
        const process = await spawn(device, commandOf(options));
        try {
          await write(device, process.id, line(INITIALIZE));
          const deadline = Date.now() + MODELS_TIMEOUT_MS;
          while (Date.now() < deadline) {
            const output = await read(device, process.id, { wait_ms: 1000 });
            for (const message of output.lines.map(parse)) {
              if (!message || message.method) continue;
              if (message.error) throw new Error(`The agent said: ${message.error.message}`);
              if (message.id === INITIALIZE_ID) {
                await write(device, process.id, line({ id: SESSION_ID, method: "session/new", params: { cwd: "/", mcpServers: [] } }));
              } else if (message.id === SESSION_ID) {
                const model = (message.result.configOptions ?? []).find((option: Json) => option.category === "model");
                // Options can be a flat list, or sorted into groups.
                return (model?.options ?? []).flatMap((option: Json) => option.options ?? [option])
                  .map((option: Json) => ({ id: option.value, title: option.name }));
              }
            }
            if (output.exited) throw new Error(`The agent stopped: ${output.stderr.trim() || `code ${output.code}`}`);
          }
          throw new Error("The agent took too long to list its models.");
        } finally {
          await kill(device, process.id);
        }
      },

      async start(turn) {
        const { mode = DEFAULT_MODE } = turn.options;
        if (!MODES.includes(mode)) throw new Error(`This agent has no mode called ${mode}. Pick one of: ${MODES.join(", ")}.`);
        const process = await spawn(turn.device, { ...commandOf(turn.options), cwd: turn.cwd, signed: turn.signed });
        await write(turn.device, process.id, line(INITIALIZE));
        return {
          device: turn.device,
          process: process.id,
          native_id: turn.native_id,
          cwd: turn.cwd,
          model: turn.model,
          prompt: turn.prompt,
          instructions: turn.context.map((part) => `# ${part.source}\n\n${part.text}`).join("\n\n"),
          acp_session: null,
          can_load: false,
          mode,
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

        const prompt = async () => {
          const texts = state.instructions ? [`<instructions>\n${state.instructions}\n</instructions>`, state.prompt] : [state.prompt];
          state.prompted = true;
          await send({
            id: PROMPT_ID,
            method: "session/prompt",
            params: { sessionId: state.acp_session, prompt: texts.map((text) => ({ type: "text", text })) },
          });
        };

        for (const message of output.lines.map(parse)) {
          if (!message) continue;
          const { id, method, params, result } = message;

          if (!method) {
            if (message.error) return end({ type: "error", message: message.error.message });
            if (id === INITIALIZE_ID) {
              state.can_load = result.agentCapabilities?.loadSession === true;
              const load = state.native_id && state.can_load;
              await send({
                id: SESSION_ID,
                method: load ? "session/load" : "session/new",
                params: { cwd: state.cwd, mcpServers: [], ...(load ? { sessionId: state.native_id } : {}) },
              });
            } else if (id === SESSION_ID) {
              state.acp_session = result?.sessionId ?? state.native_id;
              // An agent that can't load a session has nothing to come back to. `session` then sends the conversation again.
              state.native_id = state.can_load ? state.acp_session : null;
              const model = (result?.configOptions ?? []).find((option: Json) => option.category === "model");
              if (state.model && model) {
                await send({
                  id: MODEL_ID,
                  method: "session/set_config_option",
                  params: { sessionId: state.acp_session, configId: model.id, value: state.model },
                });
              } else if (state.model) {
                return end({ type: "error", message: "This agent doesn't let you pick a model." });
              } else {
                await prompt();
              }
            } else if (id === MODEL_ID) {
              await prompt();
            } else if (id === PROMPT_ID) {
              if (result.stopReason === "cancelled") return end({ type: "done", status: "interrupted" });
              if (result.stopReason === "end_turn") return end({ type: "done", status: "completed" });
              return end({ type: "error", message: `The agent stopped early: ${result.stopReason}.` });
            }
            continue;
          }

          if (id !== undefined) {
            if (method === "session/request_permission" && isQuestion(params)) {
              const choices = params.options.map((option: Json) => `- ${option.name}`).join("\n");
              events.push({ type: "delta", channel: "text", text: `\n\n${params.toolCall.title}\n\n${choices}\n\n` });
              await send({ id, result: { outcome: { outcome: "cancelled" } } });
            } else if (method === "session/request_permission") {
              const known = state.tools[params.toolCall.toolCallId];
              const isAllowed = state.mode === "full-access"
                || (state.mode === "auto-accept-edits" && EDITS.includes(params.toolCall.kind ?? known?.kind));
              const option = isAllowed ? allowOption(params.options) : undefined;
              if (option) {
                await send({ id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
                continue;
              }
              const request = `acp-${id}`;
              state.asked[request] = { id, options: params.options };
              events.push({
                type: "approval_request",
                id: request,
                title: params.toolCall.title ?? known?.name ?? "Use a tool",
                detail: { input: params.toolCall.rawInput ?? known?.input ?? null, content: params.toolCall.content ?? null },
              });
            } else {
              await send({ id, error: { code: -32601, message: "Not supported" } });
            }
            continue;
          }

          // Loading a session plays back its old messages. Only what comes after our prompt is new.
          if (method !== "session/update" || !state.prompted) continue;
          const { update } = params;
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            events.push({ type: "delta", channel: "text", text: update.content.text });
          } else if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
            events.push({ type: "delta", channel: "thinking", text: update.content.text });
          } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            const known = state.tools[update.toolCallId] ?? { name: "tool", kind: null, input: null, started: false };
            const tool = { ...known, name: update.title ?? known.name, kind: update.kind ?? known.kind, input: update.rawInput ?? known.input };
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
          else events.push({ type: "error", message: output.stderr.trim() || `The agent stopped with code ${output.code}.` });
        }
        return { state, events };
      },

      async answer({ state, id, allow, signed }) {
        const { [id]: request, ...asked } = state.asked;
        // Only ever allows this one time. An agent's "always allow" would skip the person next time.
        const kinds = allow ? ["allow_once"] : ["reject_once", "reject_always"];
        const option = request.options.find((candidate: Json) => kinds.includes(candidate.kind));
        if (allow && !option) throw new Error("This agent can't be allowed just once.");
        const outcome = option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
        await write(state.device, state.process, line({ id: request.id, result: { outcome } }), { signed });
        return { ...state, asked };
      },

      kill: (state) => kill(state.device, state.process),

      async interrupt(state) {
        if (!state.acp_session) {
          await kill(state.device, state.process);
        } else {
          await write(state.device, state.process, line({ method: "session/cancel", params: { sessionId: state.acp_session } }));
          for (const request of Object.values(state.asked) as Json[]) {
            await write(state.device, state.process, line({ id: request.id, result: { outcome: { outcome: "cancelled" } } }));
          }
        }
        return { ...state, asked: {}, interrupted: true };
      },
    });
  },
} satisfies OnePlugin;
