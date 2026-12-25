/// <reference path="../plugin-api.d.ts" />

const PROTOCOL_VERSION = "2025-06-18";
const TIMEOUT_MS = 60_000;
// A broken server could give pages forever.
const MAX_PAGES = 20;
const MAX_TOOLS = 500;
const MAX_NAME = 64;
// The config keys that say which server this is and how to reach it.
const SETTINGS = ["transport", "url", "auth", "device", "command", "args"];

type Request = (method: string, params: Json) => Promise<Json>;

const INITIALIZE = {
  protocolVersion: PROTOCOL_VERSION,
  capabilities: {},
  clientInfo: { name: "the-one-app", version: "0.1.0" },
};

function unwrap(message: Json): Json {
  if (message.error) throw new Error(`The MCP server said: ${message.error.message ?? JSON.stringify(message.error)}`);
  return message.result;
}

// A message is always an object. `null`, a number or a string is valid JSON too, but no MCP server sends one.
function parse(text: string): Json {
  let message: Json;
  try {
    message = JSON.parse(text);
  } catch {
    message = null;
  }
  if (!isObject(message)) throw new Error(`This doesn't look like an MCP server. It answered: ${text.trim().slice(0, 200) || "nothing"}`);
  return message;
}

// Claude refuses the whole tool list when one schema has a choice at its top level, so those are taken out. The server
// checks its own input anyway.
function cleanSchema(schema: Json): JsonSchema {
  const { oneOf, anyOf, allOf, ...rest } = isObject(schema) ? schema : {};
  return { ...rest, type: "object", properties: isObject(rest.properties) ? rest.properties : {} };
}

// Strict clients refuse the whole tool list over one name like "a.b/c d". So each tool gets a name they all take, and
// this gives back the server's own name for each of those.
function safeNames(names: string[]): Map<string, string> {
  const own = [...new Set(names)];
  const isSafe = (name: string) => name.length <= MAX_NAME && /^[A-Za-z0-9_-]+$/.test(name);
  // These come first, so a name that was fine never changes because another one had to.
  const safe = new Map(own.filter(isSafe).map((name) => [name, name]));
  for (const name of own.filter((name) => !isSafe(name))) {
    const clean = name.replace(/[^A-Za-z0-9_-]/g, "_");
    let free = clean.slice(0, MAX_NAME);
    for (let count = 2; safe.has(free); count++) free = `${clean.slice(0, MAX_NAME - `_${count}`.length)}_${count}`;
    safe.set(free, name);
  }
  return safe;
}

