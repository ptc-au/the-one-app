// The network's storage for the model checker, and the `one` module `run.ts` imports, for the checks here. The database
// and the bucket are soft-delete's (`apps/soft-delete/v8/checks/fakes.ts`).
import { ask } from "../../../../tooling/explore/explore.ts";
import type { Storage } from "../server/storage.ts";

Bun.plugin({
  name: "one",
  setup(build) {
    build.module("one", () => ({ loader: "object", exports: { RefusedError: class RefusedError extends Error {} } }));
  },
});

/** A step's label: an object's name is random, so a replay would never match it. */
const label = (name: string) => (name.startsWith("objects/") ? "an object" : name);

const bytes = async (value: unknown) =>
  typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : new Uint8Array(await new Response(value as ReadableStream).arrayBuffer());

/** S3-compatible storage: each request a step, and an object written when the checker's clock says. */
export class Store implements Storage {
  where = "storage";
  objects = new Map<string, { data: Uint8Array; modified: number }>();

  async put(name: string, body: unknown) {
    const data = await bytes(body);
    await ask(`storage put ${label(name)}`, () => void this.objects.set(name, { data, modified: Date.now() }), false, { writes: [name] });
  }

  async get(name: string) {
    return ask(`storage get ${label(name)}`, () => {
      const one = this.objects.get(name);
      return one ? new Response(one.data.slice()) : null;
    }, true, { reads: [name] });
  }

  async remove(names: readonly string[]) {
    for (let at = 0; at < names.length; at += 1000) {
      const some = names.slice(at, at + 1000);
      await ask(`storage remove ${some.length} ${label(some[0])}`, () => void some.forEach((name) => this.objects.delete(name)), false, { writes: some });
    }
  }

  async *list(prefix: string) {
    yield* await ask(`storage list ${prefix}`, () =>
      [...this.objects].filter(([name]) => name.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, one]) => ({ name, modified: one.modified })),
    true);
  }

  /** The objects every backup's list in the storage holds, by backup. */
  held() {
    const lists = [...this.objects].filter(([name]) => name.startsWith("backups/"));
    return new Map(lists.map(([name, one]) => [name, new Set((JSON.parse(new TextDecoder().decode(one.data)).blobs as { object: string }[]).map((blob) => blob.object))]));
  }

  /** The names of the objects there. */
  sent() {
    return new Set([...this.objects.keys()].filter((name) => name.startsWith("objects/")).map((name) => name.slice("objects/".length)));
  }
}
