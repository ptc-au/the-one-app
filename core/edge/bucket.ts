// The network's bucket, through the Worker's native R2 binding (`env.R2`): the keys under a prefix, a blob's bytes,
// conditional writes, and a prefix's blobs moved to another name, as `bindings::moved` does on a server. S3 credentials
// stay only where a presigned link is made (`network.ts`'s `presigner`).

export type BucketEnv = { R2: R2Bucket };

export type PageOptions = { prefix?: string; startAfter?: string; cursor?: string; limit?: number; delimiter?: string };
export type ListedPage = { objects: { key: string; etag: string; size: number }[]; truncated: boolean; delimitedPrefixes: string[]; cursor?: string };

/** One page of keys in the bucket, as R2's `list` answers (`artifacts.list`). */
export async function page(env: BucketEnv, options: PageOptions): Promise<ListedPage> {
  const listed = await env.R2.list({
    prefix: options.prefix,
    startAfter: options.startAfter,
    cursor: options.cursor,
    limit: options.limit ? Math.max(1, Math.min(1000, options.limit)) : undefined,
    delimiter: options.delimiter,
  });
  return {
    objects: listed.objects.map(({ key, etag, size }) => ({ key, etag, size })),
    truncated: listed.truncated,
    delimitedPrefixes: listed.delimitedPrefixes,
    ...(listed.truncated ? { cursor: listed.cursor } : {}),
  };
}

/** A blob's metadata (`HEAD`), or `null` where there's none. */
export async function head(env: BucketEnv, key: string): Promise<{ key: string; size: number; etag: string } | null> {
  const found = await env.R2.head(key);
  return found && { key, size: found.size, etag: found.etag };
}

/** A blob's metadata and bytes (`GET`), or `null` where there's none. */
export async function get(env: BucketEnv, key: string): Promise<{ key: string; size: number; etag: string; bytes: Uint8Array } | null> {
  const found = await env.R2.get(key);
  if (!found) return null;
  const bytes = new Uint8Array(await found.arrayBuffer());
  return { key, size: bytes.byteLength, etag: found.etag, bytes };
}

/** A blob as a `Response` (`range` is a `Range` header's value), without buffering its body, or `null` where there's none. */
export async function response(env: BucketEnv, key: string, range?: string): Promise<Response | null> {
  const found = await env.R2.get(key, range ? { range: new Headers({ range }) } : {});
  if (!found) return null;
  const headers = new Headers();
  found.writeHttpMetadata(headers);
  headers.set("etag", found.httpEtag);
  if (found.range && "offset" in found.range && found.range.offset !== undefined && found.range.length !== undefined) {
    headers.set("content-range", `bytes ${found.range.offset}-${found.range.offset + found.range.length - 1}/${found.size}`);
    return new Response(found.body, { status: 206, headers });
  }
  return new Response(found.body, { headers });
}

/** A blob's metadata and raw response (`GET`), without buffering its body, or `null` where there's none. */
export async function open(env: BucketEnv, key: string): Promise<{ key: string; size: number; etag: string; response: Response } | null> {
  const found = await env.R2.get(key);
  if (!found) return null;
  return { key, size: found.size, etag: found.etag, response: new Response(found.body) };
}

/** Writes `key` with optional `onlyIf` condition (`etagDoesNotMatch: "*"` or `etagMatches`). Returns `null` where it isn't met. */
export async function putIf(
  env: BucketEnv,
  key: string,
  body: Uint8Array | ReadableStream<Uint8Array>,
  options: { onlyIf?: { etagDoesNotMatch?: string; etagMatches?: string }; httpMetadata?: { contentType?: string }; size?: number } = {},
): Promise<{ key: string; size: number; etag: string; httpMetadata: Record<string, unknown> } | null> {
  let sent: Uint8Array | ReadableStream<Uint8Array> = body;
  if (body instanceof ReadableStream) {
    // R2 takes a stream only of a known length.
    if (options.size === undefined) {
      sent = new Uint8Array(await new Response(body).arrayBuffer());
    } else {
      const fixed = new FixedLengthStream(options.size);
      body.pipeTo(fixed.writable).catch(() => {});
      sent = fixed.readable;
    }
  }
  const wrote = await env.R2.put(key, sent, { onlyIf: options.onlyIf, httpMetadata: options.httpMetadata });
  return wrote && { key, size: wrote.size, etag: wrote.etag, httpMetadata: options.httpMetadata ?? {} };
}

