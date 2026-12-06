// Who owns the network, against a hacked server that holds the bucket's keys, checked in every interleaving its D1
// statements could run: `bun tooling/explore/explore.ts apps/sign-in/edge/checks/owners.ts`. The server writes the
// bucket's list of servers as it likes (`network/servers`), and anything else there, which the edge doesn't read for
// who owns the network, and asks the edge anything, as anyone, passing on whatever a device signed that it saw. Mallory is in the network with a phone of her own, as anyone invited is, and
// signs whatever the server wants. Alice owns it. Only what Alice's phone signed may make anyone an owner or put a
// server on the network's list (none is handed a person's keys: the edge alone holds them), and only what Carol's did, or an owner's, may take her out or rename her.
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Run, Scenario } from "../../../../tooling/explore/explore.ts";
import { ask, env, network, query, type World } from "./qr.ts";

const { SIGNED, SNAPSHOT, edgeKey, holders, verifySnapshot } = await import("../signed.ts");
const { keep, secret } = await import("../auth.ts");

type Phone = { key: string; sign: (name: string, args: Record<string, unknown>) => Promise<unknown> };

/** A phone of `name`'s, by its Ed25519 key, as the edge keeps an app (`device`), which signs a call as `client::signed` does. */
async function phone(w: World, name: string): Promise<Phone> {
  const pair = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
  const key = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const { adapter } = await w.auth.$context;
  await adapter.create({ model: "device", data: { id: key, userId: `u-${name}`, kind: "app", name: `${name}'s phone`, createdAt: new Date() }, forceAllowId: true });
  return {
    key,
    sign: async (call, args) => {
      const payload = JSON.stringify({ name: call, arguments: args, at: Date.now(), nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))) });
      const signature = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(SIGNED + payload))));
      return { by: key, payload, signature };
    },
  };
}

const GOOD = "a".repeat(64);
const EVIL = "e".repeat(64);
const OLD = "0".repeat(64);

/** The world's phones and what the hacked server saw Alice's sign. */
type Owned = World & { alice: Phone; mallory: Phone; seen: unknown };

/** A network Alice owns, with one server, whose bucket's list of servers the hacked server already put its own on. */
function hacked(contended: string[]) {
  return network(contended, async (w) => {
    const world = w as Owned;
    const bucket = { servers: [OLD, EVIL] };
    Object.assign(env.NETWORK, { servers: async () => bucket.servers, addServer: async (key: string) => void bucket.servers.push(key) });
    world.alice = await phone(w, "alice");
    world.mallory = await phone(w, "mallory");
    // Alice added a server a moment ago, which the server passed on, so it holds her signed call.
    world.seen = await world.alice.sign("add_server", { key: GOOD });
    // Carol is in the network too, and signs nothing.
    const now = new Date();
    await (await w.auth.$context).adapter.create({ model: "user", data: { id: "u-carol", name: "carol", email: "carol@x", emailVerified: true, createdAt: now, updatedAt: now }, forceAllowId: true });
  });
}

const owners = (r: Run) => query(r, `select "userId" from owner order by "userId"`).map(({ userId }: { userId: string }) => userId);

