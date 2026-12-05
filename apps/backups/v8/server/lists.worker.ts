// A backup's list of blobs, parsed and cut into pages of JSON. The list of a whole bucket takes longer to parse than a
// step of the app may run without an `await`, so Backups' Actor has it done here in a `Worker`, off its thread
// (`index.ts`), and the checks in their own.

/** `data`, a backup's list, as pages of `page` blobs each in JSON, how many blobs it has and their size. */
export function split(data: Uint8Array, page: number) {
  const blobs = (JSON.parse(new TextDecoder().decode(data)) as { blobs: { size: number }[] }).blobs;
  const pages: string[] = [];
  for (let at = 0; at < blobs.length; at += page) pages.push(JSON.stringify(blobs.slice(at, at + page)));
  return { pages, blobs: blobs.length, bytes: blobs.reduce((all, blob) => all + blob.size, 0) };
}

self.onmessage = (event: MessageEvent<{ data: Uint8Array; page: number }>) => self.postMessage(split(event.data.data, event.data.page));
