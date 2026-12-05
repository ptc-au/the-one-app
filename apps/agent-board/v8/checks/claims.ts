// Agent Board's task claims, leases, schedules, and deleted attachment cleanup in every interleaving:
//   bun tooling/explore/explore.ts apps/agent-board/v8/checks/claims.ts
import { Database } from "bun:sqlite";
import { ask, clock, step, type Scenario } from "../../../../tooling/explore/explore.ts";

// Provide the virtual "one" runtime module so we run the real `apps/agent-board/v8/server/index.ts` and `AgentBoard` Actor.
class RefusedError extends Error {
  override readonly name = "RefusedError";
}
abstract class Actor<E = Record<string, unknown>> {
  protected readonly ctx: any;
  protected readonly env: E;
  constructor(ctx: any, env: E) {
    this.ctx = ctx;
    this.env = env;
  }
}
const pass = <T,>(def: T) => def;
Bun.plugin({
  name: "one-virtual",
  setup(build) {
    build.module("one", () => ({
      exports: { Actor, RefusedError, defineApp: pass, query: pass, mutation: pass, onHook: pass, onEvent: pass, schedule: pass, webhook: pass },
      loader: "object",
    }));
  },
});

const board = (await import("../server/index.ts")) as any;
const { MIGRATIONS, AgentBoard } = (await import("../server/store.ts")) as any;

interface World {
  readonly db: Database;
  readonly storage: any;
  readonly env: any;
  readonly ctx: any;
  readonly actor: any;
  alarm: number | null;
  readonly files: Set<string>;
  readonly events: { name: string; id: string }[];
  taskId: string;
  afterId: string;
  messageId: string;
}

