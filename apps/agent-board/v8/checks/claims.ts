// Agent Board's task claims, leases, schedules, and deleted attachment cleanup in every interleaving:
//   bun tooling/explore/explore.ts apps/agent-board/v8/checks/claims.ts
import { Bucket } from "../../../../tooling/explore/bucket.ts";
import { clock, step, type Scenario } from "../../../../tooling/explore/explore.ts";
import { alone, Failed, runtime } from "../../../../tooling/explore/runtime.ts";

// It runs Agent Board on the runtime, its `AgentBoard` Actor's database real, its own blobs the network's bucket
// (`tooling/explore/bucket.ts`), and each event it emits a step.
const rt = runtime(new URL("..", import.meta.url).pathname);
const ALICE = { subject: "users/alice", caller: { kind: "person", user: "users/alice" } };
const KEY = "users/alice";

interface World {
  readonly bucket: Bucket;
  readonly events: { name: string; id: string }[];
  taskId: string;
  afterId: string;
  messageId: string;
  wrong?: string | null;
  epoch?: number;
}

async function makeWorld(withAttachment: boolean): Promise<World> {
  const world: World = { bucket: new Bucket(), events: [], taskId: "", afterId: "", messageId: "" };
  await rt.reset({
    ...world.bucket.answers(),
    "events.emit": { answer: ({ event, payload }) => void world.events.push({ name: event, id: String(payload?.id ?? "") }), label: ({ event }) => `emit ${event}`, touches: () => ({ writes: ["events"] }), kept: true },
    "notify.send": alone(() => null),
    "hooks.collect": alone(() => ({})),
  });

  // Seed initial task + dependent task (outside explore steps: world setup runs before exploring = true).
  const t1 = await rt.call("task_create", { channel: "work", body: "Do it", profile: "owner" }, ALICE);
  const t2 = await rt.call("task_create", { channel: "work", body: "Then this", profile: "owner", needs: [t1.id] }, ALICE);
  world.taskId = t1.id;
  world.afterId = t2.id;

  if (withAttachment) {
    const m = await rt.call("post", { channel: "work", body: "A picture", profile: "owner" }, ALICE);
    await rt.sql(KEY, "insert into attachments (id, message_id, blob, name, mime_type, size, created_at) values ('a1', ?, 'files/a.png', 'a.png', 'image/png', 1, '2026-01-01')", m.id);
    world.bucket.set("files/a.png", "a picture");
    world.messageId = m.id;
  }

  return world;
}

async function checkAlarmsAndFiles(world: World, checkFiles = false): Promise<string | null> {
  const alarm = await rt.getAlarm(KEY);
  const [{ at: first }] = await rt.sql<{ at: number | null }>(
    KEY,
    "select min(at) as at from (select min(lease_until) as at from tasks where state = 'claimed' and lease_until is not null union all select min(next_run_at) from schedules where failed is null)",
  );
  if (first !== null && (alarm === null || alarm > first)) {
    return `earliest lease/schedule is at ${first} ms, but Actor alarm is ${alarm}`;
  }
  if (checkFiles) {
    const attached = new Set((await rt.sql<{ blob: string }>(KEY, "select blob from attachments")).map((r) => r.blob));
    const queued = new Set((await rt.sql<{ blob: string }>(KEY, "select blob from removed_files")).map((r) => r.blob));
    for (const file of world.bucket.under("files/")) {
      if (!attached.has(file) && !queued.has(file)) return `${file} is in the bucket, attached to no message, and not queued for removal`;
    }
    if (queued.size > 0 && (alarm === null || alarm > Date.now() + 61_000)) {
      return `${[...queued].join(", ")} pending removal, but Actor alarm is ${alarm}`;
    }
  }
  return null;
}

/** What the board says to a call it refuses, or what it returned. */
const told = (call: Promise<any>) => call.catch((e) => (e instanceof Failed && e.name === "RefusedError" ? { refused: e.message } : Promise.reject(e)));

function agentRequest(profile: string) {
  return async (world: World) => {
    await step(`claim ${profile}`);
    const claimed = await told(rt.call("task_claim", { id: world.taskId, profile }, ALICE));
    if (claimed.refused) return claimed;
    await step(`complete ${profile}`);
    return told(rt.call("task_complete", { id: world.taskId, result: profile, epoch: claimed.epoch, token: claimed.token, profile }, ALICE));
  };
}

/** The clock moves on by `ms`, and the Actor's alarm rings where it's due. */
const passes = (ms: number, what: string) => async () => {
  await step(what);
  clock.jump(ms);
  await rt.alarm(KEY);
};

export const scenarios: Scenario<World>[] = [
  {
    name: "two agents claim and complete one task as a clock passes the first's lease",
    world: () => makeWorld(false),
    requests: { a: agentRequest("a"), b: agentRequest("b"), clock: passes(2 * 60 * 60 * 1000, "clock passes the lease") },
    after: async (world) => {
      world.epoch = (await rt.sql<{ claim_epoch: number }>(KEY, "select claim_epoch from tasks where root_id = ?", world.taskId))[0]!.claim_epoch;
      world.wrong = await checkAlarmsAndFiles(world);
    },
    crashes: 1,
    loses: 1,
    always(run) {
      const world = run.world as World;
      const completed = Object.entries(run.results).filter(([, r]) => r?.state === "completed");
      if (completed.length > 1) return "both agents completed the task";
      const lost = Object.entries(run.results).filter(([, r]) => typeof r?.refused === "string" && r.refused.startsWith("claim_lost"));
      if (lost.length > 0 && world.epoch! < 2) return `claim_lost (${JSON.stringify(lost)}) though no other agent claimed it (epoch ${world.epoch})`;
      return world.wrong ?? null;
    },
  },
  {
    name: "a schedule made as the alarm runs, and an agent claims the task",
    world: () => makeWorld(false),
    requests: {
      schedule: async () => {
        await step("schedule_create");
        return rt.call("schedule_create", { target: "work", body: "Standup", in_seconds: 60, every_seconds: 3600, profile: "owner" }, ALICE);
      },
      tick: passes(2 * 60 * 1000, "clock passes two minutes"),
      a: agentRequest("a"),
    },
    after: async (world) => void (world.wrong = await checkAlarmsAndFiles(world)),
    crashes: 1,
    loses: 1,
    always: ({ world }) => world.wrong ?? null,
  },
  {
    name: "a message with a file deleted, as the alarm runs",
    world: () => makeWorld(true),
    requests: {
      delete: async (world) => {
        await step("delete message");
        return rt.call("delete_message", { id: world.messageId, profile: "owner" }, ALICE);
      },
      tick: passes(2 * 60 * 1000, "clock passes two minutes"),
    },
    after: async (world) => void (world.wrong = await checkAlarmsAndFiles(world, true)),
    crashes: 1,
    loses: 1,
    always: ({ world }) => world.wrong ?? null,
  },
];
