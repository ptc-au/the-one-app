// The model checker's database and bucket, for checks of the V8 code (`tooling/explore`).
//
// The database is an Actor's SQLite, in memory. A turn's statements commit together up to its first `await`, and a
// holder that stops loses only what it held in memory, so no statement is a step: only the bucket's calls are, as each
// is a request across the network. A request to the bucket is one step and lands whole or not at all
// (https://developers.cloudflare.com/r2/reference/consistency/).
import { Database } from "bun:sqlite";
import type { Artifacts, BlobObject, SqlStorage, SqlStorageValue } from "one";

type ListOptions = Exclude<Parameters<Artifacts["list"]>[0], string>;
type Listed = { objects: BlobObject[]; truncated: boolean; cursor?: string; delimitedPrefixes: string[] };
import { alive, ask } from "../../../../tooling/explore/explore.ts";

/** An Actor's `ctx.storage.sql`, with `migrations` applied. */
export function sql(migrations: readonly string[]): SqlStorage & { db: Database } {
  const db = new Database(":memory:");
  for (const one of migrations) db.exec(one);
  return {
    db,
    databaseSize: 0,
    exec<Row extends Record<string, SqlStorageValue>>(query: string, ...bindings: SqlStorageValue[]) {
      // A holder that stopped runs nothing more, as an Actor's turn that never ran writes nothing.
      alive(query.trim().split(/\s+/)[0]);
      const rows = db.query(query).all(...(bindings as never[])) as Row[];
      let at = 0;
      return {
        columnNames: Object.keys(rows[0] ?? {}),
        rowsRead: rows.length,
        rowsWritten: 0,
        next: () => (at < rows.length ? { done: false as const, value: rows[at++] } : { done: true as const, value: undefined }),
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`Expected exactly one row from ${query}`);
          return rows[0];
        },
        raw: <U extends SqlStorageValue[]>() => rows.map((row) => Object.values(row) as U)[Symbol.iterator](),
        [Symbol.iterator]: () => rows[Symbol.iterator](),
      };
    },
  };
}

const text = new TextEncoder();
const bytes = async (value: unknown): Promise<Uint8Array> => {
  if (typeof value === "string") return text.encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(await new Response(value as ReadableStream).arrayBuffer());
};

/** The network's bucket, as `env.ARTIFACTS` reaches it: each call a step, which the environment may cut its caller short at. */
export class Bucket {
  blobs = new Map<string, { data: Uint8Array; etag: string; at: number }>();
  #tags = 0;
  remade = ["cache/"] as const;
  name: string;
  constructor(name = "bucket") {
    this.name = name;
  }

  /** Puts a blob, outside of any step, as a world begins. */
  set(key: string, data: string | Uint8Array) {
    this.blobs.set(key, { data: typeof data === "string" ? text.encode(data) : data, etag: `"${++this.#tags}"`, at: Date.now() });
  }

  async head(key: string): Promise<BlobObject | null> {
    return ask(`${this.name} head ${key}`, () => this.#object(key), true, { reads: [key] });
  }

  async get(key: string) {
    return ask(`${this.name} get ${key}`, () => {
      const blob = this.blobs.get(key);
      if (!blob) return null;
      const data = blob.data;
      return {
        ...this.#object(key)!,
        body: new Response(data).body!,
        arrayBuffer: async () => data.slice().buffer,
        text: async () => new TextDecoder().decode(data),
        json: async <T>() => JSON.parse(new TextDecoder().decode(data)) as T,
      };
    }, true, { reads: [key] });
  }

  async put(key: string, value: unknown, options?: { onlyIf?: { etagDoesNotMatch?: string } }): Promise<BlobObject | null> {
    const data = await bytes(value);
    return ask(`${this.name} put ${key}`, () => {
      if (options?.onlyIf?.etagDoesNotMatch === "*" && this.blobs.has(key)) return null;
      this.blobs.set(key, { data, etag: `"${++this.#tags}"`, at: Date.now() });
      return this.#object(key);
    }, false, { writes: [key] });
  }

  async delete(keys: string | readonly string[]) {
    const all = typeof keys === "string" ? [keys] : keys;
    await ask(`${this.name} delete ${all.join(" ")}`, () => all.forEach((key) => this.blobs.delete(key)), false, { writes: [...all] });
  }

  list(prefix: string): Promise<readonly string[]>;
  list(options: ListOptions): Promise<Listed>;
  async list(options: string | ListOptions): Promise<readonly string[] | Listed> {
    if (typeof options === "string") return ask(`${this.name} list ${options}`, () => this.under(options), true);
    return ask(`${this.name} list ${options.prefix ?? ""}${options.startAfter ? ` after ${options.startAfter}` : ""}`, () => {
      const limit = options.limit ?? 1000;
      const from = options.cursor ?? options.startAfter ?? "";
      const keys = [...this.blobs.keys()].filter((key) => key.startsWith(options.prefix ?? "") && key > from).sort();
      const page = keys.slice(0, limit);
      return { objects: page.map((key) => this.#object(key)!), truncated: keys.length > limit, cursor: keys.length > limit ? page.at(-1) : undefined, delimitedPrefixes: [] };
    }, true);
  }

  /**
   * Moves every blob under `from` to `to`, as the runtime does: each copied, then each removed, so one cut short leaves
   * both, and the next finishes it. One there already at `to` is left if it's the same, and fails it if it isn't.
   */
  async move(from: string, to: string) {
    const blobs = await this.list(from);
    for (const blob of blobs) {
      const read = await this.get(blob);
      if (!read) continue;
      const at = to + blob.slice(from.length);
      const data = await bytes(read.body);
      await ask(`${this.name} copy ${blob}`, () => {
        const there = this.blobs.get(at);
        if (there && there.data.join() !== data.join()) throw new Error(`${at} is there already, and isn't the same`);
        this.blobs.set(at, { data, etag: `"${++this.#tags}"`, at: Date.now() });
      }, false, { writes: [at] });
    }
    if (blobs.length) await this.delete(blobs);
  }

  /** What's under `prefix`, by key. */
  under(prefix: string) {
    return [...this.blobs.keys()].filter((key) => key.startsWith(prefix)).sort();
  }

  #object(key: string): BlobObject | null {
    const blob = this.blobs.get(key);
    return blob ? { key, size: blob.data.length, etag: blob.etag } : null;
  }
}
