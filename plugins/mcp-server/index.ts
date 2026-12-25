/// <reference path="../plugin-api.d.ts" />

const PROTOCOL_VERSION = "2025-06-18";
const TIMEOUT_MS = 60_000;
// The config keys that say which server this is and how to reach it.
const SETTINGS = ["transport", "url", "auth", "device", "command", "args"];

type Request = (method: string, params: Json) => Promise<Json>;

const INITIALIZE = {
  protocolVersion: PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: "the-one-app", version: "0.1.0" },
};

function unwrap(message: Json): Json {
  if (message.error) throw new Error(`The MCP server said: ${message.error.message}`);
  return message.result;
}

function parse(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`This doesn't look like an MCP server. It answered: ${text.trim().slice(0, 200) || "nothing"}`);
  }
}

// An HTTP server may answer with plain JSON or with an event stream.
function findAnswer(response: HttpResponse, id: number): Json {
  if (response.status >= 400) throw new Error(`The MCP server answered ${response.status}: ${response.body.slice(0, 300)}`);
  if (!(response.headers["content-type"] ?? "").includes("text/event-stream")) return parse(response.body);
  for (const event of response.body.replaceAll("\r\n", "\n").split("\n\n")) {
    const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) continue;
    const message = parse(data);
    if (message.id === id && !message.method) return message;
  }
  throw new Error("The MCP server closed the stream without an answer.");
}

export default {
  id: "mcp-server",
  setup(ctx) {
    async function withHttp<T>(thing: Thing, use: (request: Request) => Promise<T>): Promise<T> {
      const { url, auth } = thing.config;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      if (auth) {
        headers[(auth.header ?? "authorization").toLowerCase()] = `${auth.prefix ?? "Bearer "}${await ctx.secret(auth.connection)}`;
      }

      let next_id = 1;
      const post = (body: Json) => ctx.http.fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      const request: Request = async (method, params) => {
        const id = next_id++;
        const response = await post({ jsonrpc: "2.0", id, method, params });
        const session = response.headers["mcp-session-id"];
        if (session) headers["mcp-session-id"] = session;
        return unwrap(findAnswer(response, id));
      };

      const hello = await request("initialize", INITIALIZE);
      headers["mcp-protocol-version"] = hello.protocolVersion;
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
      try {
        return await use(request);
      } finally {
        // Closing is a courtesy, so a failure here doesn't lose the answer.
        if (headers["mcp-session-id"]) await ctx.http.fetch(url, { method: "DELETE", headers }).catch(() => {});
      }
    }

    async function withStdio<T>(thing: Thing, use: (request: Request) => Promise<T>): Promise<T> {
      const { device, command, args } = thing.config;
      const process = await ctx.device.process.spawn(device, { command, args: args ?? [] });
      const write = (message: Json) => ctx.device.process.write(device, process.id, `${JSON.stringify(message)}\n`);

      let next_id = 1;
      const request: Request = async (method, params) => {
        const id = next_id++;
        await write({ jsonrpc: "2.0", id, method, params });
        const deadline = Date.now() + TIMEOUT_MS;
        while (Date.now() < deadline) {
          const output = await ctx.device.process.read(device, process.id, { wait_ms: 1000 });
          for (const line of output.lines) {
            if (!line.startsWith("{")) continue;
            let message: Json;
            try {
              message = JSON.parse(line);
            } catch {
              continue; // A log line that only looks like a message.
            }
            if (message.id === id && !message.method) return unwrap(message);
            // This client offers nothing for a server to call, so it says no and the server isn't left waiting.
            if (message.method && message.id !== undefined) {
              await write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported" } });
            }
          }
          if (output.exited) throw new Error(`${command} stopped: ${output.stderr.trim().slice(-500) || "it didn't say why"}`);
        }
        throw new Error(`${command} took too long to answer.`);
      };

      try {
        await request("initialize", INITIALIZE);
        await write({ jsonrpc: "2.0", method: "notifications/initialized" });
        return await use(request);
      } finally {
        await ctx.device.process.kill(device, process.id);
      }
    }

    // Each use opens a new connection, so nothing is left running or signed in between calls.
    function connect<T>(thing: Thing, use: (request: Request) => Promise<T>): Promise<T> {
      return thing.config.transport === "stdio" ? withStdio(thing, use) : withHttp(thing, use);
    }

    async function refresh(thing: Thing) {
      const found = await connect(thing, async (request) => {
        const tools = [];
        let cursor: string | undefined;
        do {
          const page: Json = await request("tools/list", cursor ? { cursor } : {});
          tools.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      });
      // A server's own "read only" label can't be trusted, so every tool needs the same permission.
      await ctx.tool.sync(
        thing.id,
        found.map((tool) => ({
          name: tool.name, description: tool.description ?? tool.title ?? "", input_schema: tool.inputSchema, permission: "use",
        })),
        "call_tool",
      );
      return { tools: found.map((tool) => tool.name) };
    }

    async function refreshById({ thing_id, type_id }: Json) {
      if (type_id !== "mcp-server") return;
      const thing = await ctx.thing.get(thing_id);
      if (thing) await refresh(thing);
    }
    ctx.event.on("thing.created", refreshById);
    ctx.event.on("thing.updated", async (event) => {
      if (SETTINGS.some((key) => event.changed.includes(key))) await refreshById(event);
    });

    ctx.thing.register({
      type_id: "mcp-server",
      title: "MCP Server",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "use", title: "Use its tools", role: "member" },
        { permission: "manage", title: "Change it", role: "admin" },
      ],
      config_schema: {
        type: "object",
        properties: {
          transport: { enum: ["http", "stdio"] },
          url: { type: "string", pattern: "^https://" },
          auth: {
            type: "object",
            description: "Which connected server-encrypted Thing to use, and how to send it.",
            properties: { connection: { type: "string" }, header: { type: "string" }, prefix: { type: "string" } },
            required: ["connection"],
          },
          device: { type: "string" },
          command: { type: "string" },
          args: { type: "array", items: { type: "string" } },
        },
        required: ["transport"],
        oneOf: [
          { properties: { transport: { const: "http" } }, required: ["url"] },
          { properties: { transport: { const: "stdio" } }, required: ["device", "command"] },
        ],
      },
      tools: [
        {
          name: "mcp_server_refresh",
          description: "Get the server's list of tools again.",
          permission: "manage",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) => refresh(thing),
        },
      ],
      methods: {
        call_tool: {
          permission: "use",
          async handler({ tool, input }, { call: { thing } }) {
            const result = await connect(thing, (request) => request("tools/call", { name: tool, arguments: input ?? {} }));
            if (result.isError) {
              const text = (result.content ?? []).filter((part: Json) => part.type === "text").map((part: Json) => part.text).join("\n");
              throw new Error(text || `${tool} failed.`);
            }
            return result.structuredContent ?? result.content;
          },
        },
      },
    });
  },
} satisfies OnePlugin;
