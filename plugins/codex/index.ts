/// <reference path="../plugin-api.d.ts" />

// Talks to `codex app-server` over JSON lines. `codex exec` can't ask for approval, so it isn't used.

const COMMAND = "codex";
const MODELS_TIMEOUT_MS = 30_000;
const INITIALIZE_ID = 1;
const THREAD_ID = 2;
const TURN_ID = 3;
const INTERRUPT_ID = 4;

/** The reviewer is always set. Without it Codex keeps the last turn's, or picks its own reviewer over the person. */
const MODES: Record<string, { sandbox: string; approvalPolicy: string; approvalsReviewer: string }> = {
  "approval-required": { sandbox: "read-only", approvalPolicy: "untrusted", approvalsReviewer: "user" },
  "auto-accept-edits": { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" },
  auto: { sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" },
  "full-access": { sandbox: "danger-full-access", approvalPolicy: "never", approvalsReviewer: "user" },
  // Codex has no mode for planning, so a plan gets the strictest settings.
  plan: { sandbox: "read-only", approvalPolicy: "untrusted", approvalsReviewer: "user" },
};

/** What a session runs in when nobody picked a mode. */
const DEFAULT_MODE = "full-access";

const INITIALIZE = {
  id: INITIALIZE_ID,
  method: "initialize",
  params: { clientInfo: { name: "the-one-app", title: "the One App", version: "0.1.0" }, capabilities: null },
};

const line = (message: Json) => `${JSON.stringify(message)}\n`;

function parse(text: string): Json | null {
  try {
    return text.startsWith("{") ? JSON.parse(text) : null;
  } catch {
    return null; // A log line that only looks like a message.
  }
}

function toolStart(item: Json): DriverEvent | null {
  switch (item.type) {
    case "commandExecution": return { type: "tool_start", id: item.id, name: "shell", input: { command: item.command, cwd: item.cwd } };
    case "fileChange": return { type: "tool_start", id: item.id, name: "edit", input: { changes: item.changes } };
    case "mcpToolCall": return { type: "tool_start", id: item.id, name: `${item.server}.${item.tool}`, input: item.arguments };
    case "webSearch": return { type: "tool_start", id: item.id, name: "web search", input: { query: item.query } };
    default: return null;
  }
}

function toolEnd(item: Json): DriverEvent | null {
  switch (item.type) {
    case "commandExecution":
      return { type: "tool_end", id: item.id, ok: item.exitCode === 0, output: item.aggregatedOutput ?? "" };
    case "fileChange":
      return { type: "tool_end", id: item.id, ok: item.status === "completed", output: "" };
    case "mcpToolCall":
      return { type: "tool_end", id: item.id, ok: !item.error, output: item.error?.message ?? JSON.stringify(item.result) };
    case "webSearch":
      return { type: "tool_end", id: item.id, ok: true, output: "" };
    default:
      return null;
  }
}

export default {
  id: "codex",
  setup(ctx) {
    const { spawn, read, write, kill } = ctx.device.process;

    ctx.contract.provide("SessionDriver", "codex", {
      describe: async () => ({
        title: "Codex",
        options_schema: {
          type: "object",
          properties: {
            effort: { enum: ["low", "medium", "high", "xhigh"], title: "Effort" },
            mode: { enum: Object.keys(MODES), default: DEFAULT_MODE, title: "When to ask first" },
          },
        },
      }),

      async models({ device }) {
        const process = await spawn(device, { command: COMMAND, args: ["app-server"] });
        try {
          await write(device, process.id, line(INITIALIZE));
          const models: { id: string; title: string; efforts: string[] }[] = [];
          const deadline = Date.now() + MODELS_TIMEOUT_MS;
          while (Date.now() < deadline) {
            const output = await read(device, process.id, { wait_ms: 1000 });
            for (const message of output.lines.map(parse)) {
              if (!message || message.method) continue;
              if (message.error) throw new Error(`Codex said: ${message.error.message}`);
              if (message.id === INITIALIZE_ID) {
                await write(device, process.id, line({ method: "initialized" }) + line({ id: 2, method: "model/list", params: {} }));
                continue;
              }
              for (const model of message.result.data) {
                models.push({
                  id: model.id,
                  title: model.displayName,
                  efforts: model.supportedReasoningEfforts.map((option: Json) => option.reasoningEffort),
                });
              }
              if (!message.result.nextCursor) return models;
              await write(device, process.id, line({ id: message.id + 1, method: "model/list", params: { cursor: message.result.nextCursor } }));
            }
            if (output.exited) throw new Error(`Codex stopped: ${output.stderr.trim() || `code ${output.code}`}`);
          }
          throw new Error("Codex took too long to list its models.");
        } finally {
          await kill(device, process.id);
        }
      },

      async start(turn) {
        const { effort, mode = DEFAULT_MODE } = turn.options;
        if (!MODES[mode]) throw new Error(`Codex has no mode called ${mode}. Pick one of: ${Object.keys(MODES).join(", ")}.`);

        const process = await spawn(turn.device, { command: COMMAND, args: ["app-server"], cwd: turn.cwd, signed: turn.signed });
        await write(turn.device, process.id, line(INITIALIZE));
        const instructions = turn.context.map((part) => `# ${part.source}\n\n${part.text}`).join("\n\n");
        return {
          device: turn.device,
          process: process.id,
          native_id: turn.native_id,
          // Sent one after the other, as Codex answers each step.
          thread: {
            cwd: turn.cwd,
            model: turn.model,
            ...MODES[mode],
            developerInstructions: instructions || null,
          },
          input: { prompt: turn.prompt, effort: effort ?? null },
          turn_id: null,
          edits: {},
          asked: {},
          interrupted: false,
        };
      },

      async poll(previous) {
        const state: DriverState = { ...previous, edits: { ...previous.edits }, asked: { ...previous.asked } };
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
          const { id, method, params } = message;

          // An answer to one of our own requests. Codex numbers its requests from 0 too, but those have a method.
          if (!method) {
            if (id === INTERRUPT_ID) continue;
            if (message.error) return end({ type: "error", message: message.error.message });
            if (id === INITIALIZE_ID) {
              await send({ method: "initialized" });
              await send(state.native_id
                ? { id: THREAD_ID, method: "thread/resume", params: { threadId: state.native_id, ...state.thread } }
                : { id: THREAD_ID, method: "thread/start", params: state.thread });
            } else if (id === THREAD_ID) {
              state.native_id = message.result.thread.id;
              await send({
                id: TURN_ID,
                method: "turn/start",
                params: {
                  threadId: state.native_id,
                  effort: state.input.effort,
                  input: [{ type: "text", text: state.input.prompt, text_elements: [] }],
                },
              });
            } else if (id === TURN_ID) {
              state.turn_id = message.result.turn.id;
              if (state.interrupted) {
                await send({ id: INTERRUPT_ID, method: "turn/interrupt", params: { threadId: state.native_id, turnId: state.turn_id } });
              }
            }
            continue;
          }

          if (id !== undefined) {
            const request = `codex-${id}`;
            if (method === "item/commandExecution/requestApproval") {
              state.asked[request] = { id };
              events.push({
                type: "approval_request",
                id: request,
                title: params.reason ?? "Run a command",
                detail: { command: params.command, cwd: params.cwd, network: params.networkApprovalContext ?? null },
              });
            } else if (method === "item/fileChange/requestApproval") {
              state.asked[request] = { id };
              events.push({
                type: "approval_request",
                id: request,
                title: params.reason ?? "Change files",
                detail: { changes: state.edits[params.itemId] ?? null, folder: params.grantRoot ?? null },
              });
            } else if (method === "item/permissions/requestApproval") {
              state.asked[request] = { id, permissions: params.permissions };
              events.push({
                type: "approval_request",
                id: request,
                title: params.reason ?? "Get more access",
                detail: { permissions: params.permissions, cwd: params.cwd },
              });
            } else {
              await send({ id, error: { code: -32601, message: "Not supported" } });
            }
            continue;
          }

          // Codex's own subagents have their own threads. Only this session's thread is shown.
          if (params?.threadId && params.threadId !== state.native_id) continue;
          if (method === "item/agentMessage/delta") {
            events.push({ type: "delta", channel: "text", text: params.delta });
          } else if (method === "item/reasoning/summaryTextDelta") {
            events.push({ type: "delta", channel: "thinking", text: params.delta });
          } else if (method === "item/started") {
            // An approval for an edit doesn't say what the edit is, so it's kept to show the person.
            if (params.item.type === "fileChange") state.edits[params.item.id] = params.item.changes;
            const event = toolStart(params.item);
            if (event) events.push(event);
          } else if (method === "item/completed") {
            delete state.edits[params.item.id];
            const event = toolEnd(params.item);
            if (event) events.push(event);
            if (params.item.type === "agentMessage") events.push({ type: "delta", channel: "text", text: "\n\n" });
          } else if (method === "turn/completed") {
            const { status, error } = params.turn;
            if (status === "failed") return end({ type: "error", message: error?.message ?? "Codex couldn't finish this turn." });
            return end({ type: "done", status: status === "interrupted" ? "interrupted" : "completed" });
          }
        }

        if (output.exited) {
          if (state.interrupted) events.push({ type: "done", status: "interrupted" });
          else events.push({ type: "error", message: output.stderr.trim() || `Codex stopped with code ${output.code}.` });
        }
        return { state, events };
      },

      async answer({ state, id, allow, signed }) {
        const { [id]: request, ...asked } = state.asked;
        // Extra access is granted for this turn only. Granting nothing is how Codex is told no.
        const result = request.permissions
          ? { permissions: allow ? request.permissions : {}, scope: "turn" }
          : { decision: allow ? "accept" : "decline" };
        await write(state.device, state.process, line({ id: request.id, result }), { signed });
        return { ...state, asked };
      },

      kill: (state) => kill(state.device, state.process),

      async interrupt(state) {
        if (state.turn_id) {
          await write(state.device, state.process, line({
            id: INTERRUPT_ID, method: "turn/interrupt", params: { threadId: state.native_id, turnId: state.turn_id },
          }));
        }
        return { ...state, interrupted: true };
      },
    });
  },
} satisfies OnePlugin;
