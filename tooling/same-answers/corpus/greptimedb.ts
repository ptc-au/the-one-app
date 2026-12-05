// GreptimeDB's corpus: its alert rules and judge set, listed, changed and removed as each person, what telemetry
// records and SQL says where no GreptimeDB runs in a test network, then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "greptimedb_alert_rules");
  b.add("alice", "greptimedb_alert_rules");
  b.add("owner", "greptimedb_alert_judge");
  b.add("owner", "greptimedb_set_alert_rule", { name: "errors", sql: "select 1 as value", description: "Errors showing", for: 60, keep_firing_for: 120 });
  b.add("owner", "greptimedb_set_alert_rule", { name: "bad name!", sql: "select 1 as value", description: "bad" });
  b.add("alice", "greptimedb_set_alert_rule", { name: "mine", sql: "select 1 as value", description: "mine" });
  b.add("owner", "greptimedb_alert_rules");
  b.add("owner", "greptimedb_set_alert_judge", { model: "missing-model" });
  b.add("owner", "greptimedb_alert_judge");
  b.add("owner", "greptimedb_alert_candidates");
  b.add("owner", "greptimedb_evaluate", {});
  b.add("alice", "greptimedb_evaluate", {});
  b.add("owner", "greptimedb_sql", { sql: "select 1" });
  b.add("alice", "greptimedb_sql", { sql: "select 1" });
  b.add("owner", "greptimedb_remove_alert_rule", { name: "errors" });
  b.add("owner", "greptimedb_remove_alert_rule", { name: "errors" });
  b.add("owner", "greptimedb_alert_rules");

  const counts = shares(weights, tools.map((tool) => tool.name), 25, 2);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
