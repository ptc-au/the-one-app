// What can expire in a Vault, and its alarm, in every interleaving: `bun tooling/explore/explore.ts apps/vault/v8/checks/expire.ts`.
//
// A handle is made to an item's field and a request is asked for (`handle`, `request`, the real ones over `world.ts`),
// each stopped at any step. After each interleaving: whatever is left to expire has the alarm set no later than it
// goes, and once the alarm goes, what was due is gone and the alarm is set for what's left.
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { ALICE, call, env, vault, world, type World } from "./world.ts";

const DEVICE = { kind: "person", user: ALICE, device: "d1", client: { name: "one-cli", web: false } };

function kept(): Promise<World> {
  const w = world();
  w.sql.run("insert into items (id, name, kind, hosts, access, changed) values ('k1', 'Key', 'password', '[]', '[\"commands\"]', 0)");
  w.sql.run("insert into fields (item, name, secret, sealed, length, sha256, position) values ('k1', 'token', 1, 's', 8, '00000000', 0)");
  return Promise.resolve(w);
}

const due = (w: World) =>
  (
    w.sql
      .query(
        "select min(next) as next from (select min(case when state = 'waiting' then at + 604800 else at + 2592000 end) as next from requests union all select min(case when value is not null then expires else at + 2592000 end) from handles)",
      )
      .get() as { next: number | null }
  ).next;

export const scenarios: Scenario<World>[] = [
  {
    name: "a handle and a request, and the alarm that lets them go",
    world: kept,
    requests: {
      handle: (w) => call(w, "handle", { item: "Key", field: "token" }, DEVICE),
      request: (w) => call(w, "request", { title: "GitHub token", fields: { token: {} } }, DEVICE),
    },
    crashes: 1,
    after: async (w, results) => {
      results.before = { due: due(w), alarm: w.alarm };
      if (w.alarm === null) return;
      clock.jump(w.alarm - Date.now() + 1000);
      const actor = new vault.Vault({ id: { name: ALICE }, storage: env(w).DB } as never, env(w) as never) as unknown as { alarm(): Promise<void> };
      await actor.alarm();
      results.after = { due: due(w), alarm: w.alarm, now: Date.now() };
    },
    always: ({ results }) => {
      const { due: next, alarm } = results.before;
      if (next !== null && (alarm === null || alarm > next * 1000)) return `something goes at ${next}, but the alarm is ${alarm}`;
      const after = results.after;
      if (after && after.due !== null && after.due * 1000 <= after.now) return "the alarm went, and what was due is still there";
      if (after && after.due !== null && (after.alarm === null || after.alarm > after.due * 1000)) return "after the alarm, what's left has none set";
      return null;
    },
  },
];
