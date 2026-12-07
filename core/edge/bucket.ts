// The network's bucket as Permissions and Soft Delete need it: the keys under a prefix, and a prefix's blobs moved to
// another name, as `bindings::moved` does on a server. The edge holds the bucket's S3 credentials (`network.ts`).
import { blob, bucket } from "./network.ts";

const entities: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|apos);/g, (e) => entities[e]);
const tagOf = (etag: string | null) => unescape(etag ?? "").replace(/^"|"$/g, "");

export type PageOptions = { prefix?: string; startAfter?: string; cursor?: string; limit?: number; delimiter?: string };
export type ListedPage = { objects: { key: string; etag: string; size: number }[]; truncated: boolean; delimitedPrefixes: string[]; cursor?: string };

/** One page of keys in the bucket, as R2's `list` answers (`artifacts.list`). */
export async function page(env: Env, options: PageOptions): Promise<ListedPage> {
  const params = new URLSearchParams({ "list-type": "2" });
  if (options.prefix) params.set("prefix", options.prefix);
  if (options.startAfter) params.set("start-after", options.startAfter);
  if (options.cursor) params.set("continuation-token", options.cursor);
  if (options.limit) params.set("max-keys", String(Math.max(1, Math.min(1000, options.limit))));
  if (options.delimiter) params.set("delimiter", options.delimiter);
  const url = new URL(env.BUCKET);
  url.search = params.toString();
  const got = await bucket(env).fetch(url);
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for a list of ${options.prefix ?? ""}`);
  const xml = await got.text();
  const objects: { key: string; etag: string; size: number }[] = [];
  for (const [, block] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([^<]*)<\/Key>/.exec(block)?.[1];
    if (key === undefined) continue;
    const etag = /<ETag>([^<]*)<\/ETag>/.exec(block)?.[1] ?? "";
    const size = Number(/<Size>([^<]*)<\/Size>/.exec(block)?.[1] ?? 0);
    objects.push({ key: unescape(key), etag: tagOf(etag), size });
  }
  const delimitedPrefixes: string[] = [];
  for (const [, block] of xml.matchAll(/<CommonPrefixes>([\s\S]*?)<\/CommonPrefixes>/g)) {
    const prefix = /<Prefix>([^<]*)<\/Prefix>/.exec(block)?.[1];
    if (prefix !== undefined) delimitedPrefixes.push(unescape(prefix));
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const cursor = truncated ? /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1] : undefined;
  return { objects, truncated, delimitedPrefixes, ...(cursor ? { cursor: unescape(cursor) } : {}) };
}

/** A blob's metadata (`HEAD`), or `null` where there's none. */
export async function head(env: Env, key: string): Promise<{ key: string; size: number; etag: string } | null> {
  const got = await bucket(env).fetch(blob(env, key), { method: "HEAD" });
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return { key, size: Number(got.headers.get("content-length") ?? 0), etag: tagOf(got.headers.get("etag")) };
}

/** A blob's metadata and bytes (`GET`), or `null` where there's none. */
export async function get(env: Env, key: string): Promise<{ key: string; size: number; etag: string; bytes: Uint8Array } | null> {
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  const bytes = new Uint8Array(await got.arrayBuffer());
  return { key, size: bytes.byteLength, etag: tagOf(got.headers.get("etag")), bytes };
}

/** A blob's metadata and raw response (`GET`), without buffering its body, or `null` where there's none. */
export async function open(env: Env, key: string): Promise<{ key: string; size: number; etag: string; response: Response } | null> {
  const got = await bucket(env).fetch(blob(env, key));
  if (got.status === 404) return null;
  if (!got.ok) throw new Error(`The bucket answered ${got.status} for ${key}`);
  return { key, size: Number(got.headers.get("content-length") ?? 0), etag: tagOf(got.headers.get("etag")), response: got };
}

/** Writes `key` with optional `onlyIf` condition (`etagDoesNotMatch: "*"` or `etagMatches`). Returns `null` on 412. */
export async function putIf(
  env: Env,
  key: string,
  body: Uint8Array | ReadableStream<Uint8Array>,
  options: { onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string }; httpMetadata?: { contentType?: string }; size?: number } = {},
): Promise<{ key: string; size: number; etag: string; httpMetadata: Record<string, unknown> } | null> {
  const headers: Record<string, string> = {};
  if (options.onlyIf?.etagDoesNotMatch === "*") headers["if-none-match"] = "*";
  else if (options.onlyIf?.etagMatches) headers["if-match"] = `"${options.onlyIf.etagMatches.replace(/^"|"$/g, "")}"`;
  if (options.httpMetadata?.contentType) headers["content-type"] = options.httpMetadata.contentType;
  if (body instanceof ReadableStream) {
    if (options.size === undefined) {
      body = new Uint8Array(await new Response(body).arrayBuffer());
    } else {
      headers["x-amz-content-sha256"] = "UNSIGNED-PAYLOAD";
      headers["content-length"] = String(options.size);
      const signed = await bucket(env).sign(blob(env, key), { method: "PUT", headers });
      const fixed = new FixedLengthStream(options.size);
      const piped = body.pipeTo(fixed.writable);
      const wrote = await fetch(signed.url, { method: "PUT", headers: signed.headers, body: fixed.readable });
      await piped.catch(() => {});
      if (wrote.status === 412) return null;
      if (!wrote.ok) throw new Error(`The bucket answered ${wrote.status} for ${key}`);
      return { key, size: options.size, etag: tagOf(wrote.headers.get("etag")), httpMetadata: options.httpMetadata ?? {} };
    }
  }
  const wrote = await bucket(env).fetch(blob(env, key), { method: "PUT", body, headers });
  if (wrote.status === 412) return null;
  if (!wrote.ok) throw new Error(`The bucket answered ${wrote.status} for ${key}`);
  return { key, size: body.byteLength, etag: tagOf(wrote.headers.get("etag")), httpMetadata: options.httpMetadata ?? {} };
}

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
