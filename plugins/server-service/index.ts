/// <reference path="../plugin-api.d.ts" />

const LOGS_KEPT = 500;

export default {
  id: "server-service",
  async setup(ctx) {
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, thing_id TEXT NOT NULL, method TEXT NOT NULL, input TEXT NOT NULL, actor TEXT NOT NULL,
      status TEXT NOT NULL, snapshot TEXT, value TEXT, error TEXT, wake_at INTEGER, updated_at INTEGER NOT NULL)`);
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS logs (
      id INTEGER PRIMARY KEY, thing_id TEXT NOT NULL, run_id TEXT NOT NULL, at INTEGER NOT NULL, line TEXT NOT NULL)`);

    async function log(thing_id: string, run_id: string, lines: string[]) {
      for (const line of lines) {
        await ctx.db.exec("INSERT INTO logs (thing_id, run_id, at, line) VALUES (?, ?, ?, ?)", [thing_id, run_id, Date.now(), line]);
      }
      if (lines.length) {
        await ctx.db.exec("DELETE FROM logs WHERE thing_id = ? AND id <= (SELECT max(id) FROM logs WHERE thing_id = ?) - ?",
          [thing_id, thing_id, LOGS_KEPT],
        );
      }
    }

    // Runs the service. A run that has to wait is saved as PSB1 bytes, so it outlives a restart.
    async function run(thing: Thing, actor: Call["actor"], method: string, input: Json, saved?: { id: string; snapshot: string }) {
      if (!thing.config.code) throw new Error(`${thing.title} has no code yet.`);
      const id = saved?.id ?? crypto.randomUUID();
      const result = await ctx.code.run({
        thing_id: thing.id, source: thing.config.code, method, input, actor, snapshot: saved?.snapshot,
      });
      await log(thing.id, id, result.error ? [...result.logs, `error: ${result.error}`] : result.logs);

      if (result.status === "suspended") {
        await ctx.db.exec(`INSERT INTO runs (id, thing_id, method, input, actor, status, snapshot, wake_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'suspended', ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET snapshot = excluded.snapshot, wake_at = excluded.wake_at, updated_at = excluded.updated_at`,
          [id, thing.id, method, JSON.stringify(input ?? null), JSON.stringify(actor), result.snapshot, result.wake_at ?? null, Date.now()],
        );
        if (result.wake_at) {
          await ctx.jobs.schedule({ name: "server-service.wake", key: id, at: result.wake_at, payload: { run_id: id } });
        }
      } else if (saved) {
        await ctx.db.exec("UPDATE runs SET status = ?, snapshot = NULL, value = ?, error = ?, updated_at = ? WHERE id = ?",
          [result.status, JSON.stringify(result.value ?? null), result.error ?? null, Date.now(), id],
        );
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
    async function publishTools(thing: Thing, actor: Call["actor"]) {
      const result = await ctx.code.run({ thing_id: thing.id, source: thing.config.code, method: "tools", input: null, actor });
      if (result.status !== "done") throw new Error(`The code didn't load: ${result.error ?? "tools() must not wait"}`);
      const tools = (result.value ?? []).map((tool: Json) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema ?? { type: "object" },
        permission: "use",
      }));
      await ctx.tool.sync(thing.id, tools, "call_tool");
      return tools.map((tool: { name: string }) => tool.name);
    }

    async function setCode(thing: Thing, actor: Call["actor"], config: Json) {
      const tools = await publishTools({ ...thing, config: { ...thing.config, ...config } }, actor);
      await ctx.thing.update(thing.id, { config });
      return { tools };
    }

    // Code can also arrive without service_edit: with a new Thing, an import, or someone editing the config.
    async function codeChanged({ thing_id, type_id }: Json, { call: { actor } }: Ctx) {
      if (type_id !== "server-service") return;
      const thing = await ctx.thing.get(thing_id);
      if (!thing) return;
      if (!thing.config.code) return ctx.tool.sync(thing_id, [], "call_tool");
      try {
        await publishTools(thing, actor);
      } catch (error: any) {
        // Nobody is waiting for this answer, so it goes in the logs. The tools stay as they were.
        await log(thing_id, "tools", [`error: ${error.message}`]);
      }
    }
    ctx.event.on("thing.created", codeChanged);
    ctx.event.on("thing.updated", (event, call) => (event.changed.includes("code") ? codeChanged(event, call) : undefined));

    ctx.jobs.on("server-service.wake", async ({ run_id }) => {
      const [saved] = await ctx.db.query("SELECT * FROM runs WHERE id = ? AND status = 'suspended'", [run_id]);
      if (!saved) return;
      const thing = await ctx.thing.get(saved.thing_id);
      if (!thing) {
        await ctx.db.exec("DELETE FROM runs WHERE id = ?", [run_id]);
        return;
      }
      await run(thing, JSON.parse(saved.actor), saved.method, JSON.parse(saved.input), { id: run_id, snapshot: saved.snapshot });
    });

    ctx.http.serve("server-service", async (request, { call: { thing, actor } }) => {
      const result = await run(thing, actor, "fetch", request);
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
          description: "Get a service's code from its git source, after checking who signed it.",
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
          input_schema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: LOGS_KEPT } } },
          async handler({ limit }, { call: { thing } }) {
            const rows = await ctx.db.query("SELECT run_id, at, line FROM logs WHERE thing_id = ? ORDER BY id DESC LIMIT ?", [thing.id, limit ?? 100]);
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
      },
    });
  },
} satisfies OnePlugin;
