// Whether a database's next log entry is surely absent, in every interleaving: `bun tooling/explore/explore.ts
// core/edge/checks/absent.ts`, after `bun install` in `core/edge`.
//
// A server that took a database's lease has a write of the log's next entry signed, which lands whenever the bucket
// still takes its signature: the bucket checks that by its own clock, which no doc bounds against the presigner's, so
// it may land at any later step, a minute after or more. A write the presigner sends itself (`write`) tells `Changes`
// first as a signed one does, and lands no later than a signed one could, so it's the same step here. Meanwhile the server holding the lease looks at that entry
// twice, as it does every two seconds, through the presigner, which answers from what `Changes` knows where it's
// surely absent. It runs the real `Changes`. After each interleaving, no look was answered absent while the entry was there.
import { ask, clock, step, type Scenario } from "../../../tooling/explore/explore.ts";

/** A Durable Object's storage, as a Map keeps it: one get of several keys gives a Map of those there. */
class Storage {
  #kept = new Map<string, unknown>();
  async get(key: string | string[]) {
    if (!Array.isArray(key)) return this.#kept.get(key);
    return new Map(key.filter((one) => this.#kept.has(one)).map((one) => [one, this.#kept.get(one)]));
  }
  async put(key: string, value: unknown) {
    this.#kept.set(key, value);
  }
}

Bun.plugin({
  name: "cloudflare:workers",
  setup(build) {
    build.module("cloudflare:workers", () => ({
      loader: "object",
      exports: {
        env: {},
        DurableObject: class {
          constructor(
            public ctx: unknown,
            public env: unknown,
          ) {}
        },
        WorkerEntrypoint: class {},
      },
    }));
  },
});
const { Changes } = await import("../presigner/presigner.ts");

const ENTRY = "users/alice/own/notes/db/log/0000000000000004";

type World = { changes: InstanceType<typeof Changes>; bucket: Set<string>; looks: { answer: string; there: boolean }[] };

/** The holder looks at the log's next entry, as `read` in the presigner does: absent from `Changes`, or the bucket. */
async function look(world: World) {
  const asked = await ask("asks Changes", () => world.changes.ask([], ENTRY), true);
  if (asked.absent) return world.looks.push({ answer: "absent", there: world.bucket.has(ENTRY) });
  if (await ask("reads the bucket", () => world.bucket.has(ENTRY), true)) return world.looks.push({ answer: "there", there: true });
  world.looks.push({ answer: "not there yet", there: false });
  await ask("tells Changes it's not there", () => world.changes.absent(ENTRY));
}

export const scenarios: Scenario<World>[] = [
  {
    name: "a write of a log's next entry signed, landing whenever the bucket's clock takes it, as the holder looks twice",
    world: async () => {
      const changes = new Changes({ storage: new Storage() } as never, {} as never);
      // Its log was written before, so the presigner has signed one of its entries.
      await changes.writing("users/alice/own/notes/db/log/0000000000000003");
      clock.jump(120_000);
      return { changes, bucket: new Set(), looks: [] };
    },
    requests: {
      taker: async (world) => {
        await ask("has its write signed", () => world.changes.writing(ENTRY));
        await ask("its write lands", () => world.bucket.add(ENTRY));
      },
      holder: async (world) => {
        await look(world);
        await look(world);
      },
      // The presigner's clock moves on past what it signed, by however long: a minute here.
      clock: async () => {
        await step("a minute passes");
        clock.jump(70_000);
      },
    },
    crashes: 1,
    loses: 1,
    always: ({ world }) => {
      const wrong = world.looks.find((looked: { answer: string; there: boolean }) => looked.answer === "absent" && looked.there);
      return wrong ? "a look was answered absent from what Changes knew while the entry was in the bucket" : null;
    },
  },
];
