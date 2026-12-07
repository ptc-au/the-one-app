// Where backups go: the network's own bucket of S3-compatible storage, `BACKUPS_BUCKET`
// (`https://<account>.r2.cloudflarestorage.com/<name>[/<folder>]`) with `BACKUPS_ACCESS_KEY_ID` and
// `BACKUPS_SECRET_ACCESS_KEY`, in the server's environment, which its secrets manager gives it. What's there is what
// `one restore` reads (`apps/backups/client/native/src/lib.rs`): `objects/<random>`, each a blob as it was;
// `backups/<at, 16 digits>`, a backup's list of blobs; and `settings/every`.
import { sha256 } from "@noble/hashes/sha2";
import { AwsClient } from "aws4fetch";
import { XMLParser } from "fast-xml-parser";
import type { Env } from "one";

export const ENVIRONMENT = {
  BACKUPS_BUCKET: "to back up to the network's own bucket",
  BACKUPS_ACCESS_KEY_ID: "to back up to the network's own bucket",
  BACKUPS_SECRET_ACCESS_KEY: "to back up to the network's own bucket",
};

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** The SHA-256 of `data`, as hex. */
export const digest = async (data: ArrayBuffer | Uint8Array) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource)));

/** The size and SHA-256 of a stream, using Workers' native `crypto.DigestStream` when available so large blobs use almost no JS CPU or memory. */
export async function hashed(body: ReadableStream<Uint8Array>) {
  const DigestStream = (crypto as unknown as { DigestStream?: new (algorithm: string) => WritableStream<Uint8Array> & { digest: Promise<ArrayBuffer> } }).DigestStream;
  if (DigestStream) {
    const digestStream = new DigestStream("SHA-256");
    let bytes = 0;
    const count = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });
    await body.pipeThrough(count).pipeTo(digestStream);
    return { bytes, sha256: hex(new Uint8Array(await digestStream.digest)) };
  }
  const hash = sha256.create();
  let bytes = 0;
  for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
    hash.update(part);
    bytes += part.length;
    // A turn of its own for each part, so hashing a large object never runs past the runtime's time for a step.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { bytes, sha256: hex(hash.digest()) };
}

/** What a backup needs of the storage, which a check fakes. */
export interface Storage {
  readonly where: string;
  put(name: string, body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array | string, size?: number): Promise<void>;
  get(name: string): Promise<Response | null>;
  /** Removes the objects named, a request for each 1,000 (S3's most). One that isn't there is no failure. */
  remove(names: readonly string[]): Promise<void>;
  /** The names starting with `prefix`, in order, each with when it was last written, a page at a time. */
  list(prefix: string): AsyncIterable<{ name: string; modified: number }>;
}

const xml = new XMLParser({ isArray: (name) => name === "Contents" });
const DELETES = 1000;
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The network's storage, its keys read from the server's environment. */
export function storage(env: Env<"ENVIRONMENT" | "FETCH">): Storage {
  const url = new URL(env.ENVIRONMENT.get("BACKUPS_BUCKET"));
  const [bucket, ...rest] = url.pathname.replace(/^\/|\/$/g, "").split("/");
  const folder = rest.length ? `${rest.join("/")}/` : "";
  const aws = new AwsClient({ accessKeyId: env.ENVIRONMENT.get("BACKUPS_ACCESS_KEY_ID"), secretAccessKey: env.ENVIRONMENT.get("BACKUPS_SECRET_ACCESS_KEY"), service: "s3", region: "auto" });
  const at = (name: string) => `${url.origin}/${bucket}/${(folder + name).split("/").map(encodeURIComponent).join("/")}`;

  // A request to the storage. One it's too busy for (a 503, or a dropped connection) is asked again, as S3's SDKs do:
  // one is all it takes to end an hour's backup.
  async function s3(name: string, method: string, init: RequestInit = {}, query = ""): Promise<Response> {
    for (let tries = 1; ; tries++) {
      try {
        let answer: Response;
        if (init.body instanceof ReadableStream) {
          // Sign headers without wrapping the ReadableStream in a new Request so `one.js` streams the HostBlob directly without buffering it.
          const signed = await aws.sign(at(name) + query, {
            method,
            headers: { ...(init.headers as Record<string, string> | undefined), "x-amz-content-sha256": "UNSIGNED-PAYLOAD" },
          });
          answer = await env.FETCH(signed.url, { method, headers: signed.headers, body: init.body });
        } else {
          answer = await env.FETCH(await aws.sign(at(name) + query, { method, ...init }));
        }
        if (answer.status < 500 || tries === 3 || init.body instanceof ReadableStream) return answer;
      } catch (error) {
        if (tries === 3 || init.body instanceof ReadableStream) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * tries));
    }
  }
  const ok = async (answer: Response, name: string) => {
    if (!answer.ok) throw new Error(`the storage answered ${answer.status} for ${name}: ${(await answer.text()).slice(0, 200)}`);
  };

  return {
    where: `${url.host}/${url.pathname.replace(/^\/|\/$/g, "")}`,
    async put(name, body, size) {
      const answer = await s3(name, "PUT", { body: body as BodyInit, headers: size === undefined ? {} : { "content-length": String(size) } });
      await ok(answer, name);
      await answer.body?.cancel();
    },
    async get(name) {
      const answer = await s3(name, "GET");
      if (answer.status === 404) return null;
      await ok(answer, name);
      return answer;
    },
    async remove(names) {
      for (let at = 0; at < names.length; at += DELETES) {
        const some = names.slice(at, at + DELETES);
        const body = `<Delete><Quiet>true</Quiet>${some.map((name) => `<Object><Key>${escape(folder + name)}</Key></Object>`).join("")}</Delete>`;
        // S3 wants the body's checksum, which R2 takes as it does: https://developers.cloudflare.com/r2/api/s3/api/
        const checksum = btoa(String.fromCharCode(...sha256(new TextEncoder().encode(body))));
        const answer = await s3("", "POST", { body, headers: { "x-amz-checksum-sha256": checksum, "content-type": "application/xml" } }, "?delete");
        await ok(answer, `${some.length} objects`);
        // A 200 can still hold a key that wasn't removed.
        const failed = [xml.parse(await answer.text()).DeleteResult?.Error ?? []].flat();
        if (failed.length) throw new Error(`the storage didn't remove ${failed.length} of ${some.length} objects: ${failed[0].Key} ${failed[0].Code}`);
      }
    },
    async *list(prefix) {
      for (let next: string | undefined; ; ) {
        const query = `?list-type=2&prefix=${encodeURIComponent(folder + prefix)}${next ? `&continuation-token=${encodeURIComponent(next)}` : ""}`;
        const answer = await s3("", "GET", {}, query);
        await ok(answer, prefix);
        const listed = xml.parse(await answer.text()).ListBucketResult ?? {};
        for (const one of listed.Contents ?? []) yield { name: String(one.Key).slice(folder.length), modified: Date.parse(one.LastModified) };
        next = listed.NextContinuationToken;
        if (!next) return;
      }
    },
  };
}
