// Which machines open what's encrypted for someone, as devices choose them at once, checked in every interleaving the
// bucket could take their calls in, with a request cut short partway and a call or its answer lost:
// `bun tooling/explore/explore.ts apps/encryption/v8/checks/keys.ts`. It runs Encryption's `store` on the runtime over
// the network's bucket (`tooling/explore/bucket.ts`), which keeps what R2 guarantees and no more: a conditional write
// is atomic (https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#conditional-operations).
//
// A device's own slot of its person's key (`hold`) is one transaction of the app's database, so it has nothing to interleave.
import { Bucket } from "../../../../tooling/explore/bucket.ts";
import type { Run, Scenario } from "../../../../tooling/explore/explore.ts";
import { runtime } from "../../../../tooling/explore/runtime.ts";
import type { Choice } from "../server/chosen.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);
const ALICE = { subject: "users/alice", caller: { kind: "person", user: "users/alice" } };
const NOTES = "users/alice/made/notes";
const KEY = `${NOTES}/keys/chosen`;
let bucket = new Bucket();

// Servers x, y and z, named by their keys.
const [x, y, z] = ["a", "b", "c"].map((c) => c.repeat(64));
const called: Record<string, string> = { [x!]: "x", [y!]: "y", [z!]: "z" };

/** A device's choice of servers, as the sign-in page or `device.rs` sends it: each server's slot, at `was + 1`. */
const choice = (who: string, was: number, servers: string[]): Choice => ({
  epoch: was + 1,
  was,
  slots: Object.fromEntries(servers.map((server) => [server, btoa(who)])),
  signature: who,
  signer: "alice",
});

/** A choice as it's compared: epoch, whose signature, and whose slot each server holds. */
const shown = (kept: { epoch: number; signature: string; slots: Record<string, string> }) =>
  JSON.stringify({ epoch: kept.epoch, signed: kept.signature, slots: Object.fromEntries(Object.entries(kept.slots).map(([s, slot]) => [called[s], atob(slot)])) });
const now = () => (bucket.blobs.has(KEY) ? shown(JSON.parse(bucket.blobs.get(KEY)!.data)) : null);

const BEFORE = { epoch: 1, signature: "1", signer: "alice", slots: { [x!]: btoa("1"), [y!]: btoa("1") } };
const world = (had: typeof BEFORE | null) => async () => {
  bucket = new Bucket();
  if (had) bucket.set(KEY, JSON.stringify(had));
  await rt.reset(bucket.answers());
  return {};
};

/** What a request ended with: told its choice was kept, told another changed it first, cut short or unanswered, or something else. */
const ended = (result: any) =>
  result?.threw === undefined ? "kept"
  : result.threw.includes("the network lost it") ? "unknown"
  : result.threw.includes("was changed from another device") ? "changed"
  : `threw ${result.threw}`;

/** What's kept is the whole of one device's choice, or what was there; one told its choice was kept finds it there, or a newer one. */
const oneChoice = (givens: Record<string, Choice>, before: string | null) => (run: Run) => {
  const kept = now();
  const whole = [before, ...Object.values(givens).map(shown)];
  const odd = Object.entries(run.results).find(([, result]) => !["kept", "unknown", "changed"].includes(ended(result)));
  if (odd) return `${odd[0]} ${ended(odd[1])}`;
  if (!whole.includes(kept)) return `the keys are ${kept}, which is no device's whole choice`;
  for (const [who, result] of Object.entries(run.results)) {
    const told = givens[who]!;
    if (ended(result) === "kept" && shown(told) !== kept && (kept === null || told.epoch >= JSON.parse(kept).epoch))
      return `${who} was told its choice was kept, but the keys are ${kept}`;
    if (ended(result) === "changed" && kept === null) return `${who} was told another chose first, and nothing is chosen`;
  }
  return null;
};

const scenario = (name: string, had: typeof BEFORE | null, givens: Record<string, Choice>): Scenario => ({
  name,
  world: world(had),
  requests: Object.fromEntries(Object.entries(givens).map(([who, given]) => [who, () => rt.call("store", { artifacts: [{ artifact: NOTES, ...given }] }, ALICE)])),
  crashes: 1,
  loses: 1,
  always: oneChoice(givens, had && shown(had)),
});

export const scenarios: Scenario[] = [
  // Two of Alice's devices hand her new notes' keys over for the first time at once: the laptop to x and y, the phone,
  // which heard of z, to x, y and z.
  scenario("two devices hand a new artifact's keys over for the first time at once", null, {
    laptop: choice("laptop", 0, [x!, y!]),
    phone: choice("phone", 0, [x!, y!, z!]),
  }),
  // Each takes y off, both from epoch 1.
  scenario("two devices choose the servers from one epoch at once", BEFORE, { laptop: choice("laptop", 1, [x!]), phone: choice("phone", 1, [x!]) }),
  // The laptop takes y off and stalls; the phone, from the epoch the laptop's choice made, keeps it.
  scenario("a newer choice keeps a server an older one takes off", BEFORE, { laptop: choice("laptop", 1, [x!]), phone: choice("phone", 2, [x!, y!]) }),
];
