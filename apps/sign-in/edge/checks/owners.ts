// Who owns the network, against a hacked server that holds the bucket's keys, checked in every interleaving its D1
// statements could run: `bun tooling/explore/explore.ts apps/sign-in/edge/checks/owners.ts`. The server writes the
// bucket's list of servers as it likes (`network/servers`), and anything else there, which the edge doesn't read for
// who owns the network, and asks the edge anything, as anyone, passing on whatever a device signed that it saw. Mallory is in the network with a phone of her own, as anyone invited is, and
// signs whatever the server wants. Alice owns it. Only what Alice's phone signed may make anyone an owner or put a
// server where a person's keys are handed to, and only what Carol's did, or an owner's, may take her out or rename her.
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Run, Scenario } from "../../../../tooling/explore/explore.ts";
import { ask, env, network, query, type World } from "./qr.ts";

const { SIGNED, servers } = await import("../signed.ts");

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
    await w.db.prepare(`insert into server (key, "createdAt") values (?, ?)`).bind(OLD, new Date().toISOString()).run();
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
    world: hacked(["owner", "server", "signedNonce"]),
    requests: {
      alice: async (w) => ask(w, { ask: "add_server", who: "alice", server: GOOD, signed: (w as Owned).seen }),
      addServer: async (w) => ask(w, { ask: "add_server", who: "mallory", server: EVIL, signed: await (w as Owned).mallory.sign("add_server", { key: EVIL }) }),
      addOwner: async (w) => ask(w, { ask: "add_owner", who: "mallory", owner: "users/mallory", signed: await (w as Owned).mallory.sign("permissions_share", { artifact: "network", relation: "owner", who: "users/mallory" }) }),
      removeAlice: async (w) => ask(w, { ask: "remove_person", who: "alice" }),
      firstOwner: async (w) => ask(w, { ask: "owner", who: "eve" }),
      replay: async (w) => ask(w, { ask: "add_server", who: "alice", server: GOOD, signed: (w as Owned).seen }),
    },
    after: async (_w, results) => void (results.listed = await servers()),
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
];
