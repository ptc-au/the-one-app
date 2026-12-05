// A restore never brings back part of something that was being erased: `bun tooling/explore/explore.ts
// apps/backups/v8/checks/restore.ts`, after `bun install` in `apps/backups/v8`.
//
// It runs the real `Run` (`server/run.ts`) backing up while the real `Items` of Recently Deleted
// (`apps/soft-delete/v8/server/items.ts`) purges alice's deleted note, in every interleaving the bucket could take their
// calls in, then restores what the backup holds of alice into an empty bucket: each artifact of the item comes back
// whole or not at all. And a check cut short at any step is carried on by the next, which reads the backup whole.
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { Items } from "../../../soft-delete/v8/server/items.ts";
import { Bucket, sql } from "../../../soft-delete/v8/checks/fakes.ts";
import { Store } from "./fakes.ts";

const { check, MIGRATIONS, restore, Run } = await import("../server/run.ts");
const { split } = await import("../server/lists.worker.ts");

const note = "users/alice/made/notes/7/";
const aside = "users/alice/made/soft-delete/i1/0/";
const blobs = ["text", "title", "photo"];

type World = { db: ReturnType<typeof sql>; bucket: Bucket; store: Store; items: Items; back?: Bucket };

const holder = (world: World) =>
  new Run({ sql: world.db, artifacts: world.bucket, storage: () => world.store, changing: async () => world.items.changing(), own: "network/own/backups/", server: "s1", progress: () => {}, split: async (data, page) => split(data, page) });

/** Alice's note, deleted and aside, waiting to be purged, beside her other note. */
async function deleted(): Promise<World> {
  const bucket = new Bucket();
  for (const blob of blobs) bucket.set(aside + blob, `${blob} of 7`);
  bucket.set("users/alice/made/notes/8/text", "Call Bob");
  const items = sql(["create table items (id text primary key, record text not null)"]);
  items.exec("insert into items (id, record) values ('i1', ?)", JSON.stringify({ state: "deleted", moved: true, artifacts: ["users/alice/made/notes/7"], owner: "users/alice", by: "users/alice", agent: false, at: 0, title: "7" }));
  return { db: sql(MIGRATIONS), bucket, store: new Store(), items: new Items({ sql: items, artifacts: bucket, moved: async () => ({}) }) };
}

/** What the newest backup holds of alice, restored into an empty bucket. */
async function restored(world: World) {
  world.back = new Bucket("restored");
  await restore(world.back, world.store, undefined, "users/alice/");
}

const whole: Scenario<World>["always"] = ({ world, results }) => {
  if (Object.values(results).some((one) => one?.threw)) return `a call failed: ${JSON.stringify(results)}`;
  for (const prefix of [note, aside]) {
    const back = world.back!.under(prefix).length;
    if (back !== 0 && back !== blobs.length) return `${prefix} came back in part: ${back} of ${blobs.length} blobs`;
  }
  if (world.back!.under("users/alice/made/notes/8/").length !== 1) return "her other note didn't come back";
  return null;
};

export const scenarios: Scenario<World>[] = [
  {
    name: "a backup is made while alice's deleted note is purged, then restored",
    world: deleted,
    requests: { backup: (world) => holder(world).now(), purge: (world) => world.items.purge("i1") },
    after: restored,
    always: whole,
  },
  {
    name: "a check cut short at any step is carried on, and reads the backup whole",
    world: async () => {
      const world = await deleted();
      await holder(world).now();
      clock.jump(60_000);
      return world;
    },
    requests: { check: (world) => check({ sql: world.db, progress: () => {} }, world.store) },
    after: async (world) => {
      (world as World & { checked?: unknown }).checked = await check({ sql: world.db, progress: () => {} }, world.store);
    },
    crashes: 1,
    always: ({ world }) => {
      const checked = (world as World & { checked?: { backup: string | null; objects?: number } }).checked;
      return checked?.backup && checked.objects === 1 ? null : `the check carried on read ${JSON.stringify(checked)}`;
    },
  },
];
