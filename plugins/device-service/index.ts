/// <reference path="../plugin-api.d.ts" />

const LOGS_KEPT = 500;
const MAX_LOG_LINES = 200;
// What Core says when the code doesn't export `tools`. That's allowed: the service just adds no tools.
const NO_TOOLS = /this code has no function tools$/m;
// The names Core takes in the catalog.
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const isObject = (value: Json) => typeof value === "object" && value !== null && !Array.isArray(value);

const SCHEMA_TYPES = ["string", "number", "integer", "boolean", "array", "object", "null"];
const SCHEMA_LIMITS = ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"];

// Refuses every schema that Core's `schema_problem` would, so bad code is never saved. Like Core, it allows a list of
// types, `true` or `false` as a schema, and keywords such as anyOf. It also refuses values no JSON Schema can have.
function checkSchema(schema: Json, where: string) {
  if (!isObject(schema)) throw new Error(`The ${where} must be an object.`);
  const need = (ok: boolean, key: string, what: string) => {
    if (!ok) throw new Error(`"${key}" in the ${where} must be ${what}.`);
  };
  const { type, properties, required, items, enum: choices } = schema;
  if (properties !== undefined) {
    need(isObject(properties), "properties", "an object");
    for (const [field, rule] of Object.entries(properties)) if (typeof rule !== "boolean") checkSchema(rule, `field '${field}' of the ${where}`);
  }
  if (type !== undefined) {
    const types = Array.isArray(type) ? type : [type];
    need(types.length > 0 && types.every((one) => SCHEMA_TYPES.includes(one)), "type", `one of ${SCHEMA_TYPES.join(", ")}, or a list of them`);
  }
  if (required !== undefined) need(Array.isArray(required) && required.every((field) => typeof field === "string"), "required", "a list of field names");
  if (choices !== undefined) need(Array.isArray(choices) && choices.length > 0, "enum", "a list with at least one value");
  for (const key of SCHEMA_LIMITS) if (schema[key] !== undefined) need(typeof schema[key] === "number", key, "a number");
  if (items !== undefined && typeof items !== "boolean") checkSchema(items, `items of the ${where}`);
}
// The `target` of a service that was taken off its device.
const REMOVED = "removed";
const CANT_INSTALL = "Doesn't work yet: Core can't ask your devices to sign.";
// Core's own reason, without its stack.
const reason = (error: Error) => error.message.split("\n")[0].replace(/^(Error: )+/, "");

