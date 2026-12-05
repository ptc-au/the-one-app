// What can expire in a Vault, and its alarm, in every interleaving: `bun tooling/explore/explore.ts apps/vault/v8/checks/expire.ts`.
//
// A handle is made to an item's field and a request is asked for (`handle`, `request`, on the runtime, `world.ts`),
// each stopped at any step. After each interleaving: whatever is left to expire has the alarm set no later than it
// goes, and once the alarm goes, what was due is gone and the alarm is set for what's left.
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { ALICE, rt, world, type World } from "./world.ts";

const DEVICE = { subject: ALICE, caller: { kind: "person", user: ALICE, device: "d1", client: { name: "one-cli", web: false } } };

const kept = () =>
  world(
    "insert into items (id, name, kind, hosts, access, changed) values ('k1', 'Key', 'password', '[]', '[\"commands\"]', 0)",
    "insert into fields (item, name, secret, sealed, length, sha256, position) values ('k1', 'token', 1, 's', 8, '00000000', 0)",
  );

const due = async () =>
  (
    await rt.sql<{ next: number | null }>(
      ALICE,
      "select min(next) as next from (select min(case when state = 'waiting' then at + 604800 else at + 2592000 end) as next from requests union all select min(case when value is not null then expires else at + 2592000 end) from handles)",
    )
  )[0].next;

export const scenarios: Scenario<World>[] = [
  {
    name: "a handle and a request, and the alarm that lets them go",
    world: kept,
    requests: {
      handle: () => rt.call("handle", { item: "Key", field: "token" }, DEVICE),
      request: () => rt.call("request", { title: "GitHub token", fields: { token: {} } }, DEVICE),
    },
    crashes: 1,
    after: async (_, results) => {
      const alarm = await rt.getAlarm(ALICE);
      results.before = { due: await due(), alarm };
      if (alarm === null) return;
      clock.jump(alarm - Date.now() + 1000);
      await rt.alarm(ALICE);
      results.after = { due: await due(), alarm: await rt.getAlarm(ALICE), now: Date.now() };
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
