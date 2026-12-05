// A prune never removes an object a kept backup holds: `bun tooling/explore/explore.ts apps/backups/v8/checks/prune.ts`,
// after `bun install` in `apps/backups/v8`.
//
// It runs Backups on the runtime, over the network's bucket and its storage (`storage.ts`), after backups made
// over a day, as blobs changed, went and came back as they were (an object held by backups apart, not in a row), so
// the next, three days on, retires some and sends two. That backup is cut short at any step, its Actor's instance gone,
// and carried on by the next. After each interleaving, every object a kept backup holds is in the storage and kept
// here, and what's kept here is what they hold; one sent but not kept as the backup was cut short is left until it's
// an hour old, and the next backup after that removes it. The same holds where the database never kept any of it, as
// after a restore of the network, which a backup reads back from the storage's lists first. And two asked at once make
// one backup, the other told it's under way.
import { Bucket } from "../../../../tooling/explore/bucket.ts";
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { runtime } from "../../../../tooling/explore/runtime.ts";
import { ENVIRONMENT, Store } from "./storage.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);

type World = { bucket: Bucket; store: Store; first?: string | null; wrong?: string | null };

/** A backup, as the Backups Actor makes one where it's asked: what it made, or "running". */
const backUp = () => rt.message("network", "backUp");

/** Backups made over a day: a and b; b changed and c added; b back as it was and c gone. Then, three days on, a changes and d is new. */
async function days(fresh = false): Promise<World> {
  const world: World = { bucket: new Bucket(), store: new Store() };
  await rt.reset({ ...world.bucket.answers(), ...world.store.answers(), "hooks.collect": () => ({}), "telemetry.record": () => null, "notify.send": () => null }, ENVIRONMENT);
  world.bucket.set("users/alice/own/notes/a", "a1");
  world.bucket.set("users/alice/own/notes/b", "b1");
  await backUp();
  clock.jump(2 * 3_600_000);
  world.bucket.set("users/alice/own/notes/b", "b2");
  world.bucket.set("users/alice/own/notes/c", "c1");
  await backUp();
  clock.jump(2 * 3_600_000);
  world.bucket.set("users/alice/own/notes/b", "b1");
  world.bucket.blobs.delete("users/alice/own/notes/c");
  await backUp();
  clock.jump(3 * 86_400_000);
  world.bucket.set("users/alice/own/notes/a", "a2");
  world.bucket.set("users/alice/own/notes/d", "d1");
  // After a restore of the network, nothing of this app's database is there.
  if (fresh) for (const { name } of await rt.sql<{ name: string }>("network", "select name from sqlite_master where type = 'table' and name not like '\\_%' escape '\\'")) await rt.sql("network", `delete from ${name}`);
  return world;
}

/** What's wrong with the storage and what's kept of it, if anything: `orphans` whether objects nothing keeps may be there. */
async function wrong({ store }: World, orphans: boolean) {
  const lists = store.held();
  const kept = new Set((await rt.sql<{ name: string }>("network", "select name from backups")).map((row) => `backups/${row.name}`));
  if ([...lists.keys()].sort().join() !== [...kept].sort().join()) return `the storage's lists ${[...lists.keys()]} aren't the backups kept ${[...kept]}`;
  const held = new Set([...lists.values()].flatMap((objects) => [...objects]));
  const sent = store.sent();
  const recorded = new Set((await rt.sql<{ object: string }>("network", "select object from objects")).map((row) => row.object));
  const missing = [...held].filter((object) => !sent.has(object) || !recorded.has(object));
  if (missing.length) return `objects a kept backup holds aren't in the storage or kept: ${missing}`;
  if ([...recorded].some((object) => !held.has(object))) return "objects no kept backup holds are kept";
  if (!orphans && [...sent].some((object) => !held.has(object))) return "objects no kept backup holds are in the storage";
  return null;
}

/** The next backup carries on what was cut short; then, over an hour on, the next leaves only what's held. */
async function carry(world: World) {
  if ((await rt.sql("network", "select 1 from run")).length) await backUp();
  world.first = await wrong(world, true);
  clock.jump(2 * 3_600_000);
  await backUp();
  world.wrong = await wrong(world, false);
}

const always: Scenario<World>["always"] = ({ world, results }) => {
  if (Object.values(results).some((one) => one?.threw)) return `a backup failed: ${JSON.stringify(results)}`;
  return world.first ?? world.wrong ?? null;
};

export const scenarios: Scenario<World>[] = [
  { name: "a backup that retires two is cut short at any step, and carried on by the next", world: () => days(), requests: { backup: backUp }, after: carry, crashes: 1, always },
  { name: "the same, where the database kept nothing of the storage, as after a restore", world: () => days(true), requests: { backup: backUp }, after: carry, crashes: 1, always },
  {
    name: "two asked at once make one backup",
    world: () => days(),
    requests: {
      both: async () => {
        const [a, b] = await Promise.all([backUp(), backUp()]);
        if ((a === "running") === (b === "running")) throw new Error(`both were ${a === "running" ? "told one's under way" : "made"}`);
      },
    },
    after: carry,
    always,
  },
];
