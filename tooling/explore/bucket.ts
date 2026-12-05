// The network's bucket, for checks of apps on the runtime (`runtime.ts`): what the server answers `env.ARTIFACTS` with,
// each call one step that lands whole or not at all (https://developers.cloudflare.com/r2/reference/consistency/), but
// a move, which the server does a blob at a time: each copied, then all removed, so one cut short leaves both.
import { step } from "./explore.ts";
import type { Answers } from "./runtime.ts";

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

  #object(key: string) {
    const blob = this.blobs.get(key);
    return blob ? { key, size: blob.data.length, etag: blob.etag } : null;
  }

  /** `env.ARTIFACTS`' answers. */
  answers(): Answers {
    const keyed = (label: string, touches: "reads" | "writes", answer: (args: any) => unknown) => ({
      answer,
      label: (args: any) => `${label} ${args.key ?? args.keys?.join(" ") ?? args.prefix ?? args.from ?? ""}`,
      // Named apart from any other store's, a list or a move by what its names start with.
      touches: (args: any) => ({ [touches]: (args.keys ?? (args.key !== undefined ? [args.key] : args.from !== undefined ? [`${args.from}*`, `${args.to}*`] : [`${args.prefix ?? ""}*`])).map((name: string) => `bucket/${name}`) }),
    });
    return {
      "artifacts.head": keyed("head", "reads", ({ key }) => this.#object(key)),
      "artifacts.get": keyed("get", "reads", ({ key }) => {
        const object = this.#object(key);
        return object && { ...object, body: this.blobs.get(key)!.data };
      }),
      "artifacts.put": keyed("put", "writes", ({ key, body, onlyIf }) => {
        if (onlyIf?.etagDoesNotMatch === "*" && this.blobs.has(key)) return null;
        this.set(key, body ?? "");
        return this.#object(key);
      }),
      "artifacts.delete": keyed("delete", "writes", ({ keys }) => void keys.forEach((key: string) => this.blobs.delete(key))),
      "artifacts.list": keyed("list", "reads", ({ prefix = "", cursor, startAfter, limit = 1000 }) => {
        const from = cursor ?? startAfter ?? "";
        const keys = this.under(prefix).filter((key) => key > from);
        const page = keys.slice(0, limit);
        return { objects: page.map((key) => this.#object(key)), truncated: keys.length > limit, cursor: keys.length > limit ? page.at(-1) : undefined, delimitedPrefixes: [] };
      }),
      "artifacts.move": keyed("move", "writes", async ({ from, to }) => {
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
      }),
    };
  }
}
