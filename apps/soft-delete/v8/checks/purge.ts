// A purge cut short is carried on until it's done: `bun tooling/explore/explore.ts apps/soft-delete/v8/checks/purge.ts`.
//
// It runs Recently Deleted on the runtime (`purge` and the clock's `expire`), over the network's bucket
// (`tooling/explore/bucket.ts`), where a call may stop at any step, or two of the clock's run at once.
// After each interleaving, and the clock of three later days on a holder that didn't stop, the item's row is gone and
// so is every blob of it, however the record reads: with a `since` or, as one an older build wrote, without.
import { Bucket } from "../../../../tooling/explore/bucket.ts";
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { runtime } from "../../../../tooling/explore/runtime.ts";
import type { Item } from "../server/items.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
const ALICE = { caller: { kind: "person", user: "users/alice" } };

const note = "users/alice/made/notes/7";
const aside = "users/alice/made/soft-delete/i1/0";
const blobs: Record<string, string> = { text: "Buy milk", title: "Shopping", photo: "..." };
const record: Item = { state: "purging", moved: true, artifacts: [note], owner: "users/alice", by: "users/alice", agent: false, at: 0, title: "7" };

type World = { bucket: Bucket; rows?: string[] };

/** Alice's deleted note, and how much of it is aside. */
const world = (item: Item, kept: number) => async (): Promise<World> => {
  const bucket = new Bucket();
  for (const [blob, data] of Object.entries(blobs).slice(0, kept)) bucket.set(`${aside}/${blob}`, data);
  await rt.reset({ ...bucket.answers(), "hooks.validate": () => ({ ok: true }), "hooks.collect": () => ({}) });
  await rt.sql("network", "insert into items (id, record) values ('i1', ?)", JSON.stringify(item));
  return { bucket };
};

/** The clock, each day. */
const expire = () => rt.call("expire");

/** Later days: it's carried on, and where it failed once, tried again. */
const later = async (world: World) => {
  for (let day = 0; day < 3; day++) {
    clock.jump(25 * 3_600_000);
    await expire();
  }
  world.rows = (await rt.sql<{ id: string }>("network", "select id from items")).map(({ id }) => `row ${id}`);
};

const always: Scenario<World>["always"] = ({ world }) => {
  const left = [...(world.rows ?? []), ...world.bucket.under(note), ...world.bucket.under(aside)];
  return left.length ? `still there after the clock of later days: ${left.join(", ")}` : null;
};

export const scenarios: Scenario<World>[] = [
  {
    name: "a purge cut short at any step is carried on by the clock",
    world: world({ ...record, state: "deleted" }, 3),
    requests: { purge: () => rt.call("purge", { item: "i1" }, ALICE) },
    after: later,
    crashes: 1,
    always,
  },
  {
    // What a build that wrote no `since` left, and whatever of its blobs were erased before it was cut short.
    name: "a purging record with no since, and some of its blobs left, is carried on by two clocks at once",
    world: world(record, 2),
    requests: { a: expire, b: expire },
    after: later,
    crashes: 1,
    always,
  },
  {
    name: "a purging record with its blobs already gone is carried on and its row removed",
    world: world(record, 0),
    requests: { expire },
    after: later,
    crashes: 1,
    always,
  },
  {
    name: "a purging record with a since, cut short, is carried on",
    world: world({ ...record, since: 0 }, 1),
    requests: { expire },
    after: later,
    crashes: 1,
    always,
  },
];
