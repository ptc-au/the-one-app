// A transfer cut short, finished by asking again: `bun tooling/explore/explore.ts apps/permissions/v8/checks/transfer.ts`.
// It runs the real `server/index.ts` over an in-memory SQLite database and a bucket whose every call is a step
// (`tooling/explore`), with the server stopping at any step of the move, or the bucket or an app losing a call, then
// asks again with nothing stopping, and checks the artifact ends up moved whole.
import { Database } from "bun:sqlite";
import { ask, Unanswered, type Run, type Scenario } from "../../../../tooling/explore/explore.ts";

// The runtime's `one` module, as far as the app's definitions go: a function is its own definition.
class RefusedError extends Error {}
Bun.plugin({
  setup(build) {
    const same = (definition: unknown) => definition;
    build.module("one", () => ({
      exports: { defineApp: same, mutation: same, query: same, onHook: same, RefusedError },
      loader: "object",
    }));
  },
});
const permissions = (await import("../server/index.ts")) as unknown as Record<string, { handler: (args: object, env: object, ctx: object) => Promise<any> | any }> & {
  app: { migrations: string[] };
};

const alice = { caller: { kind: "person", user: "users/alice" }, subject: "network" };
const bob = { caller: { kind: "person", user: "users/bob" }, subject: "network" };
const note = "users/alice/made/notes/7";
const blobs: Record<string, string> = { text: "Buy milk", title: "Shopping" };

type World = { db: Database; bucket: Map<string, string>; heard: Set<string>; env: object; again?: string | null };

/** A call of the network (the bucket, an app), a step the model checker may lose, as the runtime's bindings are. */
const asked = <T>(label: string, reads: boolean, answer: () => T) => ask(label, answer, reads, { reads: ["bucket"], writes: reads ? [] : ["bucket"] });

function world(): World {
  const db = new Database(":memory:");
  for (const migration of permissions.app.migrations) db.run(migration);
  const bucket = new Map(Object.entries(blobs).map(([key, data]) => [`${note}/${key}`, data]));
  const heard = new Set<string>();
  const env = {
    DB: {
      sql: { exec: (sql: string, ...values: never[]) => ((rows) => ({ toArray: () => rows }))(db.query(sql).all(...values) as object[]) },
      transactionSync: <T>(closure: () => T) => db.transaction(closure)(),
    },
    ARTIFACTS: {
      list: (prefix: string) => asked("list", true, () => [...bucket.keys()].filter((path) => path.startsWith(prefix)).sort()),
      async move(from: string, to: string) {
        for (const path of await asked("list", true, () => [...bucket.keys()].filter((one) => one.startsWith(from)))) {
          await asked("move blob", false, () => {
            const data = bucket.get(path);
            if (data !== undefined) (bucket.set(to + path.slice(from.length), data), bucket.delete(path));
          });
        }
      },
    },
    APPS: {
      call: async () => ({ people: [{ who: "users/alice" }, { who: "users/bob" }] }),
      list: async () => [{ app: "notes", hooks: ["permissions.transferred"] }],
    },
    HOOKS: { collect: (_hook: string, about: { to: string }) => asked("permissions.transferred", false, () => void heard.add(about.to)) },
    NOTIFY: { send: async () => {} },
    NETWORK: { address: null, firstOwner: async () => "users/alice" },
  };
  return { db, bucket, heard, env };
}

async function start(): Promise<World> {
  const w = world();
  await permissions.group!.handler({ name: "Smiths" }, w.env, alice);
  // Alice asks to give it to Bob, which waits for him to accept it.
  await permissions.transfer!.handler({ artifact: note, to: "users/bob" }, w.env, alice);
  return w;
}

/** What's wrong with the artifact as it's left, having been moved to `now`, or null where it's moved whole. */
function wrong(w: World, now: string): string | null {
  const rows = (sql: string, ...values: string[]) => w.db.query(sql).all(...values);
  if (Object.keys(blobs).some((key) => w.bucket.has(`${note}/${key}`))) return `a blob still at ${note}`;
  if (Object.entries(blobs).some(([key, data]) => w.bucket.get(`${now}/${key}`) !== data)) return `a blob that isn't at ${now}`;
  if (JSON.stringify(rows("select new from moved where old = ?", note)) !== JSON.stringify([{ new: now }])) return `${note} doesn't say it went to ${now}`;
  if (rows("select 1 from tuples where artifact = ?", note).length) return `tuples still name ${note}`;
  if (!w.heard.has(now)) return "the apps that hook the move never heard it";
  if (rows("select 1 from moving").length) return "a move left begun";
  return null;
}

/** `who` asks for a move, the server stops at any step of it, and they ask again with nothing stopping. */
const cutShort = (name: string, who: "alice" | "bob", ask_: (w: World) => Promise<unknown>, now: string): Scenario<World> => ({
  name,
  world: start,
  requests: { [who]: ask_ },
  after: async (w, results) => {
    const interrupted = who in results ? String(results[who]?.threw ?? "").includes(Unanswered.name) || String(results[who]?.threw).includes("network") : true;
    if (interrupted) {
      try {
        await ask_(w);
      } catch (error) {
        w.again = String(error);
      }
    }
  },
  crashes: 1,
  loses: 1,
  always: (run: Run) => {
    const w = run.world as World;
    const threw = run.results[who]?.threw as string | undefined;
    if (threw && !threw.includes("network lost it")) return `the move was refused: ${threw}`;
    if (w.again) return `asking again after it was cut short was refused: ${w.again}`;
    const why = wrong(w, now);
    return why ? `it ended with ${why}` : null;
  },
});

export const scenarios: Scenario<World>[] = [
  cutShort(
    "alice moves a note to her group, and the server stops partway",
    "alice",
    (w) => permissions.transfer!.handler({ artifact: note, to: "groups/smiths" }, w.env, alice),
    "groups/smiths/made/notes/7",
  ),
  cutShort(
    "bob accepts the note alice gave him, and the server stops partway",
    "bob",
    (w) => permissions.accept!.handler({ artifact: note }, w.env, bob),
    "users/bob/made/notes/7",
  ),
];
