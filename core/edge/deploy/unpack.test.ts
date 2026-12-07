// Invariant: an app's zip never writes outside the folder it's unpacked into. An untrusted app (from the App Store or
// another outside repo) is built in the sandbox, so a zip that escaped could overwrite the build tools or another job's files.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync } from "fflate";
import { Refusal, unpack } from "./sandbox/unpack.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

test("a zip's files land inside the app's folder", () => {
  const into = join(mkdtempSync(join(tmpdir(), "unpack-")), "app");
  unpack(zipSync({ "server/index.ts": bytes("ok"), "client/": new Uint8Array() }), into);
  expect(readFileSync(join(into, "server/index.ts"), "utf8")).toBe("ok");
});

test.each(["../escaped", "a/../../escaped", "/tmp/escaped-absolute", "."])("a zip with %p is refused, and nothing lands outside the folder", (path) => {
  const parent = mkdtempSync(join(tmpdir(), "unpack-"));
  const into = join(parent, "app");
  expect(() => unpack(zipSync({ "fine.txt": bytes("fine"), [path]: bytes("bad") }), into)).toThrow(Refusal);
  expect(existsSync(join(parent, "escaped"))).toBe(false);
});
