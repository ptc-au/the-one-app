// The network's bucket as Permissions and Soft Delete need it: the keys under a prefix, and a prefix's blobs moved to
// another name, as `bindings::moved` does on a server. The edge holds the bucket's S3 credentials (`network.ts`).
import { blob, bucket } from "./network.ts";

const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };

/** The keys that start with `prefix`, as the bucket lists them, every page. */
export async function list(env: Env, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for (let token: string | undefined; ; ) {
    const url = new URL(env.BUCKET);
    url.search = new URLSearchParams({ "list-type": "2", prefix, ...(token && { "continuation-token": token }) }).toString();
    const got = await bucket(env).fetch(url);
    if (!got.ok) throw new Error(`The bucket answered ${got.status} for a list of ${prefix}`);
    const xml = await got.text();
    for (const [, key] of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(key.replace(/&(amp|lt|gt|quot|apos);/g, (e) => entities[e]));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml) ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
    if (!token) return keys;
  }
}

/** The blob `key`, or `null` where there's none. */
export async function read(env: Env, key: string): Promise<Uint8Array | null> {
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return new Uint8Array(await got.arrayBuffer());
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, at) => byte === b[at]);

/**
 * Moves every blob under `from` to the same name under `to`, then removes it from `from`: one already at `to` is left
 * if it's the same (a move cut short, finished), and one that isn't stops it, removing nothing.
 */
export async function moved(env: Env, from: string, to: string): Promise<void> {
  const keys = await list(env, from);
  for (const key of keys) {
    const at = `${to}${key.slice(from.length)}`;
    const data = await read(env, key);
    if (!data) continue;
    const wrote = await bucket(env).fetch(blob(env, at), { method: "PUT", body: data, headers: { "if-none-match": "*" } });
    if (wrote.ok) continue;
    if (wrote.status !== 412) throw new Error(`The bucket answered ${wrote.status} for ${at}`);
    const there = await read(env, at);
    if (there && !same(there, data)) throw new Error(`${at} is there already, and isn't the same`);
  }
  for (const key of keys) {
    const removed = await bucket(env).fetch(blob(env, key), { method: "DELETE" });
    if (!removed.ok && removed.status !== 404) throw new Error(`The bucket answered ${removed.status} for ${key}`);
  }
}

/** Removes the blob `key`. */
export async function remove(env: Env, key: string): Promise<void> {
  const removed = await bucket(env).fetch(blob(env, key), { method: "DELETE" });
  if (!removed.ok && removed.status !== 404) throw new Error(`The bucket answered ${removed.status} for ${key}`);
}

/** Writes the blob `key`, in place of what's there. */
export async function put(env: Env, key: string, body: Uint8Array): Promise<void> {
  const wrote = await bucket(env).fetch(blob(env, key), { method: "PUT", body });
  if (!wrote.ok) throw new Error(`The bucket answered ${wrote.status} for ${key}`);
}
