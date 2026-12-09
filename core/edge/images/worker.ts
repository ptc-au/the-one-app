// What makes the pictures an app's `env.IMAGES` asks for, which the edge calls (`IMAGES` in `actor/bindings.ts`): the
// crate a device runs too (`core/images`), as WebAssembly. A call is its args as JSON and its blobs as bytes, the number
// a blob has in the args being its index; the answer is JSON, and the bytes it made if it made any.
import { WorkerEntrypoint } from "cloudflare:workers";
import init, { run } from "./images.js";
import wasm from "./images_bg.wasm";

let ready: Promise<unknown> | undefined;

export class Images extends WorkerEntrypoint {
  async run(args: unknown, blobs: Uint8Array[]): Promise<{ head: unknown; bytes?: Uint8Array }> {
    ready ??= init({ module_or_path: wasm });
    await ready;
    const { head, bytes } = run(JSON.stringify(args), blobs) as { head: string; bytes?: Uint8Array };
    return { head: JSON.parse(head), bytes };
  }
}

export default {
  fetch: () => new Response("Images is called by the edge, not from outside.", { status: 404 }),
} satisfies ExportedHandler;
