/// <reference path="../plugin-api.d.ts" />

// Runs one turn at a time. Only the job "session.pump" talks to a driver. The tools write what they want to the
// database and wake it, so two callers can't trip over each other and a restart picks up where it stopped.

const POLLS_PER_JOB = 30;
const MAX_FAILED_POLLS = 10;
const KILL_AFTER_MS = 10_000;
const MAX_DELEGATE_DEPTH = 3;
const CARRIED_TEXT = 40_000;

type Turn = Record<string, Json>;

export default {
  id: "session",
  async setup(ctx) {
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS turns (
      number INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, prompt TEXT NOT NULL, signed TEXT NOT NULL,
      status TEXT NOT NULL, state TEXT, text TEXT NOT NULL DEFAULT '', error TEXT, stop_at INTEGER,
      failed_polls INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER)`);
    await ctx.db.exec("CREATE INDEX IF NOT EXISTS turns_by_session ON turns (session_id, status, number)");
    await ctx.db.exec(`CREATE TABLE IF NOT EXISTS approvals (
      turn_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL,
      status TEXT NOT NULL, signed TEXT, PRIMARY KEY (turn_id, id))`);

    ctx.contract.define({ name: "SessionDriver", methods: ["describe", "models", "start", "poll", "answer", "interrupt", "kill"] });

    const query = (sql: string, params: Json[]) => ctx.db.query(sql, params);
    const exec = (sql: string, params: Json[]) => ctx.db.exec(sql, params);

    const wake = (session_id: string, delay_ms = 0) =>
      ctx.jobs.schedule({ name: "session.pump", key: session_id, at: Date.now() + delay_ms, payload: { session_id } });

    const driver = (session: Thing, method: string, input: Json) =>
      ctx.contract.call("SessionDriver", session.config.driver, method, input);

    async function checkDriver(id: string) {
      const known = await ctx.contract.list("SessionDriver");
      if (!known.includes(id)) throw new Error(`There's no agent called ${id}. Pick one of: ${known.join(", ")}.`);
    }

    async function activeTurn(session_id: string): Promise<Turn | null> {
      const [turn] = await query("SELECT * FROM turns WHERE session_id = ? AND status IN ('starting', 'running')", [session_id]);
      return turn ?? null;
    }

    const setStatus = (session: Thing, status: string) => ctx.thing.update(session.id, { config: { status } });

    async function finish(session: Thing, turn: Turn, status: "completed" | "interrupted" | "failed", error: string | null = null) {
      try {
        if (turn.text) await say(session, turn);
        if (error) await ctx.device.transcript.append(session.config.device, session.id, { role: "system", content: { error } });
      } catch (failure: any) {
        // A device that's offline can't sign. The text stays in this turn's row, and the turn still ends.
        error ??= `The device couldn't save the last message: ${failure.message}`;
      }
      await exec("UPDATE turns SET status = ?, error = ?, finished_at = ? WHERE id = ?", [status, error, Date.now(), turn.id]);
      await exec("UPDATE approvals SET status = 'cancelled' WHERE turn_id = ? AND status != 'answered'", [turn.id]);
      await setStatus(session, status === "failed" ? "failed" : "idle");
      await ctx.event.emit("session.turn.finished", { session_id: session.id, turn_id: turn.id, status, error });

      const { parent_session, report } = session.config;
      if (parent_session && report && status !== "interrupted") {
        try {
          const result = error ?? (await lastAnswer(session.id)) ?? "(no answer)";
          await ctx.thing.call(parent_session, "session_send", { prompt: `Delegated task "${session.title}" ${status}:\n\n${result}` });
        } catch (failure: any) {
          await ctx.event.emit("session.report.failed", { session_id: session.id, parent_session, error: failure.message });
        }
      }
    }

    // Moves the text so far into the signed transcript.
    async function say(session: Thing, turn: Turn) {
      const text = turn.text.trim();
      if (text) await ctx.device.transcript.append(session.config.device, session.id, { role: "assistant", content: { text } });
      turn.text = "";
    }

    async function frames(session_id: string) {
      const all = [];
      let after = 0;
      while (true) {
        const page = await ctx.device.transcript.read(session_id, { after, limit: 500 });
        all.push(...page);
        if (page.length < 500) return all;
        after = page.at(-1)!.seq;
      }
    }

    async function lastAnswer(session_id: string): Promise<string | null> {
      return (await frames(session_id)).findLast((frame) => frame.role === "assistant")?.content.text ?? null;
    }

    // An agent that's new to this session, after a handoff or a change of driver, gets the conversation so far.
    async function earlierConversation(session_id: string): Promise<ContextPart | null> {
      const lines = (await frames(session_id))
        .filter((frame) => frame.role === "user" || frame.role === "assistant")
        .map((frame) => `${frame.role}: ${frame.content.text}`);
      if (!lines.length) return null;
      return { source: "earlier conversation", text: `The conversation so far:\n\n${lines.join("\n\n").slice(-CARRIED_TEXT)}` };
    }

    // Without a repo there's no worktree to make, so a delegated session works in the folder of the one that asked.
    async function parentFolder(session: Thing): Promise<string | null> {
      const parent = session.config.parent_session ? await ctx.thing.get(session.config.parent_session) : null;
      return parent?.config.device === session.config.device ? (parent?.config.cwd ?? null) : null;
    }

    async function start(session: Thing, turn: Turn) {
      await exec("UPDATE turns SET status = 'starting' WHERE id = ?", [turn.id]);
      await setStatus(session, "running");
      const { device, options, model } = session.config;

      const check = await ctx.hook.run("session.turn.before", {
        session_id: session.id, device, driver: session.config.driver, prompt: turn.prompt,
      });
      if (check.veto) return finish(session, turn, "failed", check.veto);

      let cwd = session.config.cwd ?? null;
      if (!cwd) {
        const prepared = await ctx.hook.apply("session.prepare", { session_id: session.id, device, cwd: null as string | null });
        cwd = prepared.cwd ?? (await parentFolder(session));
        if (!cwd) throw new Error("This session has no folder to work in. Set one, or connect a repo.");
        await ctx.thing.update(session.id, { config: { cwd } });
      }
      const { parts } = await ctx.hook.apply("session.context", { session_id: session.id, device, cwd, parts: [] as ContextPart[] });
      const native_id = session.config.native_id ?? null;
      const earlier = native_id ? null : await earlierConversation(session.id);

      await ctx.device.transcript.append(device, session.id, { role: "user", content: { text: turn.prompt } });
      const state = await driver(session, "start", {
        session_id: session.id, device, cwd, prompt: turn.prompt, model: model ?? null, options: options ?? {}, native_id,
        context: earlier ? [...parts, earlier] : parts,
        signed: [JSON.parse(turn.signed), ...parts.flatMap((part) => (part.signed ? [part.signed] : []))],
      });
      await exec("UPDATE turns SET status = 'running', state = ? WHERE id = ?", [JSON.stringify(state), turn.id]);
    }

    // Reads once from the driver. Returns false when there's nothing more to read for now.
    async function step(session: Thing, turn: Turn): Promise<boolean> {
      let state: DriverState = JSON.parse(turn.state);

      const [{ stop_at }] = await query("SELECT stop_at FROM turns WHERE id = ?", [turn.id]);
      if (stop_at && !state.stopping) {
        state = { ...(await driver(session, "interrupt", state)), stopping: true };
      } else if (stop_at && Date.now() - stop_at > KILL_AFTER_MS) {
        await driver(session, "kill", state);
        await finish(session, turn, "interrupted");
        return false;
      }

      for (const approval of await query("SELECT * FROM approvals WHERE turn_id = ? AND status IN ('allowed', 'denied')", [turn.id])) {
        state = await driver(session, "answer", {
          state, id: approval.id, allow: approval.status === "allowed", signed: JSON.parse(approval.signed),
        });
        await exec("UPDATE approvals SET status = 'answered' WHERE turn_id = ? AND id = ?", [turn.id, approval.id]);
      }

      const { state: next, events } = await driver(session, "poll", state);
      const asked: Extract<DriverEvent, { type: "approval_request" }>[] = [];
      let ended: DriverEvent | null = null;
      for (const event of events as DriverEvent[]) {
        await ctx.event.emit("session.event", { session_id: session.id, turn_id: turn.id, event });
        if (event.type === "delta" && event.channel === "text") {
          turn.text += event.text;
        } else if (event.type === "tool_start" || event.type === "tool_end") {
          if (turn.text) await say(session, turn);
          await ctx.device.transcript.append(session.config.device, session.id, { role: "tool", content: event });
        } else if (event.type === "approval_request") {
          asked.push(event);
        } else if (event.type === "done" || event.type === "error") {
          ended = event;
        }
      }

      await exec("UPDATE turns SET state = ?, text = ?, failed_polls = 0 WHERE id = ?", [JSON.stringify(next), turn.text, turn.id]);
      turn.state = JSON.stringify(next);
      if (next.native_id && next.native_id !== session.config.native_id) {
        session.config.native_id = next.native_id;
        await ctx.thing.update(session.id, { config: { native_id: next.native_id } });
      }

      if (ended) {
        if (ended.type === "error") await finish(session, turn, "failed", ended.message);
        else if (ended.type === "done") await finish(session, turn, ended.status);
        return false;
      }
      for (const event of asked) {
        await exec(
          "INSERT OR IGNORE INTO approvals (turn_id, id, title, detail, status) VALUES (?, ?, ?, ?, 'pending')",
          [turn.id, event.id, event.title, JSON.stringify(event.detail ?? null)],
        );
        await setStatus(session, "needs-approval");
        await ctx.event.emit("session.approval.requested", { session_id: session.id, turn_id: turn.id, id: event.id, title: event.title });
      }
      return true;
    }

    // An agent that's waiting for a person isn't polled. Approving or stopping wakes it.
    async function isWaitingForPerson(turn: Turn): Promise<boolean> {
      const [{ waiting }] = await query(
        `SELECT count(*) AS waiting FROM approvals JOIN turns ON turns.id = approvals.turn_id
         WHERE approvals.turn_id = ? AND approvals.status = 'pending' AND turns.stop_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.turn_id = turns.id AND a.status IN ('allowed', 'denied'))`,
        [turn.id],
      );
      return waiting > 0;
    }

    ctx.jobs.on("session.pump", async ({ session_id }) => {
      const session = await ctx.thing.get(session_id);
      if (!session) return;
      let turn = await activeTurn(session_id);
      if (turn?.status === "starting") {
        await finish(session, turn, "failed", "The server restarted while this turn was starting. Send it again.");
        turn = null;
      }
      if (!turn) {
        [turn] = await query("SELECT * FROM turns WHERE session_id = ? AND status = 'queued' ORDER BY number LIMIT 1", [session_id]);
        if (!turn) return;
        try {
          await start(session, turn);
        } catch (error: any) {
          await finish(session, turn, "failed", error.message);
        }
        await wake(session_id);
        return;
      }

      try {
        for (let count = 0; count < POLLS_PER_JOB; count++) {
          if (await isWaitingForPerson(turn)) return;
          if (!(await step(session, turn))) break;
        }
        await wake(session_id);
      } catch (error: any) {
        // The device may only be offline for a moment.
        const failed = turn.failed_polls + 1;
        if (failed >= MAX_FAILED_POLLS) {
          await finish(session, turn, "failed", error.message);
          await wake(session_id);
          return;
        }
        await exec("UPDATE turns SET failed_polls = ? WHERE id = ?", [failed, turn.id]);
        await wake(session_id, failed * 5000);
      }
    });

    async function send(session: Thing, prompt: string, signed?: SignedCommand) {
      if (!prompt?.trim()) throw new Error("Write a message first.");
      const id = crypto.randomUUID();
      const { driver, model, options, device } = session.config;
      const command = signed ?? (await ctx.sign.request({
        kind: "SessionTurn",
        device,
        payload: { session_id: session.id, turn_id: id, driver, model: model ?? null, options: options ?? {}, prompt },
      }));
      await exec(
        "INSERT INTO turns (id, session_id, prompt, signed, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)",
        [id, session.id, prompt, JSON.stringify(command), Date.now()],
      );
      await wake(session.id);
      return { turn_id: id };
    }

    async function depth(session: Thing): Promise<number> {
      let levels = 0;
      let current: Thing | null = session;
      while (current?.config.parent_session) {
        levels++;
        current = await ctx.thing.get(current.config.parent_session);
      }
      return levels;
    }

    ctx.thing.register({
      type_id: "session",
      title: "Session",
      is_workspace: true,
      leaf: true,
      permissions: [
        { permission: "read", title: "Read the conversation", role: "viewer" },
        { permission: "send", title: "Send messages", role: "editor" },
        { permission: "approve", title: "Answer the agent's requests", role: "editor" },
      ],
      config_schema: {
        type: "object",
        properties: {
          driver: { type: "string" },
          model: { type: "string" },
          options: { type: "object" },
          device: { type: "string" },
          cwd: { type: "string" },
          status: { enum: ["idle", "running", "needs-approval", "failed"] },
          native_id: { type: "string" },
          parent_session: { type: "string" },
          report: { type: "boolean" },
        },
        required: ["driver", "device"],
      },
      tools: [
        {
          name: "session_send",
          description: "Send a message to the agent. If it's busy, the message waits its turn.",
          permission: "send",
          input_schema: {
            type: "object",
            properties: { prompt: { type: "string" }, signed: { type: "object", description: "For a prompt that was signed earlier." } },
            required: ["prompt"],
          },
          handler: ({ prompt, signed }, { call: { thing } }) => send(thing, prompt, signed),
        },
        {
          name: "session_read",
          description: "Read the conversation from its signed transcript. Pass the last seq as after to get what's new.",
          permission: "read",
          input_schema: {
            type: "object",
            properties: { after: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 500 } },
          },
          async handler({ after, limit }, { call: { thing } }) {
            const turn = await activeTurn(thing.id);
            const waiting = turn
              ? await query("SELECT id, title, detail FROM approvals WHERE turn_id = ? AND status = 'pending'", [turn.id])
              : [];
            return {
              status: thing.config.status ?? "idle",
              frames: await ctx.device.transcript.read(thing.id, { after: after ?? 0, limit: limit ?? 200 }),
              writing: turn?.text ?? "",
              approvals: waiting.map((approval) => ({ ...approval, detail: JSON.parse(approval.detail) })),
            };
          },
        },
        {
          name: "session_approve",
          description: "Allow or deny something the agent asked to do. Only a person can use this.",
          permission: "approve",
          input_schema: {
            type: "object",
            properties: { id: { type: "string" }, allow: { type: "boolean" } },
            required: ["id", "allow"],
          },
          async handler({ id, allow }, { call: { thing, actor } }) {
            if (actor.kind !== "user") throw new Error("Only a person can answer this.");
            const turn = await activeTurn(thing.id);
            const [approval] = turn
              ? await query("SELECT title, detail FROM approvals WHERE turn_id = ? AND id = ? AND status = 'pending'", [turn.id, id])
              : [];
            if (!turn || !approval) throw new Error("The agent isn't waiting for this any more.");
            // The person signs exactly what they were shown.
            const signed = await ctx.sign.request({
              kind: "SessionApproval",
              device: thing.config.device,
              payload: { session_id: thing.id, turn_id: turn.id, id, allow, title: approval.title, detail: JSON.parse(approval.detail) },
            });
            await exec(
              "UPDATE approvals SET status = ?, signed = ? WHERE turn_id = ? AND id = ? AND status = 'pending'",
              [allow ? "allowed" : "denied", JSON.stringify(signed), turn.id, id],
            );
            await setStatus(thing, "running");
            await wake(thing.id);
            return { answered: true };
          },
        },
        {
          name: "session_interrupt",
          description: "Stop what the agent is doing now.",
          permission: "send",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const turn = await activeTurn(thing.id);
            if (!turn) return { stopped: false };
            await exec("UPDATE turns SET stop_at = ? WHERE id = ? AND stop_at IS NULL", [Date.now(), turn.id]);
            await wake(thing.id);
            return { stopped: true };
          },
        },
        {
          name: "delegate_task",
          description: "Give a task to another agent in its own session. Its answer comes back here as a message.",
          permission: "send",
          input_schema: {
            type: "object",
            properties: {
              title: { type: "string" },
              task: { type: "string", description: "Everything the other agent needs. It can't see this conversation." },
              driver: { type: "string" },
              model: { type: "string" },
              device: { type: "string" },
              options: { type: "object" },
            },
            required: ["title", "task"],
          },
          async handler({ title, task, driver, model, device, options }, { call: { thing } }) {
            if ((await depth(thing)) >= MAX_DELEGATE_DEPTH) throw new Error("This task is already delegated too many times. Do it here.");
            if (!task?.trim()) throw new Error("Say what the other agent should do.");
            const chosen = driver ?? thing.config.driver;
            await checkDriver(chosen);
            // Another driver has its own models and options, so this session's don't carry over.
            const inherited = chosen === thing.config.driver ? { model: thing.config.model, options: thing.config.options } : {};
            const child = await ctx.thing.create({
              type_id: "session",
              parent_id: thing.parent_id!,
              title,
              config: {
                ...inherited,
                ...(model ? { model } : {}),
                ...(options ? { options } : {}),
                driver: chosen,
                device: device ?? thing.config.device,
                parent_session: thing.id,
                report: true,
              },
              connections: (await ctx.thing.connections(thing.id)).map((connected) => connected.id),
            });
            await send(child, task);
            return { session_id: child.id };
          },
        },
        {
          name: "handoff",
          description: "Move this session to another device, with its work and its conversation.",
          permission: "send",
          input_schema: { type: "object", properties: { device: { type: "string" } }, required: ["device"] },
          async handler({ device }, { call: { thing } }) {
            if (!device) throw new Error("Pick a device to move this session to.");
            if (device === thing.config.device) return { device, cwd: thing.config.cwd ?? null };
            if (await activeTurn(thing.id)) throw new Error("Wait for the agent to finish, or stop it, before you move this session.");
            const carried = await ctx.hook.apply("session.carry", {
              session_id: thing.id, from_device: thing.config.device, to_device: device, cwd: (thing.config.cwd ?? null) as string | null,
            });
            // A folder on the old device means nothing on the new one. If nothing carried it, the next turn prepares a new one.
            const cwd = carried.cwd === thing.config.cwd ? null : carried.cwd;
            await ctx.thing.update(thing.id, { config: { device, cwd, native_id: null } });
            return { device, cwd };
          },
        },
      ],
      methods: {
        drivers: { permission: "read", handler: async () => {
            const ids = await ctx.contract.list("SessionDriver");
            return Promise.all(ids.map(async (id) => ({ id, ...(await ctx.contract.call("SessionDriver", id, "describe", null)) })));
          } },
        models: {
          permission: "send",
          handler: (input, { call: { thing } }) =>
            ctx.contract.call("SessionDriver", input.driver ?? thing.config.driver, "models", {
              device: input.device ?? thing.config.device,
              options: input.options ?? thing.config.options ?? {},
            }),
        },
        // The agent's own conversation id belongs to one driver, so a new driver starts without it.
        configure: {
          permission: "send",
          async handler({ driver, model, options }, { call: { thing } }) {
            if (await activeTurn(thing.id)) throw new Error("Wait for the agent to finish before you change its settings.");
            if (driver !== undefined) await checkDriver(driver);
            const changed = driver !== undefined && driver !== thing.config.driver;
            await ctx.thing.update(thing.id, {
              config: {
                driver: driver ?? thing.config.driver,
                ...(changed ? { native_id: null, model: null, options: null } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(options !== undefined ? { options } : {}),
              },
            });
            return { ok: true };
          },
        },
      },
    });
  },
} satisfies OnePlugin;
