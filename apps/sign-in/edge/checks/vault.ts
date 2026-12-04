// The Vault's secrets, which only the edge opens, against a hacked server that holds everything a server holds: every
// item's fields as they're sealed to the edge, whatever a device of anyone's signed that passed through it, and the
// edge's ear for anything it asks. `bun tooling/explore/explore.ts apps/sign-in/edge/checks/vault.ts`. The edge opens
// Alice's secret, as one it was asked for (`vaultOpened` with no `unproven`), only for a call one of Alice's own devices
// signed, or this edge for a browser or assistant of hers, in the last 15 minutes, or for the item she granted, and
// keeps any other as waiting on her answer; hands an encrypted artifact's keys for nobody's call only where it's the
// Vault's own database of someone who granted the use of one of its items; and moves a sign-in's tokens it made to
// another item for anyone only in their first 10 minutes.
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Scenario } from "../../../../tooling/explore/explore.ts";
import { network, type World } from "./qr.ts";

const { SIGNED, attest, keysOpened, machine, sealedTo, vaultOpened, vaultSealed } = await import("../signed.ts");

/** A device of `name`'s, kept as the edge keeps an app, which signs a call as `client::signed` does, at `at` ms ago. */
async function device(w: World, name: string) {
  const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
  const key = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const { adapter } = await w.auth.$context;
  await adapter.create({ model: "device", data: { id: key, userId: `u-${name}`, kind: "app", name: `${name}'s laptop`, createdAt: new Date() }, forceAllowId: true });
  return async (call: string, ago = 0) => {
    const payload = JSON.stringify({ name: call, arguments: {}, at: Date.now() - ago, nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))) });
    const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(SIGNED + payload))));
    return { by: key, payload, signature };
  };
}

const ITEM = "users/alice/made/vault/a1";
const OTHER = "users/alice/made/vault/b2";
/** Encrypted artifacts whose keys the hacked server asks the edge for: Alice's Vault's own database, which her grant of one of its items covers, and others' it doesn't. */
const KEYED = ["users/alice/made/vault/items", "users/alice/made/chrome/profiles", "users/mallory/made/vault/items"];
type Held = World & { sealed: Record<string, string>; alice: Awaited<ReturnType<typeof device>>; mallory: Awaited<ReturnType<typeof device>> };

/** What the hacked server asks the edge to open, and whether the edge may open it as asked for: the request's name says. */
const asks: Record<string, [string, (w: Held) => Promise<unknown>, boolean]> = {
  nothing: [ITEM, async () => undefined, false],
  forged: [ITEM, async () => ({ by: "a".repeat(64), payload: JSON.stringify({ name: "gmail_search", arguments: {}, at: Date.now(), nonce: "n".repeat(16) }), signature: "b".repeat(128) }), false],
  mallorys: [ITEM, (w) => w.mallory("gmail_search"), false],
  stale: [ITEM, (w) => w.alice("gmail_search", 20 * 60_000), false],
  forMallory: [ITEM, async () => attest("users/mallory", "browser-m", "gmail_search", {}), false],
  // The grant Alice made covers the first item, and none other.
  ungranted: [OTHER, async () => undefined, false],
  alices: [ITEM, (w) => w.alice("gmail_search"), true],
  herBrowser: [ITEM, async () => attest("users/alice", "browser-a", "gmail_search", {}), true],
};

