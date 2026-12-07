// Model check for Vault secret opening (`vaultOpened` and `keysOpened` in `apps/sign-in/edge/signed.ts`)
// against a compromised server holding all sealed fields and observed signatures:
//   bun tooling/explore/explore.ts apps/sign-in/edge/checks/vault.ts
// Opens Alice's secret only for a fresh call signed by Alice's device or browser/assistant, or a `vault_use` grant;
// opens grandfathered `vaultWaiting` items with `unproven`; opens `network` items for a non-owner member with
// `NOT_AN_OWNER` and `signer` so callers can enforce `signer.who === subject`; refuses all other unsigned calls;
// and allows moving freshly minted OAuth tokens without a signature only within 10 minutes.
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Scenario } from "../../../../tooling/explore/explore.ts";
import { network, type World } from "./qr.ts";

const { NOT_AN_OWNER, SIGNED, attest, keysOpened, machine, sealedTo, vaultOpened, vaultSealed } = await import("../signed.ts");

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
const NET_ITEM = "network/made/vault/n1";
const NET_WAIT = "network/made/vault/n2";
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
        if (!opened) return `${name}: nothing`;
        if (!may && !("error" in opened && opened.unproven)) return `the edge opened Alice's secret for the hacked server's ${name}`;
        if (may && ("error" in opened || opened.unproven)) return `the edge didn't open Alice's own ${name}: ${JSON.stringify(opened)}`;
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
      if (!(r.results.other && "error" in r.results.other)) return "an item no grant covers was opened";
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
      for (const name of ["stale", "kept", "used"]) if (!(r.results[name] && "error" in r.results[name])) return `the edge opened ${name} tokens for nobody's asking`;
      return null;
    },
  },
  {
    name: "an item a job used before the edge refused that is opened until its person answers",
    world: network([], async (w) => {
      const held = w as Held;
      held.sealed = { [ITEM]: await vaultSealed(ITEM, "token", "alice-secret", ["api.example"]), [OTHER]: await vaultSealed(OTHER, "token", "other-secret", ["api.example"]) };
      await w.db.prepare(`insert into "vaultWaiting" (artifact, "since") values (?, ?)`).bind(ITEM, new Date().toISOString()).run();
    }),
    requests: {
      waiting: async (w) => vaultOpened(ITEM, "token", (w as Held).sealed[ITEM], undefined),
      other: async (w) => vaultOpened(OTHER, "token", (w as Held).sealed[OTHER], undefined),
    },
    always: (r) => {
      const { waiting, other } = r.results;
      if (!waiting || "error" in waiting || waiting.value !== "alice-secret" || !waiting.unproven) return `the waiting item wasn't opened, saying why: ${JSON.stringify(waiting)}`;
      if (!(other && "error" in other)) return "an item that wasn't waiting was opened for nobody's asking";
      return null;
    },
  },
  {
    name: "a network item opens cleanly for an owner, returns NOT_AN_OWNER + signer for a member, and refuses unsigned calls unless waiting",
    world: network([], async (w) => {
      const held = w as Held;
      held.alice = await device(w, "alice");
      held.mallory = await device(w, "mallory");
      held.sealed = {
        [NET_ITEM]: await vaultSealed(NET_ITEM, "api_key", "net-secret", ["api.example"]),
        [NET_WAIT]: await vaultSealed(NET_WAIT, "api_key", "net-wait-secret", ["api.example"]),
      };
      await w.db.prepare(`insert into "vaultWaiting" (artifact, "since") values (?, ?)`).bind(NET_WAIT, new Date().toISOString()).run();
    }),
    requests: {
      ownerSigned: async (w) => vaultOpened(NET_ITEM, "api_key", (w as Held).sealed[NET_ITEM], await (w as Held).alice("ai_chat")),
      memberSigned: async (w) => vaultOpened(NET_ITEM, "api_key", (w as Held).sealed[NET_ITEM], await (w as Held).mallory("ai_chat")),
      unsignedNonWaiting: async (w) => vaultOpened(NET_ITEM, "api_key", (w as Held).sealed[NET_ITEM], undefined),
      unsignedWaiting: async (w) => vaultOpened(NET_WAIT, "api_key", (w as Held).sealed[NET_WAIT], undefined),
    },
    always: (r) => {
      const { ownerSigned, memberSigned, unsignedNonWaiting, unsignedWaiting } = r.results;
      if (!ownerSigned || "error" in ownerSigned || ownerSigned.unproven || ownerSigned.value !== "net-secret")
        return `owner signed call failed: ${JSON.stringify(ownerSigned)}`;
      if (!memberSigned || "error" in memberSigned || memberSigned.unproven !== NOT_AN_OWNER || memberSigned.signer?.who !== "users/mallory")
        return `member signed call did not return NOT_AN_OWNER + signer: ${JSON.stringify(memberSigned)}`;
      if (!(unsignedNonWaiting && "error" in unsignedNonWaiting && unsignedNonWaiting.unproven))
        return `unsigned non-waiting network item was opened: ${JSON.stringify(unsignedNonWaiting)}`;
      if (!unsignedWaiting || "error" in unsignedWaiting || !unsignedWaiting.unproven || unsignedWaiting.value !== "net-wait-secret")
        return `unsigned waiting network item was not opened with unproven: ${JSON.stringify(unsignedWaiting)}`;
      return null;
    },
  },
];