const isObject = (value: Json) => typeof value === "object" && value !== null && !Array.isArray(value);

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
        const header = (auth.header ?? "authorization").toLowerCase();
        // Only this header has a scheme. `x-api-key` and the like hold the bare key.
        const prefix = auth.prefix ?? (header === "authorization" ? "Bearer " : "");
        headers[header] = `${prefix}${await ctx.secret(auth.connection)}`;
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
      if (hello?.protocolVersion) headers["mcp-protocol-version"] = hello.protocolVersion;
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
      const process = await ctx.device.process.spawn(device, { command, args: args ?? [] }).catch((error: any) => {
        throw new Error(`${command} couldn't be started on ${device}. ${error.message.split("\n")[0]}`);
      });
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
        // It may have stopped by itself. A failure here must not hide the answer, or the real error.
        await ctx.device.process.kill(device, process.id).catch(() => {});
      }
    }

    // Each use opens a new connection, so nothing is left running or signed in between calls.
    async function connect<T>(thing: Thing, use: (request: Request) => Promise<T>): Promise<T> {
      const { transport, url, device, command } = thing.config;
      const isSet = (value: Json) => typeof value === "string" && value.trim() !== "";
      if (transport === "stdio") {
        if (!isSet(device) || !isSet(command)) throw new Error(`${thing.title} isn't set up yet. It needs a device and a command to run there.`);
        return withStdio(thing, use);
      }
      if (!isSet(url)) throw new Error(`${thing.title} isn't set up yet. It needs the url of its server.`);
      return withHttp(thing, use);
    }

    async function listTools(request: Request) {
      const found: Json[] = [];
      let cursor: string | undefined;
      for (let pages = 0; pages < MAX_PAGES && found.length <= MAX_TOOLS; pages++) {
        const page: Json = await request("tools/list", cursor ? { cursor } : {});
        if (!Array.isArray(page?.tools) || !page.tools.every(isObject)) throw new Error("The MCP server didn't give a list of tools.");
        if (page.tools.some((tool: Json) => typeof tool.name !== "string" || !tool.name.trim())) throw new Error("The MCP server listed a tool without a name.");
        found.push(...page.tools);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      return { found: found.slice(0, MAX_TOOLS), more: !!cursor || found.length > MAX_TOOLS };
    }

    // Nobody waits for a refresh after a change of settings, so what went wrong is kept where people can see it.
    async function refresh(thing: Thing) {
      try {
        const result = await syncTools(thing);
        if (thing.config.last_error) await ctx.thing.update(thing.id, { config: { last_error: null } });
        return result;
      } catch (error: any) {
        // Failing to save it mustn't hide the real error.
        await ctx.thing.update(thing.id, { config: { last_error: error.message.split("\n")[0] } }).catch(() => {});
        throw error;
      }
    }

    async function syncTools(thing: Thing) {
      const { found, more } = await connect(thing, listTools);
      const names = safeNames(found.map((tool) => tool.name));
      // Saved before the tools, so no tool is ever in the catalog without a way back to its own name.
      const renamed = Object.fromEntries([...names].filter(([name, own]) => name !== own));
      if (JSON.stringify(renamed) !== JSON.stringify(thing.config.renamed ?? {})) await ctx.thing.update(thing.id, { config: { renamed } });
      // A server's own "read only" label can't be trusted, so every tool needs the same permission.
      await ctx.tool.sync(
        thing.id,
        [...names].map(([name, own]) => {
          const tool = found.find((tool) => tool.name === own)!;
          return { name, description: tool.description ?? tool.title ?? "", input_schema: cleanSchema(tool.inputSchema), permission: "use" };
        }),
        "call_tool",
      );
      return { tools: [...names.keys()], ...(more ? { more } : {}) };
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
          transport: { enum: ["http", "stdio"], description: "Use http. stdio doesn't work yet: Core can't start programs on a device." },
          url: { type: "string", pattern: "^https://" },
          auth: {
            type: "object",
            description: "Which connected server-encrypted Thing to use, and how to send it.",
            properties: {
              connection: { type: "string" },
              header: { type: "string", description: "Authorization when left out." },
              prefix: { type: "string", description: "What goes before the secret. For Authorization that's \"Bearer \" when left out, and nothing for other headers." },
            },
            required: ["connection"],
          },
          device: { type: "string" },
          command: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          renamed: { type: "object", description: "The server's own name for each tool whose name had to change." },
          last_error: { type: "string", description: "Why its tools couldn't be read the last time." },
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
          description: "Get the server's list of tools again. Doesn't work yet for stdio servers: Core can't start programs on a device.",
          permission: "manage",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) => refresh(thing),
        },
      ],
      methods: {
        call_tool: {
          permission: "use",
          async handler({ tool, input }, { call: { thing } }) {
            const renamed = thing.config.renamed ?? {};
            const name = Object.hasOwn(renamed, tool) ? renamed[tool] : tool;
            const result = await connect(thing, (request) => request("tools/call", { name, arguments: input ?? {} }));
            if (!isObject(result)) throw new Error(`The MCP server gave no result for ${tool}.`);
            if (result.isError) {
              const text = (Array.isArray(result.content) ? result.content : []).filter((part: Json) => part?.type === "text").map((part: Json) => part.text).join("\n");
              throw new Error(text || `${tool} failed.`);
            }
            return result.structuredContent ?? result.content;
          },
        },
      },
    });
  },
} satisfies OnePlugin;
