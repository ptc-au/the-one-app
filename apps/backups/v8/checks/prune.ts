// A prune never removes an object a kept backup holds: `bun tooling/explore/explore.ts apps/backups/v8/checks/prune.ts`,
// after `bun install` in `apps/backups/v8`.
//
// It runs the real `Run` (`server/run.ts`) over the model checker's database, bucket and storage, after backups made
// over a day, as blobs changed, went and came back as they were (an object held by backups apart, not in a row), so
// the next, three days on, retires some and sends two. That backup is cut short at any step, its holder gone, and carried on by the
// next holder of the database. After each interleaving, every object a kept backup holds is in the storage and kept
// here, and what's kept here is what they hold; one sent but not kept as the backup was cut short is left until it's
// an hour old, and the next backup after that removes it. The same holds where the database never kept any of it, as
// after a restore of the network, which a backup reads back from the storage's lists first. And two asked at once make
// one backup, the other told it's under way.
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { Bucket, sql } from "../../../soft-delete/v8/checks/fakes.ts";
import { Store } from "./fakes.ts";

const { MIGRATIONS, Run } = await import("../server/run.ts");
const { split } = await import("../server/lists.worker.ts");

type World = { db: ReturnType<typeof sql>; bucket: Bucket; store: Store };
const holder = ({ db, bucket, store }: World, server = "s1") =>
  new Run({ sql: db, artifacts: bucket, storage: () => store, changing: async () => [], own: "network/own/backups/", server, progress: () => {}, split: async (data, page) => split(data, page) });

/** Backups made over a day: a and b; b changed and c added; b back as it was and c gone. Then, three days on, a changes and d is new. */
async function days(fresh = false): Promise<World> {
  const world = { db: sql(MIGRATIONS), bucket: new Bucket(), store: new Store() };
  world.bucket.set("users/alice/own/notes/a", "a1");
  world.bucket.set("users/alice/own/notes/b", "b1");
  await holder(world).now();
  clock.jump(2 * 3_600_000);
  world.bucket.set("users/alice/own/notes/b", "b2");
  world.bucket.set("users/alice/own/notes/c", "c1");
  await holder(world).now();
  clock.jump(2 * 3_600_000);
  world.bucket.set("users/alice/own/notes/b", "b1");
  world.bucket.blobs.delete("users/alice/own/notes/c");
  await holder(world).now();
  clock.jump(3 * 86_400_000);
  world.bucket.set("users/alice/own/notes/a", "a2");
  world.bucket.set("users/alice/own/notes/d", "d1");
  // After a restore of the network, nothing of this app's database is there.
  if (fresh) world.db = sql(MIGRATIONS);
  return world;
}

/** What's wrong with the storage and what's kept of it, if anything: `orphans` whether objects nothing keeps may be there. */
function wrong({ db, store }: World, orphans: boolean) {
  const lists = store.held();
  const kept = new Set(db.exec<{ name: string }>("select name from backups").toArray().map((row) => `backups/${row.name}`));
  if ([...lists.keys()].sort().join() !== [...kept].sort().join()) return `the storage's lists ${[...lists.keys()]} aren't the backups kept ${[...kept]}`;
  const held = new Set([...lists.values()].flatMap((objects) => [...objects]));
  const sent = store.sent();
  const recorded = new Set(db.exec<{ object: string }>("select object from objects").toArray().map((row) => row.object));
  const missing = [...held].filter((object) => !sent.has(object) || !recorded.has(object));
  if (missing.length) return `objects a kept backup holds aren't in the storage or kept: ${missing}`;
  if ([...recorded].some((object) => !held.has(object))) return "objects no kept backup holds are kept";
  if (!orphans && [...sent].some((object) => !held.has(object))) return "objects no kept backup holds are in the storage";
  return null;
}

/** The next holder carries on what was cut short; then, over an hour on, the next backup leaves only what's held. */
async function carry(world: World) {
  if (world.db.exec("select 1 from run").toArray().length) await holder(world, "s2").now();
  (world as World & { first?: string | null }).first = wrong(world, true);
  clock.jump(2 * 3_600_000);
  await holder(world, "s2").now();
}

const always: Scenario<World>["always"] = ({ world, results }) => {
  if (Object.values(results).some((one) => one?.threw && !/Cut|cut short/.test(String(one.threw)))) return `a backup failed: ${JSON.stringify(results)}`;
  return (world as World & { first?: string | null }).first ?? wrong(world, false);
};

export const scenarios: Scenario<World>[] = [
  { name: "a backup that retires two is cut short at any step, and carried on by the next holder", world: () => days(), requests: { backup: (world) => holder(world).now() }, after: carry, crashes: 1, always },
  { name: "the same, where the database kept nothing of the storage, as after a restore", world: () => days(true), requests: { backup: (world) => holder(world).now() }, after: carry, crashes: 1, always },
  {
    name: "two asked at once on the same holder make one backup",
    world: () => days(),
    requests: {
      both: async (world) => {
        const run = holder(world);
        const [a, b] = await Promise.all([run.now(), run.now()]);
        if ((a === "running") === (b === "running")) throw new Error(`both were ${a === "running" ? "told one's under way" : "made"}`);
      },
    },
    after: carry,
    always,
  },
];
