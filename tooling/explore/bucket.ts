// The network's bucket, for checks of apps on the runtime (`runtime.ts`): what the server answers `env.ARTIFACTS` and
// `env.BLOBS` (one artifact's blobs) with, each call one step that lands whole or not at all, a conditional write
// atomically (https://developers.cloudflare.com/r2/reference/consistency/), but a move, which the server does a blob at
// a time: each copied, then all removed, so one cut short leaves both.
import { step } from "./explore.ts";
import type { Answers } from "./runtime.ts";

type OnlyIf = { etagMatches?: string; etagDoesNotMatch?: string };

export class Bucket {
  blobs = new Map<string, { data: string; etag: string; at: number }>();
  #tags = 0;

  /** Puts a blob, outside of any step, as a world begins. */
  set(key: string, data: string) {
    this.blobs.set(key, { data, etag: `"${++this.#tags}"`, at: Date.now() });
  }

  /** What's under `prefix`, by key. */
  under(prefix: string) {
    return [...this.blobs.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  #object(key: string, within = "") {
    const blob = this.blobs.get(within + key);
    return blob ? { key, size: blob.data.length, etag: blob.etag } : null;
  }

  /**
   * `env.ARTIFACTS`' answers, and `env.BLOBS`', whose keys are within an artifact (`args.artifact`), or for the app's
   * own artifact (named "" as the runtime asks), at the bucket's root.
   */
  answers(): Answers {
    const of = (kind: "artifacts" | "blobs") => {
      const within = (args: any) => (kind === "blobs" && args.artifact ? `${args.artifact}/` : "");
      // Named apart from any other store's, a list by what its names start with.
      const keyed = (op: string, touches: "reads" | "writes", answer: (args: any, within: string) => unknown) => ({
        answer: (args: any) => answer(args, within(args)),
        label: (args: any) => `${op} ${within(args)}${args.key ?? args.keys?.join(" ") ?? args.prefix ?? ""}`,
        touches: (args: any) => ({
          [touches]: (args.keys ?? (args.key !== undefined ? [args.key] : [`${args.prefix ?? ""}*`])).map((name: string) => `bucket/${within(args)}${name}`),
        }),
      });
      return {
        [`${kind}.head`]: keyed("head", "reads", ({ key }, at) => this.#object(key, at)),
        [`${kind}.get`]: keyed("get", "reads", ({ key }, at) => {
          const object = this.#object(key, at);
          return object && { ...object, body: this.blobs.get(at + key)!.data };
        }),
        [`${kind}.put`]: keyed("put", "writes", ({ key, body, onlyIf }: { key: string; body?: string; onlyIf?: OnlyIf }, at) => {
          const had = this.blobs.get(at + key);
          if (onlyIf?.etagDoesNotMatch === "*" && had) return null;
          if (onlyIf?.etagMatches !== undefined && had?.etag !== onlyIf.etagMatches) return null;
          this.set(at + key, body ?? "");
          return this.#object(key, at);
        }),
        [`${kind}.delete`]: keyed("delete", "writes", ({ keys }, at) => void keys.forEach((key: string) => this.blobs.delete(at + key))),
        [`${kind}.list`]: keyed("list", "reads", ({ prefix = "", cursor, startAfter, limit = 1000 }, at) => {
          const from = cursor ?? startAfter ?? "";
          const keys = this.under(at + prefix).map((key) => key.slice(at.length)).filter((key) => key > from);
          const page = keys.slice(0, limit);
          return { objects: page.map((key) => this.#object(key, at)), truncated: keys.length > limit, cursor: keys.length > limit ? page.at(-1) : undefined, delimitedPrefixes: [] };
        }),
      };
    };
    return {
      ...of("artifacts"),
      ...of("blobs"),
      // Opening an artifact reads nothing of the bucket: who may is the server's to say, which a scenario answers apart.
      "blobs.open": { answer: ({ name }) => ({ name }), touches: () => ({}) },
      "artifacts.move": {
        answer: async ({ from, to }) => {
          const blobs = this.under(from);
          for (const blob of blobs) {
            const at = to + blob.slice(from.length);
            const there = this.blobs.get(at);
            if (there && there.data !== this.blobs.get(blob)!.data) throw new Error(`${at} is there already, and isn't the same`);
            this.set(at, this.blobs.get(blob)!.data);
          }
          // Copied, not yet removed: the server may stop here.
          if (blobs.length) await step(`move ${from}: remove`);
          for (const blob of blobs) this.blobs.delete(blob);
        },
        label: ({ from }) => `move ${from}`,
        touches: ({ from, to }) => ({ writes: [`bucket/${from}*`, `bucket/${to}*`] }),
      },
    };
  }
}
