// Two calls replacing one field "if unmodified since" the same time, in every interleaving:
// `bun tooling/explore/explore.ts apps/vault/v8/checks/replace.ts`.
//
// Each reads the item, then awaits the seal and more while the other may write it (`set`, on the runtime). After each
// interleaving: at most one replaced it, as the second sees the first's change (49d86afb8).
import type { Scenario } from "../../../../tooling/explore/explore.ts";
import { ALICE, rt, world, type World } from "./world.ts";
const ME = { subject: ALICE, caller: { kind: "person", user: ALICE, device: "d1", client: { name: "one-cli", web: false } } };
const set = (value: string) => () =>
  rt.call("set", { item: "Key", field: "token", value, if_unmodified_since: 0 }, ME).then((r) => ({ ok: r }), (e) => ({ refused: e.message }));
export const scenarios: Scenario<World>[] = [{
  name: "two calls replace one field if unmodified since 0",
  world: () => world(
    "insert into items (id, name, kind, hosts, access, changed) values ('k1', 'Key', 'password', '[]', '[\"commands\"]', 0)",
    "insert into fields (item, name, secret, sealed, length, sha256, position) values ('k1', 'token', 1, 's', 8, '00000000', 0)"),
  requests: { a: set("a"), b: set("b") },
  always: ({ results }) => (results.a?.ok && results.b?.ok ? "both replaced it: " + JSON.stringify(results) : null),
}];
