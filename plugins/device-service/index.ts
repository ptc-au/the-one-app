/// <reference path="../plugin-api.d.ts" />

const LOGS_KEPT = 500;

export default {
  id: "device-service",
  async setup(ctx) {
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY, thing_id TEXT NOT NULL, at INTEGER NOT NULL, line TEXT NOT NULL)`);

    async function log(thing_id: string, lines: string[]) {
      for (const line of lines) {
        await ctx.db.exec("INSERT INTO logs (thing_id, at, line) VALUES (?, ?, ?)", [thing_id, Date.now(), line]);
      }
      if (lines.length) {
        await ctx.db.exec("DELETE FROM logs WHERE thing_id = ? AND id <= (SELECT max(id) FROM logs WHERE thing_id = ?) - ?",
          [thing_id, thing_id, LOGS_KEPT],
        );
      }
    }

    // The code's `tools()` says what it offers.
    async function toolsOf(thing: Thing, code: string, actor: Call["actor"]) {
      const listed = await ctx.code.run({ thing_id: thing.id, source: code, method: "tools", input: null, actor });
      if (listed.status !== "done") throw new Error(`The code didn't load: ${listed.error ?? "tools() must not wait"}`);
      return (listed.value ?? []).map((tool: Json) => ({
        name: tool.name, description: tool.description, input_schema: tool.input_schema ?? { type: "object" }, permission: "use",
      }));
    }

    // Tools show as soon as there is code, so an agent can find them before the device is set up. Once the service is
    // on its device, the tools stay those of the code there: only an install changes them.
    async function publishTools(thing: Thing, actor: Call["actor"]) {
      if (thing.config.installed_at) return;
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
      const signed = await ctx.sign.request({
        kind: "InstallDeviceService",
        device: config.device,
        payload: { thing_id: thing.id, device: config.device, code: config.code, helper: config.helper ?? null },
      });
      await ctx.device.native.install(config.device, signed);
      await ctx.tool.sync(thing.id, tools, "call_tool");
      await ctx.thing.update(thing.id, { config: { ...change, installed_at: Date.now() } });
      return { device: config.device, tools: tools.map((tool: { name: string }) => tool.name) };
    }

    // What a person has to do before this service can answer.
    function notReady({ title, config }: Thing) {
      const where = config.helper?.platform === "macos" ? "Mac" : "device";
      return config.device ? `${title} isn't on your ${where} yet. Install it to use it.` : `Connect your ${where} to use ${title}.`;
    }

    // Core signs the call as the caller, and the device checks it against the caller's grant.
    async function call(thing: Thing, method: string, input: Json) {
      if (!thing.config.device || !thing.config.installed_at) throw new Error(notReady(thing));
      try {
        const result = await ctx.device.native.call(thing.config.device, { thing_id: thing.id, method, input: input ?? null });
        await log(thing.id, result.logs);
        return result.value;
      } catch (error: any) {
        await log(thing.id, [`error in ${method}: ${error.message}`]);
        throw error;
      }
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
          installed_at: { type: "integer" },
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
          description: "Sign a service's code and put it on its device. Pass code to change it first.",
          permission: "install",
          input_schema: { type: "object", properties: { code: { type: "string" } } },
          handler: ({ code }, { call }) => install(call, code === undefined ? {} : { code, source: null }),
        },
        {
          name: "device_service_update",
          description: "Get a service's code from its git source and put it on its device.",
          permission: "install",
          input_schema: { type: "object", properties: { ref: { type: "string" } } },
          async handler({ ref }, { call }) {
            const { thing } = call;
            if (!thing.config.source) throw new Error(`${thing.title} has no git source.`);
            const { url, path, signer } = thing.config.source;
            const wanted = ref ?? thing.config.source.ref;
            const fetched = await ctx.code.fetch({ url, ref: wanted, signer, path });
            return install(call, { code: fetched.code, source: { url, path, signer, ref: wanted, commit: fetched.commit } });
          },
        },
        {
          name: "device_service_remove",
          description: "Take a service off its device.",
          permission: "install",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing, actor } }) {
            if (!thing.config.device || !thing.config.installed_at) throw new Error(`${thing.title} isn't on a device.`);
            await ctx.device.native.remove(thing.config.device, thing.id);
            // Its tools stay in the catalog and say that it has to be installed.
            await publishTools(await ctx.thing.update(thing.id, { config: { installed_at: null } }), actor);
            return { removed: true };
          },
        },
        {
          name: "device_service_logs",
          description: "Read a service's latest log lines, oldest first.",
          permission: "edit",
          input_schema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: LOGS_KEPT } } },
          async handler({ limit }, { call: { thing } }) {
            const rows = await ctx.db.query("SELECT at, line FROM logs WHERE thing_id = ? ORDER BY id DESC LIMIT ?", [thing.id, limit ?? 100]);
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
