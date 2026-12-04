// Each span and log the edge holds is kept in the bucket once, in a blob of its signal: `bun tooling/explore/explore.ts apps/greptimedb/edge/checks/alarm.ts`,
// after `bun install` in `apps/greptimedb/edge`.
//
// It runs the real `Batch` Durable Object over a fake for its storage, where each call is a step, and the bucket's
// conditional write (`OWN.write`), which the network may lose, or its answer, hold up or land twice. Its alarm runs as
// Cloudflare runs one, again where it threw, a couple of seconds on, while Logpush's requests add another minute's spans,
// and the Durable Object may stop at any step. After each interleaving, and the alarm run again till nothing's held, as
// Cloudflare does at least once, each export added is in exactly one blob, a log in a `.logs` one.
import { ask, clock, Cut, step, type Scenario } from "../../../../tooling/explore/explore.ts";

/** A Durable Object's storage, as a Map keeps it, its keys in order, each call a step. */
class Storage {
  #kept = new Map<string, unknown>();
  #alarm: number | null = null;
  async get(key: string | string[]) {
    await step("storage get");
    if (!Array.isArray(key)) return this.#kept.get(key);
    return new Map(key.filter((one) => this.#kept.has(one)).map((one) => [one, this.#kept.get(one)]));
  }
  async put(key: string | Record<string, unknown>, value?: unknown) {
    await step("storage put");
    for (const [one, entry] of Object.entries(typeof key === "string" ? { [key]: value } : key)) this.#kept.set(one, entry);
  }
  async list({ prefix }: { prefix: string }) {
    await step("storage list");
    return new Map([...this.#kept].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  async delete(keys: string | string[]) {
    await step("storage delete");
    for (const key of Array.isArray(keys) ? keys : [keys]) this.#kept.delete(key);
  }
  async getAlarm() {
    return this.#alarm;
  }
  async setAlarm(at: number) {
    this.#alarm = at;
  }
  held() {
    return [...this.#kept.keys()].filter((key) => key.startsWith("otlp/") || key.startsWith("minute."));
  }
}

/** The bucket: a write lands only where there's nothing (https://developers.cloudflare.com/r2/api/s3/api/). */
const bucket = new Map<string, Uint8Array>();
const env = {
  OWN: {
    write: (name: string, data: Uint8Array) =>
      ask("write the minute", () => {
        if (bucket.has(name)) return false;
        bucket.set(name, data);
        return true;
      }),
  },
};

Bun.plugin({
  name: "cloudflare:workers",
  setup(build) {
    build.module("cloudflare:workers", () => ({
      loader: "object",
      exports: {
        env,
        DurableObject: class {
          constructor(
            public ctx: unknown,
            public env: unknown,
          ) {}
        },
      },
    }));
  },
});
const { Batch } = await import("../worker.ts");

type World = { batch: InstanceType<typeof Batch>; storage: Storage; added: string[] };
const exported = (name: string) => new TextEncoder().encode(`<${name}>`);

/** The alarm, as Cloudflare runs it: again a couple of seconds on where it threw. */
async function alarm(world: World) {
  try {
    await world.batch.alarm();
  } catch (error) {
    if (error instanceof Cut) throw error;
    clock.jump(2_000);
    await world.batch.alarm();
  }
}

export const scenarios: Scenario<World>[] = [
  {
    name: "the edge keeps a minute's spans as its alarm is run again where it threw, and Logpush's requests add more",
    world: async () => {
      bucket.clear();
      const storage = new Storage();
      const batch = new Batch({ storage } as never, env as never);
      const world = { batch, storage, added: [] as string[] };
      // Two of Logpush's requests' spans and a log, held as their minute ends.
      for (const name of ["a", "b"]) await batch.add({ traces: exported(name) }), world.added.push(name);
      await batch.add({ logs: exported("l") }), world.added.push("l");
      clock.jump(60_000);
      return world;
    },
    requests: {
      alarm,
      tail: async (world) => {
        await world.batch.add({ traces: exported("c"), logs: exported("m") });
        world.added.push("c", "m");
      },
    },
    // Cloudflare runs the alarm again till it ends (at least once), and the next minute's alarm keeps what was added.
    after: async (world) => {
      for (let tries = 0; tries < 3 && world.storage.held().length; tries++) {
        clock.jump(60_000);
        await world.batch.alarm();
      }
    },
    crashes: 1,
    loses: 1,
    always: ({ world }) => {
      const text = (extension: string) =>
        new TextDecoder().decode(new Uint8Array([...bucket].filter(([name]) => name.endsWith(`.${extension}`)).flatMap(([, data]) => [...data])));
      const kept = { a: text("traces"), b: text("traces"), c: text("traces"), l: text("logs"), m: text("logs") };
      const wrong = Object.entries(kept).map(([name, blobs]) => [name, blobs.split(`<${name}>`).length - 1, world.added.includes(name) ? 1 : 0]).filter(([, times, added]) => times !== added);
      return wrong.length ? `kept ${wrong.map(([name, times, added]) => `${name} ${times} times, added ${added}`).join(", ")}, in ${bucket.size} blobs` : null;
    },
  },
];
