// The ask to allow an item while its person is away, in every interleaving: `bun tooling/explore/explore.ts apps/vault/v8/checks/away.ts`.
//
// An item an app uses while nobody asks says so on it, once, and its person is notified once (`away` in `items.ts`,
// through the real `fetch`). Two jobs use it at once, and its person allows it and takes that back at any step. After
// each interleaving: the item asks to be allowed exactly when the last use the code heard was refused, and its person
// was notified once at most, however many times it asked.
import { step, type Scenario } from "../../../../tooling/explore/explore.ts";
import { ALICE, call, world, type World } from "./world.ts";

const GMAIL = { kind: "person", user: ALICE, app: "gmail" };

function kept(): Promise<World> {
  const w = world();
  w.sql.run("insert into items (id, name, kind, app, hosts, access, changed) values ('g1', 'Google', 'account', 'gmail', '[\"gmail.googleapis.com\"]', '[\"gmail\"]', 0)");
  w.sql.run("insert into fields (item, name, secret, sealed, length, sha256, position) values ('g1', 'access_token', 1, 's', 8, '00000000', 0)");
  return Promise.resolve(w);
}

const job = (w: World) => call(w, "fetch", { item: "Google", url: "https://gmail.googleapis.com/x" }, GMAIL);

export const scenarios: Scenario<World>[] = [
  {
    name: "two jobs use an item while its person allows it and takes it back",
    world: kept,
    requests: {
      job,
      another: job,
      allows: async (w) => {
        await step("allow", { writes: ["grant"] });
        w.granted = true;
        await step("take back", { writes: ["grant"] });
        w.granted = false;
      },
    },
    always: ({ world: w }) => {
      const status = (w.sql.query("select status from items where id = 'g1'").get() as { status: string | null }).status;
      const asking = status !== null && JSON.parse(status).action?.tool === "grant";
      const allowed = w.notified.filter((title) => title.startsWith("Allow"));
      if (allowed.length > 1) return `its person was notified ${allowed.length} times`;
      if (asking !== (w.used.at(-1) === "refused")) return `it ${asking ? "asks" : "doesn't ask"} to be allowed, but the last use was ${w.used.at(-1) ?? "none"}`;
      return null;
    },
  },
];
