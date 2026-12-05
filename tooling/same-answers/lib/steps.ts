// What a corpus is: an app's calls in order, as JSON, so one file plays against any build of the app.
//
//   { "as": "alice", "for": "network", "tool": "agent-board_post", "args": { ... } }
//
// An argument can name what an earlier answer held, since ids differ from run to run:
//   { "$from": 3, "path": "structuredContent.id" }    step 3's answer, at that path (a number is an index in an array)
//   { "$in": 3600 }                                    an ISO time this many seconds from when the step plays
//   { "$upload": { "app": "claims", "png": 7 } }       a file sent with the upload tool, as `one <app> <tool> --<input>-from` does
//
// A step with `commit` is preceded by a new commit in that git repo (a file added), so an update finds something newer.
//   { "tool": "apps_update", "args": { ... }, "commit": { "repo": "/path/to/repo" } }
//
// A step with `until` is made again, every half second for a minute, until its answer's `path` is no longer `isNot`: for
// what an app does in the background, like AI reading a receipt, which a corpus waits out so every build is asked after
// it. Only the last answer is kept.
//   { "tool": "claims_receipt", "args": { ... }, "until": { "path": "structuredContent.receipt.read", "isNot": "reading" } }
//
// A step with `wait` is followed by a call made again until its answer's `path` is `is`, and not kept: for what an app
// leaves running after a step answers, like AI reading a receipt, so the next step is made after it's done in every build.
//   { "tool": "claims_add_receipt", "args": { ... }, "wait": { "tool": "claims_draft", "args": {}, "path": "structuredContent.reading", "is": null } }
export type Step = {
  as: string;
  for?: string;
  tool: string;
  args: Record<string, unknown>;
  until?: { path: string; isNot: unknown };
  commit?: { repo: string };
  wait?: { tool: string; args: Record<string, unknown>; path: string; is: unknown };
};
export type Corpus = { app: string; seed: number; steps: Step[] };

export const at = (path: string, value: any) => path.split(".").reduce((inside, key) => inside?.[key], value);

// A PNG for an upload, the same bytes from the same number: a picture of nothing, which is all the emulated AI
// models need. (Only the kind and size of a file are the app's to check; what it reads is the emulator's.)
export async function png(seed: number): Promise<Uint8Array> {
  const { deflateSync } = await import("node:zlib");
  const [width, height] = [24 + (seed % 8) * 4, 32 + (seed % 5) * 4];
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width * 3; x++) raw[y * (width * 3 + 1) + 1 + x] = (seed * 37 + x * 3 + y * 5) & 255;
  const crc = (bytes: Buffer) => {
    let c, sum = ~0;
    for (const byte of bytes) {
      c = (sum ^ byte) & 255;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      sum = (sum >>> 8) ^ c;
    }
    return ~sum >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
