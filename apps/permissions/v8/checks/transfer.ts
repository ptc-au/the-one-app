// A transfer cut short, finished by asking again: `bun tooling/explore/explore.ts apps/permissions/v8/checks/transfer.ts`.
// It runs Permissions on the runtime over the network's bucket (`tooling/explore/bucket.ts`), with the server stopping at
// any step of the move, or the bucket or an app losing a call, then asks again with nothing stopping, and checks the
// artifact ends up moved whole.
import { Bucket } from "../../../../tooling/explore/bucket.ts";
import { Unanswered, type Run, type Scenario } from "../../../../tooling/explore/explore.ts";
import { alone, runtime } from "../../../../tooling/explore/runtime.ts";

const rt = runtime(new URL("..", import.meta.url).pathname);

const alice = { caller: { kind: "person", user: "users/alice" }, subject: "network" };
const bob = { caller: { kind: "person", user: "users/bob" }, subject: "network" };
const note = "users/alice/made/notes/7";
const blobs: Record<string, string> = { text: "Buy milk", title: "Shopping" };

type World = { bucket: Bucket; heard: Set<string>; again?: string | null; wrong?: string | null };

async function start(): Promise<World> {
  const w: World = { bucket: new Bucket(), heard: new Set() };
  for (const [key, data] of Object.entries(blobs)) w.bucket.set(`${note}/${key}`, data);
  await rt.reset({
    ...w.bucket.answers(),
    "apps.call": alone(() => ({ people: [{ who: "users/alice" }, { who: "users/bob" }] })),
    "apps.list": alone(() => [{ app: "notes", hooks: ["permissions.transferred"] }]),
    "hooks.collect": { answer: ({ about }) => void w.heard.add(about.to), touches: () => ({ writes: ["heard"] }) },
    "notify.send": alone(() => null),
    "network.firstOwner": alone(() => "users/alice"),
  });
  await rt.call("group", { name: "Smiths" }, alice);
  // Alice asks to give it to Bob, which waits for him to accept it.
  await rt.call("transfer", { artifact: note, to: "users/bob" }, alice);
  return w;
}

/** What's wrong with the artifact as it's left, having been moved to `now`, or null where it's moved whole. */
async function wrong(w: World, now: string): Promise<string | null> {
  const rows = (sql: string, ...values: string[]) => rt.sql("network", sql, ...values);
  if (Object.keys(blobs).some((key) => w.bucket.blobs.has(`${note}/${key}`))) return `a blob still at ${note}`;
  if (Object.entries(blobs).some(([key, data]) => w.bucket.blobs.get(`${now}/${key}`)?.data !== data)) return `a blob that isn't at ${now}`;
  if (JSON.stringify(await rows("select new from moved where old = ?", note)) !== JSON.stringify([{ new: now }])) return `${note} doesn't say it went to ${now}`;
  if ((await rows("select 1 from tuples where artifact = ?", note)).length) return `tuples still name ${note}`;
  if (!w.heard.has(now)) return "the apps that hook the move never heard it";
  if ((await rows("select 1 from moving")).length) return "a move left begun";
  return null;
}

/** `who` asks for a move, the server stops at any step of it, and they ask again with nothing stopping where it isn't done. */
const cutShort = (name: string, who: "alice" | "bob", ask_: (w: World) => Promise<unknown>, now: string): Scenario<World> => ({
  name,
  world: start,
  requests: { [who]: ask_ },
  after: async (w, results) => {
    const interrupted = who in results ? String(results[who]?.threw ?? "").includes(Unanswered.name) || String(results[who]?.threw).includes("network") : true;
    // Stopped after the move was done (telling whoever gave it), there's nothing to ask again.
    const done = (await rt.sql("network", "select 1 from moved where old = ?", note)).length && !(await rt.sql("network", "select 1 from moving")).length;
    if (interrupted && !done) {
      try {
        await ask_(w);
      } catch (error) {
        w.again = String(error);
      }
    }
    w.wrong = await wrong(w, now);
  },
  crashes: 1,
  loses: 1,
  always: (run: Run) => {
    const w = run.world as World;
    const threw = run.results[who]?.threw as string | undefined;
    if (threw && !threw.includes("network lost it")) return `the move was refused: ${threw}`;
    if (w.again) return `asking again after it was cut short was refused: ${w.again}`;
    return w.wrong ? `it ended with ${w.wrong}` : null;
  },
});

export const scenarios: Scenario<World>[] = [
  cutShort(
    "alice moves a note to her group, and the server stops partway",
    "alice",
    () => rt.call("transfer", { artifact: note, to: "groups/smiths" }, alice),
    "groups/smiths/made/notes/7",
  ),
  cutShort(
    "bob accepts the note alice gave him, and the server stops partway",
    "bob",
    () => rt.call("accept", { artifact: note }, bob),
    "users/bob/made/notes/7",
  ),
];
