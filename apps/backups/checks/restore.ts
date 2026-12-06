// A restore never brings back part of something that was being erased: `bun tooling/explore/explore.ts
// apps/backups/checks/restore.ts`, after `bun install` in `apps/backups`.
//
// It runs Backups backing up while One Core's Soft Delete purges alice's deleted note, both over one bucket
// (`tooling/explore/bucket.ts`), in every interleaving the bucket could take their calls in, a backup asking
// `backups.changing` what Soft Delete may be changing as the server's `env.HOOKS` answers. Then it restores what the
// backup holds of alice into the bucket emptied: each artifact of the item comes back whole or not at all. And a check
// cut short at any step is carried on by the next, which reads the backup whole.
import { Bucket } from "../../../tooling/explore/bucket.ts";
import { clock, step, type Scenario } from "../../../tooling/explore/explore.ts";
import { alone, runtime } from "../../../tooling/explore/runtime.ts";
import { ENVIRONMENT, Store } from "./storage.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
const ALICE = { caller: { kind: "person", user: "users/alice" } };

const note = "users/alice/made/notes/7/";
const aside = "users/alice/made/soft-delete/i1/0/";
const blobs = ["text", "title", "photo"];

type PurgeState = "deleted" | "purging" | "gone";
type World = { bucket: Bucket; store: Store; purgeState: PurgeState; checked?: { backup: string | null; objects?: number } };

/** Alice's note, deleted and aside, waiting to be purged, beside her other note. */
async function deleted(): Promise<World> {
  const world: World = { bucket: new Bucket(), store: new Store(), purgeState: "deleted" };
  for (const blob of blobs) world.bucket.set(aside + blob, `${blob} of 7`);
  world.bucket.set("users/alice/made/notes/8/text", "Call Bob");
  await rt.reset(
    {
      ...world.bucket.answers(),
      ...world.store.answers(),
      // Core's Soft Delete answers `backups.changing` with its aside prefix while present, plus the artifact's prefix while not at rest.
      "hooks.collect": {
        answer: async ({ hook }) => {
          if (hook !== "changing") return {};
          if (world.purgeState === "gone") return { "soft-delete": [] };
          return { "soft-delete": world.purgeState === "deleted" ? [aside] : [aside, note] };
        },
        touches: ({ hook }) => (hook === "changing" ? { reads: ["db/soft-delete"] } : {}),
      },
      owns: alone(() => true),
      "telemetry.record": alone(() => null),
      "notify.send": alone(() => null),
    },
    ENVIRONMENT,
  );
  return world;
}

/** One Core's Soft Delete purging `i1`, step by step as `core/runtime/src/serve/soft_delete.rs` does. */
async function purgeAside(world: World) {
  await step("soft-delete: mark purging", { writes: ["db/soft-delete"] });
  world.purgeState = "purging";
  for (const blob of blobs) {
    const key = aside + blob;
    await step(`soft-delete: delete ${key}`, { writes: [`bucket/${key}`] });
    world.bucket.blobs.delete(key);
  }
  await step("soft-delete: delete row", { writes: ["db/soft-delete"] });
  world.purgeState = "gone";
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
    requests: { backup: () => rt.message("network", "backUp"), purge: (w) => purgeAside(w) },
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
