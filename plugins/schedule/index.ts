/// <reference path="../plugin-api.d.ts" />

const TIME = {
  cron: { type: "string", description: "Five fields, like \"0 9 * * 1-5\". For a prompt that repeats." },
  at: { type: "integer", description: "Milliseconds since 1970. For a prompt that runs once." },
  timezone: { type: "string", description: "Like Australia/Sydney. Needed with cron." },
};

const PLAN = {
  prompt: { type: "string" },
  ...TIME,
  driver: { type: "string" },
  device: { type: "string" },
  model: { type: "string" },
  options: { type: "object" },
  session_id: { type: "string", description: "Send to this session every time. Leave out to start a new one each time." },
};

function checkPlan(plan: Json) {
  if (!plan.prompt?.trim()) throw new Error("Write the prompt to send.");
  if (!plan.driver || !plan.device) throw new Error("Pick an agent and a device.");
  if ((plan.cron === undefined) === (plan.at === undefined)) throw new Error("Pick either cron or at.");
  if (plan.cron !== undefined && !plan.timezone) throw new Error("A repeating prompt needs a timezone.");
  if (plan.at !== undefined && plan.at <= Date.now()) throw new Error("That time has already passed.");
}

export default {
  id: "schedule",
  setup(ctx) {
    // The owner signs the whole plan: the words, the agent, the device and the time. The server can't change any of it.
    async function sign(thing_id: string, plan: Json): Promise<SignedCommand> {
      checkPlan(plan);
      return ctx.sign.request({ kind: "ScheduledPrompt", device: plan.device, payload: { schedule_id: thing_id, ...plan } });
    }

    async function arm(thing_id: string, signed: SignedCommand) {
      const { at, cron, timezone } = signed.payload;
      const { next_at } = await ctx.jobs.schedule({ name: "schedule.run", key: thing_id, at, cron, timezone, payload: { thing_id } });
      await ctx.thing.update(thing_id, { config: { signed, next_at, paused: false } });
      return { id: thing_id, next_at };
    }

    function planOf(thing: Thing): SignedCommand {
      if (!thing.config.signed) throw new Error(`${thing.title} has no plan yet. Set one with schedule_set.`);
      return thing.config.signed;
    }

    async function run(thing: Thing) {
      const signed = planOf(thing);
      const { prompt, session_id, driver, device, model, options } = signed.payload;
      let target = session_id;
      if (!target) {
        const session = await ctx.thing.create({
          type_id: "session",
          parent_id: thing.parent_id!,
          title: thing.title,
          config: { driver, device, ...(model ? { model } : {}), ...(options ? { options } : {}) },
          connections: (await ctx.thing.connections(thing.id)).map((connected) => connected.id),
        });
        target = session.id;
      }
      await ctx.thing.call(target, "session_send", { prompt, signed });
      return target;
    }

    ctx.jobs.on("schedule.run", async ({ thing_id }) => {
      const thing = await ctx.thing.get(thing_id);
      if (!thing || thing.config.paused) return;
      const result: Json = { last_run_at: Date.now(), last_error: null };
      try {
        result.last_session = await run(thing);
      } catch (error: any) {
        result.last_error = error.message;
      }
      if (thing.config.signed?.payload.at) result.next_at = null;
      await ctx.thing.update(thing_id, { config: result });
      if (result.last_error) await ctx.event.emit("schedule.failed", { schedule_id: thing_id, error: result.last_error });
    });

    ctx.event.on("thing.deleted", async ({ thing_id, type_id }) => {
      if (type_id === "schedule") await ctx.jobs.cancel("schedule.run", thing_id);
    });

    ctx.tool.register({
      name: "schedule_task",
      description: "Send a prompt to an agent later, once or again and again.",
      permission: "editor",
      input_schema: {
        type: "object",
        properties: { title: { type: "string" }, ...PLAN },
        required: ["title", "prompt", "driver", "device"],
      },
      async handler({ title, ...plan }, { call: { thing } }) {
        checkPlan(plan);
        const schedule = await ctx.thing.create({
          type_id: "schedule", parent_id: thing.id, title, config: { paused: true },
        });
        try {
          return await arm(schedule.id, await sign(schedule.id, plan));
        } catch (error) {
          // Signing needs the schedule's id, so it exists by now. One that never got signed can't run.
          await ctx.thing.delete(schedule.id);
          throw error;
        }
      },
    });

    ctx.thing.register({
      type_id: "schedule",
      title: "Schedule",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "See it", role: "viewer" },
        { permission: "manage", title: "Change, pause and run it", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          signed: { type: "object" },
          paused: { type: "boolean" },
          next_at: { type: "integer" },
          last_run_at: { type: "integer" },
          last_session: { type: "string" },
          last_error: { type: "string" },
        },
      },
      tools: [
        {
          name: "schedule_get",
          description: "Show what a schedule sends, when it runs next, and how the last run went.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          handler(_input, { call: { thing } }) {
            const { signed, ...status } = thing.config;
            return { ...signed?.payload, ...status };
          },
        },
        {
          name: "schedule_set",
          description: "Change a schedule. It has to be signed again.",
          permission: "manage",
          input_schema: { type: "object", properties: PLAN },
          async handler(change, { call: { thing } }) {
            const { schedule_id, ...plan } = thing.config.signed?.payload ?? {};
            // A new time replaces the old one, whichever kind it was.
            if (change.cron !== undefined) delete plan.at;
            if (change.at !== undefined) {
              delete plan.cron;
              delete plan.timezone;
            }
            const signed = await sign(thing.id, { ...plan, ...change });
            if (!thing.config.paused) return arm(thing.id, signed);
            // Changing a paused schedule doesn't start it again.
            await ctx.thing.update(thing.id, { config: { signed } });
            return { id: thing.id, next_at: null };
          },
        },
        {
          name: "schedule_pause",
          description: "Pause or resume a schedule.",
          permission: "manage",
          input_schema: { type: "object", properties: { paused: { type: "boolean" } }, required: ["paused"] },
          async handler({ paused }, { call: { thing } }) {
            if (!paused) {
              const signed = planOf(thing);
              checkPlan(signed.payload);
              return arm(thing.id, signed);
            }
            await ctx.jobs.cancel("schedule.run", thing.id);
            await ctx.thing.update(thing.id, { config: { paused: true, next_at: null } });
            return { id: thing.id, next_at: null };
          },
        },
        {
          name: "schedule_run_now",
          description: "Send the prompt now. The next planned run doesn't change.",
          permission: "manage",
          input_schema: { type: "object", properties: {} },
          handler: async (_input, { call: { thing } }) => ({ session_id: await run(thing) }),
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