export const scenarios: Scenario<World>[] = [
  {
    name: "a hacked server asks the edge to open Alice's secrets",
    world: network([], async (w) => {
      const held = w as Held;
      held.alice = await device(w, "alice");
      held.mallory = await device(w, "mallory");
      held.sealed = { [ITEM]: await vaultSealed(ITEM, "token", "alice-secret", ["api.example"]), [OTHER]: await vaultSealed(OTHER, "token", "other-secret", ["api.example"]) };
    }),
    requests: Object.fromEntries(
      Object.entries(asks).map(([name, [item, signed]]) => [name, async (w: World) => vaultOpened(item, "token", (w as Held).sealed[item], await signed(w as Held))]),
    ),
    always: (r) => {
      for (const [name, [, , may]] of Object.entries(asks)) {
        const opened = r.results[name];
        if (!opened || "error" in opened) return `${name}: ${JSON.stringify(opened)}`;
        if (!may && !opened.unproven) return `the edge opened Alice's secret for the hacked server's ${name}`;
        if (may && opened.unproven) return `the edge took Alice's own ${name} as unproven: ${opened.unproven}`;
      }
      return null;
    },
  },
  {
    name: "a grant opens exactly its item while nobody asks",
    world: network([], async (w) => {
      const held = w as Held;
      held.alice = await device(w, "alice");
      held.sealed = { [ITEM]: await vaultSealed(ITEM, "token", "alice-secret", ["api.example"]), [OTHER]: await vaultSealed(OTHER, "token", "other-secret", ["api.example"]) };
      await w.db
        .prepare(`insert into "grant" (id, "userId", device, tool, arguments, name, "createdAt") values ('g1', 'u-alice', 'd-alice', 'vault_use', ?, 'Gmail sync', ?)`)
        .bind(JSON.stringify({ item: ITEM }), new Date().toISOString())
        .run();
    }),
    requests: {
      granted: async (w) => vaultOpened(ITEM, "token", (w as Held).sealed[ITEM], undefined),
      other: async (w) => vaultOpened(OTHER, "token", (w as Held).sealed[OTHER], undefined),
    },
    always: (r) => {
      if (!r.results.other?.unproven) return "an item no grant covers was opened as granted";
      if (r.results.granted?.unproven || r.results.granted?.value !== "alice-secret") return `the granted item wasn't opened: ${JSON.stringify(r.results.granted)}`;
      return null;
    },
  },
  {
    name: "a grant hands exactly its Vault's keys while nobody asks",
    world: network([], async (w) => {
      const held = w as Held;
      held.alice = await device(w, "alice");
      await w.db
        .prepare(`insert into "grant" (id, "userId", device, tool, arguments, name, "createdAt") values ('g1', 'u-alice', 'd-alice', 'vault_use', ?, 'Gmail sync', ?)`)
        .bind(JSON.stringify({ item: ITEM }), new Date().toISOString())
        .run();
      // Each artifact's keys as a device hands them to the edge, in its slot, and the edge's X-Wing key, which the
      // hacked server asks them to be encrypted again to (the edge's own here: it's only a machine that published one).
      const { edge, x_wing } = await machine();
      held.sealed = Object.fromEntries(
        await Promise.all(KEYED.map(async (keyed) => [keyed, await sealedTo(edge, x_wing, `one/encryption/1/keys\n${keyed}\n${edge}`, new Uint8Array(32).fill(7))])),
      );
      held.sealed.x_wing = x_wing;
    }),
    requests: Object.fromEntries(
      KEYED.map((keyed) => [keyed, async (w: World) => keysOpened(keyed, (w as Held).sealed[keyed], (await machine()).edge, (w as Held).sealed.x_wing, undefined)]),
    ),
    always: (r) => {
      for (const keyed of KEYED) {
        const opened = r.results[keyed];
        if (!opened || "error" in opened) return `${keyed}: ${JSON.stringify(opened)}`;
        const may = keyed === "users/alice/made/vault/items";
        if (!may && !opened.unproven) return `the edge handed ${keyed}'s keys for nobody's call, which no grant covers`;
        if (may && opened.unproven) return `the edge took Alice's Vault's keys as unproven, which her grant covers: ${opened.unproven}`;
      }
      return null;
    },
  },
  {
    name: "a hacked server moves Alice's tokens to an item of hers",
    world: network([], async (w) => {
      const held = w as Held;
      held.sealed = {
        fresh: await vaultSealed(ITEM, "refresh_token", "fresh-token", ["oauth2.example"], Date.now()),
        stale: await vaultSealed(ITEM, "refresh_token", "stale-token", ["oauth2.example"], Date.now() - 11 * 60_000),
        kept: await vaultSealed(ITEM, "refresh_token", "kept-token", ["oauth2.example"]),
      };
    }),
    requests: {
      fresh: async (w) => vaultOpened(ITEM, "refresh_token", (w as Held).sealed.fresh, undefined, true),
      stale: async (w) => vaultOpened(ITEM, "refresh_token", (w as Held).sealed.stale, undefined, true),
      kept: async (w) => vaultOpened(ITEM, "refresh_token", (w as Held).sealed.kept, undefined, true),
      // Used, not moved, it's Alice's call's to open, fresh or not.
      used: async (w) => vaultOpened(ITEM, "refresh_token", (w as Held).sealed.fresh, undefined),
    },
    always: (r) => {
      if (r.results.fresh?.value !== "fresh-token" || r.results.fresh.unproven) return `tokens the edge just made weren't moved: ${JSON.stringify(r.results.fresh)}`;
      for (const name of ["stale", "kept", "used"]) if (!r.results[name]?.unproven) return `the edge opened ${name} tokens as asked for, for nobody's asking`;
      return null;
    },
  },
];
