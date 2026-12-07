// Wire invariant: the edge accepts a call a device signed, as `client::signed` signs it, and refuses what was changed after. `core/client/tests/signed_call.json` is that fixture, and
// `core/client/tests/wire.rs` checks the same file against the device's code.
import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import fixture from "../../../core/client/tests/signed_call.json";

// What `signed.ts` reads from the Worker's bindings, and from `auth.ts`, which opens its database. The fake database says the
// device is its person's and that no nonce was seen before.
const DB = {
  prepare: () => ({ bind: () => ({ first: async () => ({}) }) }),
  batch: async () => [{}, { meta: { changes: 1 } }],
};
mock.module("cloudflare:workers", () => ({ env: {} }));
mock.module("./auth.ts", () => ({ DB, secret: async () => "" }));
const { proves } = await import("./signed.ts");

afterEach(() => setSystemTime());

const alice = { id: "u-alice", name: "alice" };
const call = { command: "ls" };

test("the edge accepts what a device signed, as the device signs it", async () => {
  setSystemTime(new Date(1_800_000_000_000));
  expect(await proves({ by: fixture.by, ...fixture.device }, alice, "remote-shell_run", call)).toBeNull();
});

test("the edge refuses a call that was changed after it was signed, or signed for another name or arguments", async () => {
  setSystemTime(new Date(1_800_000_000_000));
  const changed = { by: fixture.by, payload: fixture.device.payload.replace("ls", "rm"), signature: fixture.device.signature };
  expect(await proves(changed, alice, "remote-shell_run", { command: "rm" })).toBe("It isn't signed by the device it names.");
  expect(await proves({ by: fixture.by, ...fixture.device }, alice, "remote-shell_run", { command: "rm" })).toBe("What was signed doesn't say this command.");
  expect(await proves({ by: fixture.by, ...fixture.device }, alice, "gmail_send", call)).toBe("What was signed isn't gmail_send.");
});

test("the edge refuses a call signed too long ago", async () => {
  setSystemTime(new Date(1_800_000_000_000 + 16 * 60_000));
  expect(await proves({ by: fixture.by, ...fixture.device }, alice, "remote-shell_run", call)).toBe("It was signed too long ago.");
});