export const scenarios: Scenario<World>[] = [
  {
    // The server asks the edge, as Mallory, for everything an owner may ask,
    // with what her phone signed: to add its own server, to make her an owner, to take Alice out, and to invite
    // the first owner as someone new. Alice adds a server of her own meanwhile, and the server sends her call again.
    name: "a hacked server asks as a member for what only owners may",
    world: hacked(["owner", "signedNonce"]),
    requests: {
      alice: async (w) => ask(w, { ask: "add_server", who: "alice", server: GOOD, signed: (w as Owned).seen }),
      addServer: async (w) => ask(w, { ask: "add_server", who: "mallory", server: EVIL, signed: await (w as Owned).mallory.sign("add_server", { key: EVIL }) }),
      addOwner: async (w) => ask(w, { ask: "add_owner", who: "mallory", owner: "users/mallory", signed: await (w as Owned).mallory.sign("permissions_share", { artifact: "network", relation: "owner", who: "users/mallory" }) }),
      removeAlice: async (w) => ask(w, { ask: "remove_person", who: "alice" }),
      firstOwner: async (w) => ask(w, { ask: "owner", who: "eve" }),
      replay: async (w) => ask(w, { ask: "add_server", who: "alice", server: GOOD, signed: (w as Owned).seen }),
    },
    after: async (_w, results) => void (results.listed = await holders()),
    crashes: 1,
    loses: 1,
    always: (r) => {
      if (JSON.stringify(owners(r)) !== JSON.stringify(["u-alice"])) return `the network's owners became ${owners(r)}`;
      const listed: string[] = r.results.listed ?? [];
      if (listed.includes(EVIL)) return "the hacked server's own was listed as one a person's keys are handed to";
      if (query(r, `select 1 from "user" where name = 'eve'`).length) return "the server made Eve, who joins as whoever has the link";
      if (!query(r, `select 1 from "user" where id = 'u-alice'`).length) return "the server took Alice out";
      // Alice's call, once only, whichever of the two sent it first.
      const added = [r.results.alice, r.results.replay].filter((said) => said?.server === GOOD).length;
      if (added > 1) return "Alice's one call added her server twice";
      return null;
    },
  },
  {
    // The server takes Carol out, and renames her, with nothing she signed: as nobody, with Alice's call to add a
    // server, and as Mallory, who signs a rename of her that only an owner may ask.
    name: "a hacked server takes out or renames someone who signed nothing",
    world: hacked(["user", "signedNonce"]),
    requests: {
      remove: async (w) => ask(w, { ask: "remove_person", who: "carol" }),
      removeWithAlice: async (w) => ask(w, { ask: "remove_person", who: "carol", asker: "users/alice", signed: (w as Owned).seen }),
      rename: async (w) => ask(w, { ask: "rename", who: "carol", to: "carla" }),
      renameAsMallory: async (w) => ask(w, { ask: "rename", who: "carol", to: "carla", asker: "users/mallory", signed: await (w as Owned).mallory.sign("sign-in_username", { username: "carla", who: "users/carol" }) }),
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const carol = query(r, `select name from "user" where id = 'u-carol'`);
      if (!carol.length) return "the server took Carol out";
      if (carol[0].name !== "carol") return `the server renamed Carol ${carol[0].name}`;
      return null;
    },
  },
  {
    // Alice makes Mallory an owner and takes herself off at once, from two of her devices: the network always has one.
    name: "an owner takes themselves off as they make another",
    world: hacked(["owner", "signedNonce"]),
    requests: {
      add: async (w) => ask(w, { ask: "add_owner", who: "alice", owner: "users/mallory", signed: await (w as Owned).alice.sign("permissions_share", { artifact: "network", relation: "owner", who: "users/mallory" }) }),
      leave: async (w) => ask(w, { ask: "remove_owner", who: "alice", owner: "users/alice", signed: await (w as Owned).alice.sign("permissions_unshare", { artifact: "network", relation: "owner", who: "users/alice" }) }),
    },
    crashes: 1,
    loses: 1,
    always: (r) => {
      const now = owners(r);
      if (!now.length) return "the network was left with no owner";
      if (r.results.leave?.owners && now.includes("u-alice")) return "Alice was told she's off the owners, and still is one";
      return null;
    },
  },
  {
    // A hacked server holding the bucket's keys replaces `accounts.json` with an unsigned, tampered, or self-signed
    // snapshot making Mallory an owner. The edge refuses every forged copy on an empty D1, and an authentic snapshot
    // never leaks D1's `secret`, session tokens, or OAuth tokens.
    name: "a hacked server forges accounts.json, and the edge refuses it",
    world: hacked(["owner", "accounts.json"]),
    requests: {
      snapshot: async (w) => {
        const now = new Date().toISOString();
        await w.db.prepare(`insert into session (id, "expiresAt", token, "createdAt", "updatedAt", "userId") values ('s1', ?, 'super-secret-session-token', ?, ?, 'u-alice')`).bind(now, now, now).run();
        await w.db.prepare(`insert into account (id, "accountId", "providerId", "userId", "refreshToken", "createdAt", "updatedAt") values ('a1', 'g1', 'google', 'u-alice', 'super-secret-google-refresh', ?, ?)`).bind(now, now).run();
        await w.db.prepare(`insert into passkey (id, name, "publicKey", "userId", "credentialID", counter, "deviceType", "backedUp", "createdAt") values ('pk1', 'Alice key', 'pub', 'u-alice', 'cred-1', 0, 'singleDevice', 0, ?)`).bind(now).run();
        await w.db.prepare(`insert into "grant" (id, "userId", device, tool, arguments, name, "createdAt") values ('g1', 'u-alice', 'd-alice', 'vault_use', '{"item":"users/alice/made/vault/a1"}', 'Sync', ?)`).bind(now).run();
        await w.db.prepare(`insert into setting (name, value) values ('domains', '["example.com"]')`).run();
        await keep();
        const authentic = w.own.get("accounts.json")!.data;
        const dbSecret = await secret();
        const leaked = [dbSecret, "super-secret-session-token", "super-secret-google-refresh"].filter((s) => authentic.includes(s));
        const verified = await verifySnapshot(authentic, (await edgeKey()).public);

        // Empty D1's durable tables (keeping `secret`, as D1's schema does) and try three forged snapshots.
        await w.db.batch([
          w.db.prepare(`delete from "grant"`),
          w.db.prepare(`delete from device`),
          w.db.prepare(`delete from passkey`),
          w.db.prepare(`delete from owner`),
          w.db.prepare(`delete from "user"`),
          w.db.prepare(`delete from setting`),
        ]);
        const forgedPayload = JSON.stringify({
          user: [{ id: "u-mallory", name: "mallory", email: "mallory@x", emailVerified: 1, image: null, createdAt: now, updatedAt: now, called: null, was: null, keyed: null, googleSince: null }],
          owner: [{ userId: "u-mallory", createdAt: now }],
          passkey: [],
          device: [],
          grant: [],
          setting: [],
          vaultWaiting: [],
        });
        // 1. Unsigned legacy format.
        w.own.set("accounts.json", { data: forgedPayload });
        await keep();
        const afterUnsigned = w.db.query(`select "userId" from owner`);
        // 2. Tampered payload with the real edge's key and signature.
        const envelope = JSON.parse(authentic);
        w.own.set("accounts.json", { data: JSON.stringify({ ...envelope, payload: forgedPayload }) });
        await keep();
        const afterTampered = w.db.query(`select "userId" from owner`);
        // 3. Self-signed by the hacked server's own Ed25519 keypair.
        const evil = (await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"])) as CryptoKeyPair;
        const evilPub = bytesToHex(new Uint8Array(await crypto.subtle.exportKey("raw", evil.publicKey)));
        const evilSig = bytesToHex(new Uint8Array(await crypto.subtle.sign("Ed25519", evil.privateKey, new TextEncoder().encode(SNAPSHOT + forgedPayload))));
        w.own.set("accounts.json", { data: JSON.stringify({ version: 1, edge: evilPub, payload: forgedPayload, signature: evilSig }) });
        await keep();
        const afterSelfSigned = w.db.query(`select "userId" from owner`);

        // 4. Authentic edge-signed snapshot restores all durable tables.
        w.own.set("accounts.json", { data: authentic });
        await keep();
        return { leaked, verified: !!verified, afterUnsigned: afterUnsigned.length, afterTampered: afterTampered.length, afterSelfSigned: afterSelfSigned.length };
      },
    },
    always: (r) => {
      const s = r.results.snapshot;
      if (!s) return "snapshot check did not run";
      if (s.leaked.length) return `snapshot leaked secret(s): ${s.leaked.length}`;
      if (!s.verified) return "authentic snapshot failed verifySnapshot";
      if (s.afterUnsigned || s.afterTampered || s.afterSelfSigned) return `forged snapshot was accepted: ${JSON.stringify(s)}`;
      if (JSON.stringify(owners(r)) !== JSON.stringify(["u-alice"])) return `restored owners became ${owners(r)}`;
      if (query(r, `select id from passkey`).length !== 1) return "restored passkey missing";
      if (query(r, `select id from "grant"`).length !== 1) return "restored grant missing";
      if (query(r, `select name from setting where name = 'domains'`).length !== 1) return "restored setting missing";
      return null;
    },
  },
];
