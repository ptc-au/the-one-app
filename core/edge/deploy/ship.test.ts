// Invariant: an untrusted app (from the App Store or another outside repo) is built in a sandbox of its own, which is
// taken away when its deploy ends, however it ends, so it can't see what another build left or leave anything for the next.
// A trusted app shares the one warm sandbox and is never the reason it's removed.
import { beforeEach, expect, mock, test } from "bun:test";

// `ship.ts` runs on Workers, and what it imports reaches `cloudflare:workers` and files only a build makes. Its deploy fails
// in the sandbox before it reads or keeps anything, so what it imports besides `build.ts` is never called.
mock.module("cloudflare:workers", () => ({ DurableObject: class {}, RpcTarget: class {}, WorkerEntrypoint: class {} }));
mock.module("../bucket.ts", () => ({ list: async () => [], put: async () => {}, read: async () => null, remove: async () => {}, open: async () => null, putStream: async () => 0 }));
mock.module("../network.ts", () => ({ readBlob: async () => null, writeBlob: async () => true }));
mock.module("../actor/actor.ts", () => ({ describe: async () => {} }));
mock.module("./code.ts", () => ({ build: async () => ({}), idOf: (_: string, name: string) => name, kept: () => "", listing: async () => null, nameOf: (_: string, id: string) => id }));
const { deploy } = await import("./ship.ts");

/** The sandboxes' asks: which sandbox was asked what. Its tools never install, so a deploy fails at that step. */
let asked: { sandbox: string; what: string }[] = [];
const env = {
  SANDBOXES: {
    ask: async (sandbox: string, what: string) => {
      asked.push({ sandbox, what });
      return what === "state" ? { running: true } : what === "ready" ? { ready: true } : { exit: 1, stdout: "", stderr: "no tools" };
    },
  },
} as unknown as Env;

const call = (trusted: boolean) => ({ name: "notes", subject: "users/alice", from: { source: "alice/notes" }, trusted, newer: false });
const removed = () => asked.filter((one) => one.what === "remove").map((one) => one.sandbox);

beforeEach(() => (asked = []));

test("an untrusted app's deploy runs in a sandbox of its own, which is removed even when the deploy fails", async () => {
  await expect(deploy(env, new Uint8Array(), call(false))).rejects.toThrow("the tools");
  const used = new Set(asked.map((one) => one.sandbox));
  expect(used.size).toBe(1);
  expect([...used][0]).not.toBe("deploy");
  expect(removed()).toEqual([...used]);
});

test("two untrusted deploys never share a sandbox", async () => {
  await expect(deploy(env, new Uint8Array(), call(false))).rejects.toThrow();
  await expect(deploy(env, new Uint8Array(), call(false))).rejects.toThrow();
  const used = new Set(asked.map((one) => one.sandbox));
  expect(used.size).toBe(2);
});

test("a trusted app's deploy uses the shared sandbox and doesn't remove it", async () => {
  await expect(deploy(env, new Uint8Array(), call(true))).rejects.toThrow();
  expect(new Set(asked.map((one) => one.sandbox))).toEqual(new Set(["deploy"]));
  expect(removed()).toEqual([]);
});
