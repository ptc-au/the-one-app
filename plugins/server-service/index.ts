/// <reference path="../plugin-api.d.ts" />

const LOGS_KEPT = 500;
const MAX_LOG_LINES = 200;
const RUNS_KEPT = 200;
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
const NEVER_WAKES = "ctx.job.wait needs a time to carry on, like { at: Date.now() + 60000 }. Nothing else can wake a service yet.";

export default {
  id: "server-service",
  async setup(ctx) {
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, thing_id TEXT NOT NULL, method TEXT NOT NULL, input TEXT NOT NULL, actor TEXT NOT NULL,
      status TEXT NOT NULL, snapshot TEXT, value TEXT, error TEXT, wake_at INTEGER, updated_at INTEGER NOT NULL)`);
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY, thing_id TEXT NOT NULL, run_id TEXT NOT NULL, at INTEGER NOT NULL, line TEXT NOT NULL)`);

    // This never fails. The work it writes about is already done, and an error here would make someone do it twice.
    async function log(thing_id: string, run_id: string, lines: string[]) {
      try {
        for (const line of lines) {
          await ctx.db.exec("INSERT INTO logs (thing_id, run_id, at, line) VALUES (?, ?, ?, ?)", [thing_id, run_id, Date.now(), line]);
        }
        if (lines.length) {
          await ctx.db.exec("DELETE FROM logs WHERE thing_id = ? AND id <= (SELECT max(id) FROM logs WHERE thing_id = ?) - ?",
            [thing_id, thing_id, LOGS_KEPT],
          );
        }
      } catch {}
    }

    // Ends a run that waited. Only the latest ended runs of a service are kept. One that still waits always is.
    async function finish(thing_id: string, id: string, status: "done" | "failed", value: Json, error: string | null) {
      await ctx.db.exec("UPDATE runs SET status = ?, snapshot = NULL, wake_at = NULL, value = ?, error = ?, updated_at = ? WHERE id = ?",
        [status, JSON.stringify(value ?? null), error, Date.now(), id],
      );
      await ctx.db.exec(`DELETE FROM runs WHERE thing_id = ? AND status != 'suspended' AND id NOT IN (
           SELECT id FROM runs WHERE thing_id = ? AND status != 'suspended' ORDER BY updated_at DESC, rowid DESC LIMIT ?)`,
        [thing_id, thing_id, RUNS_KEPT],
      );
    }

    // Runs the service. A run that has to wait is saved as PSB1 bytes, so it outlives a restart.
    async function run(thing: Thing, actor: Call["actor"], method: string, input: Json, saved?: { id: string; snapshot: string }) {
      if (!thing.config.code) throw new Error(`${thing.title} has no code yet.`);
      const id = saved?.id ?? crypto.randomUUID();
      const step = await ctx.code.run({
        thing_id: thing.id, source: thing.config.code, method, input, actor, snapshot: saved?.snapshot,
      });
      // Saving a run that nothing wakes would leave it waiting for ever.
      const result: CodeRun = step.status === "suspended" && step.wake_at == null ? { status: "failed", error: NEVER_WAKES, logs: step.logs } : step;
      await log(thing.id, id, result.error ? [...result.logs, `error: ${result.error}`] : result.logs);

      if (result.status === "suspended") {
        await ctx.db.exec(`INSERT INTO runs (id, thing_id, method, input, actor, status, snapshot, wake_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'suspended', ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET snapshot = excluded.snapshot, wake_at = excluded.wake_at, updated_at = excluded.updated_at`,
          [id, thing.id, method, JSON.stringify(input ?? null), JSON.stringify(actor), result.snapshot, result.wake_at, Date.now()],
        );
        await ctx.jobs.schedule({ name: "server-service.wake", key: id, at: result.wake_at!, payload: { run_id: id } });
      } else if (saved) {
        await finish(thing.id, id, result.status, result.value, result.error ?? null);
      }
      return { id, ...result };
    }

    async function call(thing: Thing, actor: Call["actor"], method: string, input: Json) {
      const result = await run(thing, actor, method, input);
      if (result.status === "failed") throw new Error(result.error);
      if (result.status === "suspended") return { run_id: result.id, status: "suspended" };
      return result.value;
    }

    // A service exports `tools()` to say what it offers. Services without one still answer service_call.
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

    // The tools that setCode just read, for the `thing.updated` it causes. So `tools()` runs once for each save.
    const checked = new Map<string, { code: string; tools: Awaited<ReturnType<typeof toolsOf>> }>();

    // Broken code is refused before it's saved. Saving sends `thing.updated`, and that puts the tools in the catalog.
    async function setCode(thing: Thing, actor: Call["actor"], config: Json) {
      const tools = await toolsOf(thing, config.code, actor);
      // Code that stays the same sends no event, so nothing would use this.
      if (config.code !== thing.config.code) checked.set(thing.id, { code: config.code, tools });
      try {
        await ctx.thing.update(thing.id, { config });
      } catch (error) {
        checked.delete(thing.id);
        throw error;
      }
      return { tools: tools.map((tool: { name: string }) => tool.name) };
    }

    async function publishTools(thing: Thing, actor: Call["actor"]) {
      const { code } = thing.config;
      const known = checked.get(thing.id);
      checked.delete(thing.id);
      try {
        const tools = !code ? [] : known && known.code === code ? known.tools : await toolsOf(thing, code, actor);
        await ctx.tool.sync(thing.id, tools, "call_tool");
      } catch (error: any) {
        // Nobody is waiting for this answer, so it goes in the logs. The tools stay as they were.
        await log(thing.id, "tools", [`error: ${error.message}`]);
      }
    }

    // The one place that publishes tools after a change, whether it came from service_edit, an import or the config.
    async function codeChanged({ thing_id, type_id }: Json, { call: { actor } }: Ctx) {
      if (type_id !== "server-service") return;
      const thing = await ctx.thing.get(thing_id);
      if (thing) await publishTools(thing, actor);
    }
    ctx.event.on("thing.created", codeChanged);
    ctx.event.on("thing.updated", (event, call) => (event.changed.includes("code") || event.changed.includes("runtime") ? codeChanged(event, call) : undefined));

    // Events only cover what changes from now on. This catches services that were made before this plugin was running.
    // It's a job because a plugin can't use its own Things until setup is done.
    ctx.jobs.on("server-service.publish", async (_payload, { call: { actor } }) => {
      for (const thing of await ctx.thing.list({ type_id: "server-service" })) await publishTools(thing, actor);
    });
    await ctx.jobs.schedule({ name: "server-service.publish", key: "all", at: Date.now(), payload: null });

    ctx.jobs.on("server-service.wake", async ({ run_id }) => {
      const [saved] = await ctx.db.query("SELECT * FROM runs WHERE id = ? AND status = 'suspended'", [run_id]);
      if (!saved) return;
      try {
        const thing = await ctx.thing.get(saved.thing_id);
        if (!thing) {
          await ctx.db.exec("DELETE FROM runs WHERE id = ?", [run_id]);
          return;
        }
        await run(thing, JSON.parse(saved.actor), saved.method, JSON.parse(saved.input), { id: run_id, snapshot: saved.snapshot });
      } catch (error: any) {
        // It won't be woken again, so it can't stay "suspended".
        await finish(saved.thing_id, run_id, "failed", null, error.message);
        await log(saved.thing_id, run_id, [`error: ${error.message}`]);
      }
    });

    ctx.http.serve("server-service", async (request, { call: { thing, actor } }) => {
      if (!thing.config.code) throw new Error(`${thing.title} has no code yet.`);
      // Not through `run`: whoever asked for the page is gone by the time a run that waits would carry on.
      const result = await ctx.code.run({ thing_id: thing.id, source: thing.config.code, method: "fetch", input: request, actor });
      const error = result.status === "suspended" ? "fetch has to answer right away, so it can't use ctx.job.wait" : result.error;
      await log(thing.id, crypto.randomUUID(), error ? [...result.logs, `error: ${error}`] : result.logs);
      if (result.status === "done") return result.value;
      return {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: `${thing.title} couldn't answer. Its logs say why.`,
      };
    });

    ctx.thing.register({
      type_id: "server-service",
      title: "Server Service",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "view", title: "Open its pages", role: "viewer" },
        { permission: "use", title: "Use its tools", role: "member" },
        { permission: "edit", title: "Change its code and read its logs", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          code: { type: "string" },
          // Core runs "blood" as a program of its own, and only when an owner of the network wrote it.
          runtime: { type: "string", enum: ["psychoscript", "blood"] },
          // A screen in Blood, for any runtime. Core compiles it, and its calls come in through `ui_call`.
          ui_code: { type: "string" },
          source: {
            type: "object",
            properties: {
              url: { type: "string" }, ref: { type: "string" }, path: { type: "string" },
              signer: { type: "string" }, commit: { type: "string" }, following: { type: "boolean" },
            },
            required: ["url", "ref", "path", "signer"],
          },
        },
      },
      tools: [
        {
          name: "service_call",
          description: "Call one function of a service.",
          permission: "use",
          input_schema: { type: "object", properties: { method: { type: "string" }, input: {} }, required: ["method"] },
          handler: ({ method, input }, { call: { thing, actor } }) => call(thing, actor, method, input ?? null),
        },
        {
          name: "service_edit",
          description: "Replace a service's code. It stops following its git source.",
          permission: "edit",
          input_schema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
          handler({ code }, { call: { thing, actor } }) {
            const source = thing.config.source ? { ...thing.config.source, following: false } : null;
            return setCode(thing, actor, { code, source });
          },
        },
        {
          name: "service_update",
          description: "Get a service's code from its git source, after checking who signed it. Doesn't work yet: Core can't get code from git.",
          permission: "edit",
          input_schema: { type: "object", properties: { ref: { type: "string" } } },
          async handler({ ref }, { call: { thing, actor } }) {
            if (!thing.config.source) throw new Error(`${thing.title} has no git source.`);
            const { url, path, signer } = thing.config.source;
            const wanted = ref ?? thing.config.source.ref;
            const fetched = await ctx.code.fetch({ url, ref: wanted, signer, path });
            const source = { url, path, signer, ref: wanted, commit: fetched.commit, following: true };
            return { commit: fetched.commit, ...(await setCode(thing, actor, { code: fetched.code, source })) };
          },
        },
        {
          name: "service_logs",
          description: "Read a service's latest log lines, oldest first.",
          permission: "edit",
          input_schema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: MAX_LOG_LINES } } },
          async handler({ limit }, { call: { thing } }) {
            const rows = await ctx.db.query("SELECT run_id, at, line FROM logs WHERE thing_id = ? ORDER BY id DESC LIMIT ?", [thing.id, limit ?? 50]);
            return rows.reverse();
          },
        },
        {
          name: "service_runs",
          description: "List runs that are waiting, or that finished after waiting.",
          permission: "edit",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) =>
            ctx.db.query(`SELECT id, method, status, value, error, wake_at, updated_at, length(snapshot) AS snapshot_size
               FROM runs WHERE thing_id = ? ORDER BY updated_at DESC LIMIT 100`,
              [thing.id],
            ),
        },
      ],
      methods: {
        call_tool: { permission: "use", handler: ({ tool, input }, { call: { thing, actor } }) => call(thing, actor, tool, input) },
        ui_call: { permission: "use", handler: ({ method, input }, { call: { thing, actor } }) => call(thing, actor, method, input ?? null) },
      },
    });
  },
} satisfies OnePlugin;