function makeSql(db: Database) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.query(query);
      const rows = /^\s*(select|with)\b|\breturning\b/i.test(query) ? (stmt.all(...(bindings as any[])) as any[]) : (stmt.run(...(bindings as any[])), []);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected 1 row, got ${rows.length}`);
          return rows[0];
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
}

async function makeWorld(withAttachment: boolean): Promise<World> {
  const db = new Database(":memory:");
  for (const sql of MIGRATIONS) db.exec(sql);
  const sql = makeSql(db);
  const files = new Set<string>();
  const events: { name: string; id: string }[] = [];
  const world: World = {
    db,
    alarm: null,
    files,
    events,
    taskId: "",
    afterId: "",
    messageId: "",
    storage: null,
    env: null,
    ctx: null,
    actor: null,
  };

  world.storage = {
    sql,
    transactionSync<T>(fn: () => T): T {
      db.exec("begin");
      try {
        const res = fn();
        db.exec("commit");
        return res;
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
    },
    async getAlarm() {
      return world.alarm;
    },
    async setAlarm(at: number | Date) {
      world.alarm = typeof at === "number" ? at : at.getTime();
    },
    async deleteAlarm() {
      world.alarm = null;
    },
  };

  world.env = {
    DB: world.storage,
    EVENTS: {
      async emit(name: string, payload: Record<string, unknown>) {
        await step(`emit ${name}`, { writes: ["events"] });
        events.push({ name, id: String(payload.id ?? "") });
      },
    },
    BLOBS: {
      async delete(key: string) {
        await ask(
          `delete blob ${key}`,
          () => {
            files.delete(key);
          },
          false,
          { writes: [`file:${key}`] },
        );
      },
    },
    NOTIFY: {
      async send() {},
    },
    HOOKS: {
      async collect() {
        return {};
      },
    },
  };

  world.ctx = {
    subject: "users/alice",
    caller: { kind: "person", user: "users/alice" },
    changed() {},
  };

  world.actor = new AgentBoard({ id: { name: "users/alice" }, storage: world.storage }, world.env);

  // Seed initial task + dependent task (outside explore steps: world setup runs before exploring = true).
  const t1 = await board.task_create.handler({ channel: "work", body: "Do it", profile: "owner" }, world.env, world.ctx);
  const t2 = await board.task_create.handler({ channel: "work", body: "Then this", profile: "owner", needs: [t1.id] }, world.env, world.ctx);
  world.taskId = t1.id;
  world.afterId = t2.id;

  if (withAttachment) {
    const m = await board.post.handler({ channel: "work", body: "A picture", profile: "owner" }, world.env, world.ctx);
    db.query("insert into attachments (id, message_id, blob, name, mime_type, size, created_at) values ('a1', ?, 'files/a.png', 'a.png', 'image/png', 1, '2026-01-01')").run(m.id);
    files.add("files/a.png");
    world.messageId = m.id;
  }

  return world;
}

function checkAlarmsAndFiles(world: World, checkFiles = false): string | null {
  const first = (
    world.db
      .query(
        "select min(at) as at from (select min(lease_until) as at from tasks where state = 'claimed' and lease_until is not null union all select min(next_run_at) from schedules where failed is null)",
      )
      .get() as { at: number | null }
  ).at;
  if (first !== null && (world.alarm === null || world.alarm > first)) {
    return `earliest lease/schedule is at ${first} ms, but Actor alarm is ${world.alarm}`;
  }
  if (checkFiles) {
    const attached = new Set((world.db.query("select blob from attachments").all() as { blob: string }[]).map((r) => r.blob));
    const queued = new Set((world.db.query("select blob from removed_files").all() as { blob: string }[]).map((r) => r.blob));
    for (const file of world.files) {
      if (!attached.has(file) && !queued.has(file)) return `${file} is in the bucket, attached to no message, and not queued for removal`;
    }
    if (queued.size > 0 && (world.alarm === null || world.alarm > Date.now() + 61_000)) {
      return `${[...queued].join(", ")} pending removal, but Actor alarm is ${world.alarm}`;
    }
  }
  return null;
}

function agentRequest(profile: string) {
  return async (world: World) => {
    await step(`claim ${profile}`, { reads: ["db"], writes: ["db"] });
    let claimed: any;
    try {
      claimed = await board.task_claim.handler({ id: world.taskId, profile }, world.env, world.ctx);
    } catch (e) {
      if (e instanceof RefusedError) return { refused: e.message };
      throw e;
    }
    await step(`complete ${profile}`, { reads: ["db"], writes: ["db"] });
    try {
      return await board.task_complete.handler(
        { id: world.taskId, result: profile, epoch: claimed.epoch, token: claimed.token, profile },
        world.env,
        world.ctx,
      );
    } catch (e) {
      if (e instanceof RefusedError) return { refused: e.message };
      throw e;
    }
  };
}

export const scenarios: Scenario<World>[] = [
  {
    name: "two agents claim and complete one task as a clock passes the first's lease",
    world: () => makeWorld(false),
    requests: {
      a: agentRequest("a"),
      b: agentRequest("b"),
      clock: async (world) => {
        await step("clock passes the lease", { writes: ["db"] });
        clock.jump(2 * 60 * 60 * 1000);
        await world.actor.alarm();
      },
    },
    crashes: 1,
    loses: 1,
    always(run) {
      const world = run.world as World;
      const completed = Object.entries(run.results).filter(([, r]) => r?.state === "completed");
      if (completed.length > 1) return "both agents completed the task";
      const epoch = (world.db.query("select claim_epoch from tasks where root_id = ?").get(world.taskId) as { claim_epoch: number }).claim_epoch;
      const lost = Object.entries(run.results).filter(([, r]) => typeof r?.refused === "string" && r.refused.startsWith("claim_lost"));
      if (lost.length > 0 && epoch < 2) return `claim_lost (${JSON.stringify(lost)}) though no other agent claimed it (epoch ${epoch})`;
      return checkAlarmsAndFiles(world);
    },
  },
  {
    name: "a schedule made as the alarm runs, and an agent claims the task",
    world: () => makeWorld(false),
    requests: {
      schedule: async (world) => {
        await step("schedule_create", { writes: ["db"] });
        return await board.schedule_create.handler(
          { target: "work", body: "Standup", in_seconds: 60, every_seconds: 3600, profile: "owner" },
          world.env,
          world.ctx,
        );
      },
      tick: async (world) => {
        await step("clock passes two minutes", { writes: ["db"] });
        clock.jump(2 * 60 * 1000);
        await world.actor.alarm();
      },
      a: agentRequest("a"),
    },
    crashes: 1,
    loses: 1,
    always(run) {
      return checkAlarmsAndFiles(run.world as World);
    },
  },
  {
    name: "a message with a file deleted, as the alarm runs",
    world: () => makeWorld(true),
    requests: {
      delete: async (world) => {
        await step("delete message", { writes: ["db"] });
        return await board.delete_message.handler({ id: world.messageId, profile: "owner" }, world.env, world.ctx);
      },
      tick: async (world) => {
        await step("clock passes two minutes", { writes: ["db"] });
        clock.jump(2 * 60 * 1000);
        await world.actor.alarm();
      },
    },
    crashes: 1,
    loses: 1,
    always(run) {
      return checkAlarmsAndFiles(run.world as World, true);
    },
  },
];
