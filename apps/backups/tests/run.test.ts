// Invariant: what's backed up comes back exactly. A backup of the bucket, then the bucket lost, then a restore gives every
// blob back byte for byte; a backup whose objects were changed in the storage is refused, never restored as if it were
// whole; and what the storage holds is checked against what was sent.
import { Database } from "bun:sqlite";
import { beforeEach, expect, mock, test } from "bun:test";

// The runtime's `one` module has the `RefusedError` a restore throws; bun has no such package.
mock.module("one", () => ({ RefusedError: class RefusedError extends Error {} }));
const { MIGRATIONS, Run, check, restore } = await import("../server/run.ts");
const { digest } = await import("../server/storage.ts");

type Blob = { body: Uint8Array; etag: string };
const bytes = (text: string) => new TextEncoder().encode(text);

/** The network's bucket (`Artifacts`), in memory. */
class Bucket {
  blobs = new Map<string, Blob>();
  readonly remade: string[] = [];
  set(key: string, body: Uint8Array) {
    this.blobs.set(key, { body, etag: `"${[...body].reduce((sum, byte) => (sum * 31 + byte) % 1e9, 7)}"` });
  }
  async list({ startAfter, limit }: { startAfter?: string; limit?: number }) {
    const keys = [...this.blobs.keys()].sort().filter((key) => startAfter === undefined || key > startAfter);
    const page = keys.slice(0, limit ?? 1000);
    return { objects: page.map((key) => ({ key, etag: this.blobs.get(key)!.etag, size: this.blobs.get(key)!.body.length })), truncated: keys.length > page.length, delimitedPrefixes: [] };
  }
  async head(key: string) {
    return this.blobs.has(key) ? { key } : null;
  }
  async get(key: string) {
    const blob = this.blobs.get(key);
    if (!blob) return null;
    return { key, etag: blob.etag, size: blob.body.length, body: new Blob([blob.body]).stream(), arrayBuffer: async () => blob.body.slice().buffer };
  }
  async put(key: string, value: ArrayBuffer | ReadableStream<Uint8Array>) {
    this.set(key, new Uint8Array(value instanceof ReadableStream ? await new Response(value).arrayBuffer() : value));
  }
}

/** The network's own storage a backup goes to (`Storage`), in memory. */
class Store {
  objects = new Map<string, Uint8Array>();
  where = "memory";
  async put(name: string, body: ArrayBuffer | Uint8Array | string | ReadableStream<Uint8Array>) {
    this.objects.set(name, new Uint8Array(typeof body === "string" ? bytes(body) : body instanceof ReadableStream ? await new Response(body).arrayBuffer() : (body as Uint8Array)));
  }
  async get(name: string) {
    const data = this.objects.get(name);
    return data ? new Response(data) : null;
  }
  async remove(names: readonly string[]) {
    for (const name of names) this.objects.delete(name);
  }
  async *list(prefix: string) {
    for (const name of [...this.objects.keys()].sort()) if (name.startsWith(prefix)) yield { name, modified: Date.now() };
  }
}

/** A Durable Object's SQLite, as `SqlStorage` has it, over bun's. */
function sqlStorage(db: Database) {
  return {
    exec: (query: string, ...bindings: never[]) => {
      const rows = db.query(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows, one: () => rows[0] as Record<string, unknown> };
    },
  };
}

async function split(data: Uint8Array, page: number) {
  const blobs = (JSON.parse(new TextDecoder().decode(data)) as { blobs: { size: number }[] }).blobs;
  const pages: string[] = [];
  for (let at = 0; at < blobs.length; at += page) pages.push(JSON.stringify(blobs.slice(at, at + page)));
  return { pages, blobs: blobs.length, bytes: blobs.reduce((all, blob) => all + blob.size, 0) };
}

let bucket: Bucket;
let store: Store;
let sql: ReturnType<typeof sqlStorage>;
const run = () => new Run({ sql: sql as never, artifacts: bucket as never, storage: () => store as never, changing: async () => [], own: "network/", server: "test", progress: () => {}, split });
const prefix = "users/alice/";
const original = new Map<string, Uint8Array>([
  ["users/alice/made/notes/7/text", bytes("Call Bob")],
  ["users/alice/made/notes/7/photo", new Uint8Array([0, 255, 1, 254, 2, 253])],
  ["users/alice/made/notes/8/text", bytes("Buy milk")],
  ["users/bob/made/notes/1/text", bytes("Bob's")],
]);

beforeEach(() => {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS) db.run(migration);
  sql = sqlStorage(db);
  bucket = new Bucket();
  store = new Store();
  for (const [key, body] of original) bucket.set(key, body);
});

test("a backup, the bucket lost, and a restore give every blob back byte for byte", async () => {
  const made = await run().now();
  expect(made).toMatchObject({ blobs: original.size });
  bucket.blobs.clear();
  const done = await restore(bucket as never, store as never, undefined, "");
  expect(done.restored.sort()).toEqual([...original.keys()].sort());
  for (const [key, body] of original) expect(bucket.blobs.get(key)?.body).toEqual(body);
});

test("a restore brings back what's under the prefix, and changes nothing that's there", async () => {
  await run().now();
  bucket.blobs.delete("users/alice/made/notes/7/text");
  bucket.set("users/alice/made/notes/8/text", bytes("Edited since"));
  bucket.blobs.delete("users/bob/made/notes/1/text");
  const done = await restore(bucket as never, store as never, undefined, prefix);
  expect(done.restored).toEqual(["users/alice/made/notes/7/text"]);
  expect(bucket.blobs.get("users/alice/made/notes/8/text")?.body).toEqual(bytes("Edited since"));
  expect(bucket.blobs.has("users/bob/made/notes/1/text")).toBe(false);
});

test("an object changed in the storage is refused by the restore, and nothing of it is put back", async () => {
  await run().now();
  for (const name of store.objects.keys()) if (name.startsWith("objects/")) store.objects.set(name, bytes("tampered"));
  bucket.blobs.clear();
  await expect(restore(bucket as never, store as never, undefined, "")).rejects.toThrow("isn't what was backed up");
  expect(bucket.blobs.size).toBe(0);
});

test("a check reads the newest backup back whole, and one whose object was changed fails and is sent again", async () => {
  await run().now();
  const reach = { sql: sql as never, progress: () => {} };
  expect(await check(reach, store as never)).toMatchObject({ objects: original.size });
  const [name] = [...store.objects.keys()].filter((key) => key.startsWith("objects/"));
  store.objects.set(name, bytes("tampered"));
  await expect(check(reach, store as never)).rejects.toThrow("Not as sent");
  expect(store.objects.has(name)).toBe(false);
});

test("a backup's list is the digest it was sent with", async () => {
  await run().now();
  const [list] = [...store.objects.keys()].filter((key) => key.startsWith("backups/"));
  expect((sql.exec("select digest from backups").one() as { digest: string }).digest).toBe(await digest(store.objects.get(list)!));
});
