// What an app's code imports from "one" in its Dynamic Worker (`actor.ts`), as `core/runtime/js/runtime.js` gives
// it in the server's runtime. Plain ESM shipped as text: it's loaded only as a Dynamic Worker's module.
/** An app's Actor, as a Durable Object's class is made: with its state and its `env`. */
export class Actor {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
}

/** A refusal for what the caller asked or may do, which isn't a server error. */
export class RefusedError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "RefusedError";
    if (status) {
      this.code = status.code;
      this.reason = status.reason;
    }
  }
}

/** An AIP-193 error a caller may retry. */
export class StatusError extends Error {
  constructor({ code, reason, message }) {
    super(message);
    this.name = "StatusError";
    this.code = code;
    this.reason = reason;
  }
}

/** A tool's answer with pictures after it, as MCP's content: `structuredContent`, then an image block for each. */
export class ToolResult {
  constructor(structuredContent, images) {
    this.structuredContent = structuredContent;
    this.images = images;
  }
}

export const CATEGORIES = Object.freeze(["Connectors", "Privacy & Security", "Data", "AI", "Agent tools", "Devices", "Developer tools", "Utilities", "Admin"]);
let written = 0;
export const query = (def) => Object.freeze({ ...def, kind: "query", written: written++ });
export const mutation = (def) => Object.freeze({ ...def, kind: "mutation", written: written++ });
export const defineApp = (def) => Object.freeze({ ...def });
export const schedule = (def) => Object.freeze({ ...def, kind: "schedule" });
export const onEvent = (def) => Object.freeze({ ...def, kind: "event" });
export const onHook = (def) => Object.freeze({ ...def, kind: "hook" });
export const webhook = (def) => Object.freeze({ ...def, kind: "webhook" });