export default {
  id: "device-service",
  async setup(ctx) {
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY, thing_id TEXT NOT NULL, at INTEGER NOT NULL, line TEXT NOT NULL)`);
    // Kept here and not in the config, which an editor can change. Installing takes an admin.
    await ctx.db.exec("CREATE TABLE IF NOT EXISTS installs (thing_id TEXT PRIMARY KEY, target TEXT NOT NULL)");

    // What an admin agreed to when they installed it. With another device or helper it has to be installed again.
    const targetOf = ({ device, helper }: Json) => JSON.stringify([device ?? null, helper?.name ?? null, helper?.sha256 ?? null, helper?.signer ?? null]);

    async function isInstalled(thing: Thing): Promise<boolean> {
      const [row] = await ctx.db.query("SELECT target FROM installs WHERE thing_id = ?", [thing.id]);
      return row?.target === targetOf(thing.config);
    }

    const isBundled = ({ config }: Thing) => !!config.device && !!config.helper?.name && !config.source;

    // A signed helper that is already on the Mac needs no install: the device only starts helpers its owner signed, and
    // never runs this Thing's code. Code from git, a service that was installed before (its row no longer matches), and
    // one that was removed all still need an admin to install them.
    async function canCall(thing: Thing): Promise<boolean> {
      const [row] = await ctx.db.query("SELECT target FROM installs WHERE thing_id = ?", [thing.id]);
      return row ? row.target === targetOf(thing.config) : isBundled(thing);
    }

    // This never fails. The work it writes about is already done, and an error here would make someone do it twice.
    async function log(thing_id: string, lines: string[]) {
      try {
        for (const line of lines) {
          await ctx.db.exec("INSERT INTO logs (thing_id, at, line) VALUES (?, ?, ?)", [thing_id, Date.now(), line]);
        }
        if (lines.length) {
          await ctx.db.exec("DELETE FROM logs WHERE thing_id = ? AND id <= (SELECT max(id) FROM logs WHERE thing_id = ?) - ?",
            [thing_id, thing_id, LOGS_KEPT],
          );
        }
      } catch {}
    }

    // The code's `tools()` says what it offers.
    async function toolsOf(thing: Thing, code: string, actor: Call["actor"]) {
      const listed = await ctx.code.run({ thing_id: thing.id, source: code, method: "tools", input: null, actor });
      if (listed.status === "failed" && NO_TOOLS.test(listed.error ?? "")) return [];
      if (listed.status !== "done") throw new Error(`The code didn't load: ${listed.error ?? "tools() must not wait"}`);
      // Checked here, so code with a bad list is refused before it's saved.
      if (!Array.isArray(listed.value) || !listed.value.every(isObject)) throw new Error("tools() must return a list of tools, like [{ name, description, input_schema }].");
      const tools = listed.value.map((tool: Json) => ({
        name: tool.name, description: tool.description, input_schema: tool.input_schema ?? { type: "object" }, permission: "use",
      }));
      const names = tools.map((tool: { name: string }) => tool.name);
      if (names.some((name: unknown) => typeof name !== "string" || !name.trim())) throw new Error("Every tool in tools() needs a name.");
      const bad = names.find((name: string) => !TOOL_NAME.test(name));
      if (bad) throw new Error(`"${bad}" can't be a tool's name. Use 1 to 64 letters, digits, _ and -.`);
      const twice = names.find((name: string, index: number) => names.indexOf(name) !== index);
      if (twice) throw new Error(`tools() lists ${twice} twice.`);
      for (const tool of tools) checkSchema(tool.input_schema, `input_schema of ${tool.name}`);
      return tools;
    }

    // Tools show as soon as there is code, so an agent can find them before the device is set up. Once the service is
    // on its device, the tools stay those of the code there: only an install changes them.
    async function publishTools(thing: Thing, actor: Call["actor"]) {
      if (await isInstalled(thing)) return;
      try {
        await ctx.tool.sync(thing.id, thing.config.code ? await toolsOf(thing, thing.config.code, actor) : [], "call_tool");
      } catch (error: any) {
        // Nobody is waiting for this answer, so it goes in the logs. The tools stay as they were.
        await log(thing.id, [`error: ${error.message}`]);
      }
    }

    async function codeChanged({ thing_id, type_id }: Json, { call: { actor } }: Ctx) {
      if (type_id !== "device-service") return;
      const thing = await ctx.thing.get(thing_id);
      if (thing) await publishTools(thing, actor);
    }
    ctx.event.on("thing.created", codeChanged);
    ctx.event.on("thing.updated", (event, call) => (event.changed.includes("code") ? codeChanged(event, call) : undefined));

    // Events only cover what changes from now on. This catches services that were made before this plugin was running.
    // It's a job because a plugin can't use its own Things until setup is done.
    ctx.jobs.on("device-service.publish", async (_payload, { call: { actor } }) => {
      for (const thing of await ctx.thing.list({ type_id: "device-service" })) await publishTools(thing, actor);
    });
    await ctx.jobs.schedule({ name: "device-service.publish", key: "all", at: Date.now(), payload: null });

    // The signature covers the device, the code and the helper's hash. Change any of them and the device refuses it.
    async function install({ thing, actor }: Call, change: Json) {
      const config = { ...thing.config, ...change };
      if (!config.code) throw new Error(`${thing.title} has no code yet.`);
      if (!config.device) throw new Error(notReady(thing));
      // Before anything is signed, so broken code never reaches the device.
      const tools = await toolsOf(thing, config.code, actor);
      try {
        const signed = await ctx.sign.request({
          kind: "InstallDeviceService",
          device: config.device,
          payload: { thing_id: thing.id, device: config.device, code: config.code, helper: config.helper ?? null },
        });
        await ctx.device.native.install(config.device, signed);
      } catch (error: any) {
        throw new Error(`${thing.title} wasn't installed. ${reason(error)}`);
      }
      // First, so this always knows what's on the device, even when one of the next steps fails.
      await ctx.db.exec("INSERT OR REPLACE INTO installs (thing_id, target) VALUES (?, ?)", [thing.id, targetOf(config)]);
      await ctx.tool.sync(thing.id, tools, "call_tool");
      await ctx.thing.update(thing.id, { config: change });
      return { device: config.device, tools: tools.map((tool: { name: string }) => tool.name) };
    }

    // Why this service can't answer yet. It doesn't name device_service_install: Core can't ask a device to sign yet, so
    // an agent that tried it would only fail and try again.
    function notReady({ title, config }: Thing) {
      const where = config.helper?.platform === "macos" ? "Mac" : "device";
      return config.device ? `${title} isn't installed on your ${where}, so its tools can't run. Trying again won't help.` : `${title} has no ${where} to run on yet. Set one in its settings.`;
    }

    // Core signs the call as the caller, and the device checks it against the caller's grant.
    async function call(thing: Thing, method: string, input: Json) {
      if (!(await canCall(thing))) throw new Error(notReady(thing));
      // Only the Thing's own code applies this limit, and a bundled helper is called without it.
      if (!(await isInstalled(thing)) && thing.config.lists?.length) {
        throw new Error(`${thing.title} is limited to some lists, and that only works once it's installed. Trying again won't help.`);
      }
      let answer: Json;
      try {
        answer = await ctx.device.native.call(thing.config.device, { thing_id: thing.id, method, input: input ?? null });
      } catch (error: any) {
        await log(thing.id, [`error in ${method}: ${error.message}`]);
        throw error;
      }
      // A helper gives its answer as it is. A device that runs the service's code gives what it logged too.
      if (!Array.isArray(answer?.logs) || !("value" in answer)) return answer;
      await log(thing.id, answer.logs);
      return answer.value;
    }

    ctx.thing.register({
      type_id: "device-service",
      title: "Device Service",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "use", title: "Use its tools", role: "member" },
        { permission: "edit", title: "Change its code and read its logs", role: "editor" },
        { permission: "install", title: "Put it on its device", role: "admin" },
      ],
      config_schema: {
        type: "object",
        properties: {
          device: { type: "string", description: "The device it runs on. Empty until you connect one." },
          code: { type: "string" },
          lists: { type: "array", items: { type: "string" }, description: "The only lists its code may use. Leave out for all of them." },
          helper: {
            type: "object",
            properties: { name: { type: "string" }, platform: { type: "string" }, sha256: { type: "string" }, signer: { type: "string" } },
            required: ["name", "platform"],
          },
          source: {
            type: "object",
            properties: {
              url: { type: "string" }, ref: { type: "string" }, path: { type: "string" }, signer: { type: "string" }, commit: { type: "string" },
            },
            required: ["url", "ref", "path", "signer"],
          },
        },
      },
      tools: [
        {
          name: "device_service_call",
          description: "Call one function of a service on its device.",
          permission: "use",
          input_schema: { type: "object", properties: { method: { type: "string" }, input: {} }, required: ["method"] },
          handler: ({ method, input }, { call: { thing } }) => call(thing, method, input),
        },
        {
          name: "device_service_install",
          description: `Sign a service's code and put it on its device. Pass code to change it first. ${CANT_INSTALL}`,
          permission: "install",
          input_schema: { type: "object", properties: { code: { type: "string" } } },
          handler: ({ code }, { call }) => install(call, code == null ? {} : { code, source: null }),
        },
        {
          name: "device_service_update",
          description: "Get a service's code from its git source and put it on its device. Doesn't work yet: Core can't get code from git.",
          permission: "install",
          input_schema: { type: "object", properties: { ref: { type: "string" } } },
          async handler({ ref }, { call }) {
            const { thing } = call;
            if (!thing.config.source) throw new Error(`${thing.title} has no git source.`);
            const { url, path, signer } = thing.config.source;
            const wanted = ref ?? thing.config.source.ref;
            const fetched = await ctx.code.fetch({ url, ref: wanted, signer, path }).catch((error: any) => {
              throw new Error(`${thing.title} wasn't updated, and nothing changed. ${reason(error)}`);
            });
            return install(call, { code: fetched.code, source: { url, path, signer, ref: wanted, commit: fetched.commit } });
          },
        },
        {
          name: "device_service_remove",
          description: "Take a service off its device. Doesn't work yet: Core can't remove code from a device.",
          permission: "install",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing, actor } }) {
            const [row] = await ctx.db.query("SELECT target FROM installs WHERE thing_id = ?", [thing.id]);
            if (row ? row.target === REMOVED : !isBundled(thing)) throw new Error(`${thing.title} isn't on a device.`);
            // The device it was put on, also when its settings name another one now.
            await ctx.device.native.remove(row ? JSON.parse(row.target)[0] : thing.config.device, thing.id);
            // The row stays, so a bundled helper that someone removed can't be called again until it's installed.
            await ctx.db.exec("INSERT OR REPLACE INTO installs (thing_id, target) VALUES (?, ?)", [thing.id, REMOVED]);
            // Its tools stay in the catalog and say that it has to be installed.
            await publishTools(thing, actor);
            return { removed: true };
          },
        },
        {
          name: "device_service_logs",
          description: "Read a service's latest log lines, oldest first.",
          permission: "edit",
          input_schema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: MAX_LOG_LINES } } },
          async handler({ limit }, { call: { thing } }) {
            const rows = await ctx.db.query("SELECT at, line FROM logs WHERE thing_id = ? ORDER BY id DESC LIMIT ?", [thing.id, limit ?? 50]);
            return rows.reverse();
          },
        },
      ],
      methods: {
        call_tool: { permission: "use", handler: ({ tool, input }, { call: { thing } }) => call(thing, tool, input) },
      },
    });
  },
} satisfies OnePlugin;