/** The keys that start with `prefix`, every page. */
export async function list(env: BucketEnv, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  for (let cursor: string | undefined; ; ) {
    const listed = await env.R2.list({ prefix, cursor });
    for (const { key } of listed.objects) keys.push(key);
    if (!listed.truncated) return keys;
    cursor = listed.cursor;
  }
}

/** The blob `key`, or `null` where there's none. */
export async function read(env: BucketEnv, key: string): Promise<Uint8Array | null> {
  const found = await env.R2.get(key);
  return found && new Uint8Array(await found.arrayBuffer());
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, at) => byte === b[at]);

/**
 * Moves every blob under `from` to the same name under `to`, then removes it from `from`: one already at `to` is left
 * if it's the same (a move cut short, finished), and one that isn't stops it, removing nothing.
 */
export async function moved(env: BucketEnv, from: string, to: string): Promise<void> {
  const keys = await list(env, from);
  // A few at a time: one by one, a prefix of thousands of blobs takes minutes.
  for (let start = 0; start < keys.length; start += 8) {
    await Promise.all(
      keys.slice(start, start + 8).map(async (key) => {
        const at = `${to}${key.slice(from.length)}`;
        const data = await read(env, key);
        if (!data) return;
        if (await env.R2.put(at, data, { onlyIf: { etagDoesNotMatch: "*" } })) return;
        const there = await read(env, at);
        if (there && !same(there, data)) throw new Error(`${at} is there already, and isn't the same`);
      }),
    );
  }
  await removed(env, keys);
}

/** Removes the blobs `keys`: R2 deletes at most 1000 at once. */
export async function removed(env: BucketEnv, keys: string[]): Promise<void> {
  for (let start = 0; start < keys.length; start += 1000) await env.R2.delete(keys.slice(start, start + 1000));
}

/** Removes the blob `key`. */
export async function remove(env: BucketEnv, key: string): Promise<void> {
  await env.R2.delete(key);
}

/** Writes the blob `key`, in place of what's there. */
export async function put(env: BucketEnv, key: string, body: Uint8Array): Promise<void> {
  await env.R2.put(key, body);
}

/** The size of a part of a multipart upload. R2 wants every part but the last the same size, and at least 5 MiB. */
const PART = 8 * 1024 * 1024;

/**
 * Writes the blob `key` from a stream of unknown length, holding at most a part of it in memory at a time: one put for
 * what fits in a part, else a multipart upload. R2 discards an upload that's never completed, as one that fails here.
 * Answers how many bytes it wrote.
 */
export async function putStream(env: BucketEnv, key: string, body: ReadableStream<Uint8Array>): Promise<number> {
  let upload: R2MultipartUpload | undefined;
  const parts: R2UploadedPart[] = [];
  const part = async (bytes: Uint8Array) => {
    upload ??= await env.R2.createMultipartUpload(key);
    parts.push(await upload.uploadPart(parts.length + 1, bytes));
  };
  let held: Uint8Array[] = [];
  let have = 0;
  let total = 0;
  const joined = () => {
    const all = new Uint8Array(have);
    let offset = 0;
    for (const chunk of held) (all.set(chunk, offset), (offset += chunk.byteLength));
    return all;
  };
  const reader = body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    held.push(value);
    have += value.byteLength;
    total += value.byteLength;
    // A part is sent once there's more after it, so the last one, which may be small, goes with the upload's end.
    while (have > PART) {
      const all = joined();
      await part(all.subarray(0, PART));
      held = [all.slice(PART)];
      have -= PART;
    }
  }
  if (upload === undefined) {
    await env.R2.put(key, joined());
    return total;
  }
  await part(joined());
  await upload.complete(parts);
  return total;
}
