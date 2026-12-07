// A check cut short at any step is carried on by the next, which reads the backup whole: `bun tooling/explore/explore.ts
// apps/backups/checks/restore.ts`, after `bun install` in `apps/backups`.
//
// It runs Backups' check of alice's notes over one bucket (`tooling/explore/bucket.ts`), in every interleaving the
// bucket could take its calls in, cut short once.
import { Bucket } from "../../../tooling/explore/bucket.ts";
import { clock, type Scenario } from "../../../tooling/explore/explore.ts";
import { alone, runtime } from "../../../tooling/explore/runtime.ts";
import { ENVIRONMENT, Store } from "./storage.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
const ALICE = { caller: { kind: "person", user: "users/alice" } };

const note = "users/alice/made/notes/7/";
const blobs = ["text", "title", "photo"];

type World = { bucket: Bucket; store: Store; checked?: { backup: string | null; objects?: number } };

/** Alice's notes. */
async function notes(): Promise<World> {
  const world: World = { bucket: new Bucket(), store: new Store() };
  for (const blob of blobs) world.bucket.set(note + blob, `${blob} of 7`);
  world.bucket.set("users/alice/made/notes/8/text", "Call Bob");
  await rt.reset(
    {
      ...world.bucket.answers(),
      ...world.store.answers(),
      owns: alone(() => true),
      "telemetry.record": alone(() => null),
      "notify.send": alone(() => null),
    },
    ENVIRONMENT,
  );
  return world;
}

export const scenarios: Scenario<World>[] = [
  {
    name: "a check cut short at any step is carried on, and reads the backup whole",
    world: async () => {
      const world = await notes();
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
