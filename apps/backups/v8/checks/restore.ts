// A restore never brings back part of something that was being erased: `bun tooling/explore/explore.ts
// apps/backups/v8/checks/restore.ts`, after `bun install` in `apps/backups/v8`.
//
// It runs Backups backing up while Recently Deleted (`apps/soft-delete`) purges alice's deleted note, both on the
// runtime over one bucket (`tooling/explore/bucket.ts`), in every interleaving the bucket could take their calls in, a
// backup asking Recently Deleted what it may be changing as the server's `env.HOOKS` would. Then it restores what the
// backup holds of alice into the bucket emptied: each artifact of the item comes back whole or not at all. And a check
// cut short at any step is carried on by the next, which reads the backup whole.
import { Bucket } from "../../../../tooling/explore/bucket.ts";
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { alone, database, runtime } from "../../../../tooling/explore/runtime.ts";
import { ENVIRONMENT, Store } from "./storage.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
const recently = runtime(new URL("../../../soft-delete/v8", import.meta.url).pathname);
recently.watched = true;
const ALICE = { caller: { kind: "person", user: "users/alice" } };

const note = "users/alice/made/notes/7/";
const aside = "users/alice/made/soft-delete/i1/0/";
const blobs = ["text", "title", "photo"];

type World = { bucket: Bucket; store: Store; checked?: { backup: string | null; objects?: number } };

/** Alice's note, deleted and aside, waiting to be purged, beside her other note. */
async function deleted(): Promise<World> {
  const world: World = { bucket: new Bucket(), store: new Store() };
  for (const blob of blobs) world.bucket.set(aside + blob, `${blob} of 7`);
  world.bucket.set("users/alice/made/notes/8/text", "Call Bob");
  await recently.reset({ ...world.bucket.answers(), "hooks.validate": alone(() => ({ ok: true })), "hooks.collect": alone(() => ({})) });
  const item = { state: "deleted", moved: true, artifacts: ["users/alice/made/notes/7"], owner: "users/alice", by: "users/alice", agent: false, at: 0, title: "7" };
  await recently.sql("network", "insert into items (id, record) values ('i1', ?)", JSON.stringify(item));
  await rt.reset(
    {
      ...world.bucket.answers(),
      ...world.store.answers(),
      // Recently Deleted is the one app that hooks `changing`.
      "hooks.collect": {
        answer: async ({ hook }) => (hook === "changing" ? { "soft-delete": await recently.call("changing", {}) } : {}),
        touches: ({ hook }) => (hook === "changing" ? { reads: [database("soft-delete")] } : {}),
      },
      owns: alone(() => true),
      "telemetry.record": alone(() => null),
      "notify.send": alone(() => null),
    },
    ENVIRONMENT,
  );
  return world;
}

/** What the newest backup holds of alice, restored into the bucket emptied. */
async function restored(world: World) {
  world.bucket.blobs.clear();
  await rt.call("restore", { blobs: "users/alice/" }, ALICE);
}

const whole: Scenario<World>["always"] = ({ world, results }) => {
  if (Object.values(results).some((one) => one?.threw)) return `a call failed: ${JSON.stringify(results)}`;
  for (const prefix of [note, aside]) {
    const back = world.bucket.under(prefix).length;
    if (back !== 0 && back !== blobs.length) return `${prefix} came back in part: ${back} of ${blobs.length} blobs`;
  }
  if (world.bucket.under("users/alice/made/notes/8/").length !== 1) return "her other note didn't come back";
  return null;
};

export const scenarios: Scenario<World>[] = [
  {
    name: "a backup is made while alice's deleted note is purged, then restored",
    world: deleted,
    requests: { backup: () => rt.message("network", "backUp"), purge: () => recently.call("purge", { item: "i1" }, ALICE) },
    after: restored,
    always: whole,
  },
  {
    name: "a check cut short at any step is carried on, and reads the backup whole",
    world: async () => {
      const world = await deleted();
      await rt.message("network", "backUp");
      clock.jump(60_000);
      return world;
    },
    requests: { check: () => rt.call("check", {}, ALICE) },
    after: async (world) => {
      world.checked = await rt.call("check", {}, ALICE);
    },
    crashes: 1,
    always: ({ world }) => (world.checked?.backup && world.checked.objects === 1 ? null : `the check carried on read ${JSON.stringify(world.checked)}`),
  },
];
