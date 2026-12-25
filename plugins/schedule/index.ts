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

// A field that's null counts as left out.
const given = (plan: Json): Json => Object.fromEntries(Object.entries(plan).filter(([, value]) => value != null));

function checkPlan(plan: Json) {
  if (!plan.prompt?.trim()) throw new Error("Write the prompt to send.");
  if (!plan.driver || !plan.device) throw new Error("Pick an agent and a device.");
  if ((plan.cron == null) === (plan.at == null)) throw new Error("Pick either cron or at.");
  if (plan.cron != null && !plan.timezone) throw new Error("A repeating prompt needs a timezone.");
  if (plan.at != null && plan.at <= Date.now()) throw new Error("That time has already passed.");
}

const NOT_YET = "Doesn't work yet: Core can't sign or deliver scheduled prompts.";

export default {
  id: "schedule",
  setup(ctx) {
    // The owner signs the whole plan: the words, the agent, the device and the time. The server can't change any of it.
    // `schedule_id` names the plan and stays the same when it's changed. It isn't the Thing's id, because signing comes first.
    async function sign(schedule_id: string, plan: Json): Promise<SignedCommand> {
      checkPlan(plan);
      return ctx.sign.request({ kind: "ScheduledPrompt", device: plan.device, payload: { ...plan, schedule_id } });
    }

    async function arm(thing_id: string, signed: SignedCommand) {
      const { at, cron, timezone } = signed.payload;
      const { next_at } = await ctx.jobs.schedule({ name: "schedule.run", key: thing_id, at, cron, timezone, payload: { thing_id } });
      await ctx.thing.update(thing_id, { config: { signed, next_at, paused: false } });
      return { id: thing_id, next_at };
    }

    function planOf(thing: Thing): SignedCommand {
      if (!thing.config.signed) throw new Error(`${thing.title} has no signed plan yet, so there is nothing to send.`);
      return thing.config.signed;
    }

    async function run(thing: Thing) {
      const signed = planOf(thing);
      const { prompt, session_id, driver, device, model, options } = signed.payload;
      const send = (id: string) => ctx.thing.call(id, "session_send", { prompt, signed }).catch((error: any) => {
        throw new Error(`${thing.title} wasn't sent: its session didn't take the scheduled prompt. ${error.message}`);
      });
      if (session_id) {
        await send(session_id);
        return session_id;
      }
      const session = await ctx.thing.create({
        type_id: "session",
        parent_id: thing.parent_id!,
        title: thing.title,
        config: { driver, device, ...(model ? { model } : {}), ...(options ? { options } : {}) },
        connections: (await ctx.thing.connections(thing.id)).map((connected) => connected.id),
      });
      try {
        await send(session.id);
      } catch (error) {
        // A session that never got its prompt is only clutter. Failing to remove it mustn't hide the real error.
        await ctx.thing.delete(session.id).catch(() => {});
        throw error;
      }
      return session.id;
    }

    // Scheduling the same cron again replaces the waiting job with the same one, and says when that runs.
    async function nextRun(thing: Thing): Promise<number | null> {
      const { cron, timezone } = thing.config.signed?.payload ?? {};
      if (!cron) return null;
      return (await ctx.jobs.schedule({ name: "schedule.run", key: thing.id, cron, timezone, payload: { thing_id: thing.id } })).next_at;
    }

    ctx.jobs.on("schedule.run", async ({ thing_id }) => {
      const thing = await ctx.thing.get(thing_id);
      if (!thing || thing.config.paused) return;
      // Before the run, so a change someone makes while it runs isn't undone. A failure here mustn't stop the run.
      const next_at = await nextRun(thing).catch(() => null);
      await ctx.thing.update(thing_id, { config: { next_at } }).catch(() => {});
      const result: Json = { last_run_at: Date.now(), last_error: null };
      try {
        result.last_session = await run(thing);
      } catch (error: any) {
        result.last_error = error.message;
      }
      await ctx.thing.update(thing_id, { config: result });
    });

    ctx.event.on("thing.deleted", async ({ thing_id, type_id }) => {
      if (type_id === "schedule") await ctx.jobs.cancel("schedule.run", thing_id);
    });

    // Deleting it cancelled its job, so one that comes back from the archive needs a new one.
    ctx.event.on("thing.updated", async ({ thing_id, type_id, changed }) => {
      if (type_id !== "schedule" || !changed.includes("archived")) return;
      const thing = await ctx.thing.get(thing_id);
      if (!thing?.config.signed || thing.config.paused) return;
      const { at } = thing.config.signed.payload;
      if (at == null || at > Date.now()) await arm(thing_id, thing.config.signed);
      else if (thing.config.next_at) {
        await ctx.thing.update(thing_id, { config: { next_at: null, last_error: "Its time passed while it was in the archive." } });
      }
    });

    ctx.tool.register({
      name: "schedule_task",
      description: `Send a prompt to an agent later, once or again and again. ${NOT_YET}`,
      permission: "editor",
      input_schema: {
        type: "object",
        properties: { title: { type: "string" }, ...PLAN },
        required: ["title", "prompt", "driver", "device"],
      },
      async handler({ title, ...plan }, { call: { thing } }) {
        // Signed first, so a plan that nobody signs leaves nothing behind.
        const signed = await sign(crypto.randomUUID(), given(plan));
        const schedule = await ctx.thing.create({ type_id: "schedule", parent_id: thing.id, title, config: { paused: true } });
        try {
          return await arm(schedule.id, signed);
        } catch (error) {
          // A job needs the schedule's id, so a bad cron time only shows up here. Failing to clean up mustn't hide it.
          await ctx.thing.delete(schedule.id).catch(() => {});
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
            const { schedule_id, ...plan } = signed?.payload ?? {};
            return { ...plan, ...status };
          },
        },
        {
          name: "schedule_set",
          description: `Change a schedule. It has to be signed again. ${NOT_YET}`,
          permission: "manage",
          input_schema: { type: "object", properties: PLAN },
          async handler(input, { call: { thing } }) {
            const change = given(input);
            const { schedule_id, ...plan } = thing.config.signed?.payload ?? {};
            // A new time replaces the old one, whichever kind it was.
            if (change.cron !== undefined) delete plan.at;
            if (change.at !== undefined) {
              delete plan.cron;
              delete plan.timezone;
            }
            const signed = await sign(schedule_id ?? crypto.randomUUID(), { ...plan, ...change });
            if (!thing.config.paused) return arm(thing.id, signed);
            // Changing a paused schedule doesn't start it again.
            await ctx.thing.update(thing.id, { config: { signed } });
            return { id: thing.id, next_at: null };
          },
        },
        {
          name: "schedule_pause",
          description: "Pause or resume a schedule. Doesn't work yet: Core can't sign or deliver scheduled prompts, so there are none to pause.",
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
          description: `Send the prompt now. The next planned run doesn't change. ${NOT_YET}`,
          permission: "manage",
          input_schema: { type: "object", properties: {} },
          handler: async (_input, { call: { thing } }) => ({ session_id: await run(thing) }),
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
