// Server Debug's corpus: what each person is told of an app's isolates, calls in flight and function traces (the
// network's owner alone may ask), then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "server-debug_processes", { app: "settings" });
  b.add("alice", "server-debug_processes", { app: "settings" });
  b.add("owner", "server-debug_processes", { app: "settings", sort: "cpu", top: 5 });
  b.add("owner", "server-debug_processes", { app: "missing" });
  b.add("owner", "server-debug_logs", { app: "settings", minutes: 1, lines: 5 });
  b.add("owner", "server-debug_logs", { app: "missing", lines: 5 });
  b.add("bob", "server-debug_logs", { app: "settings", minutes: 1 });
  b.add("owner", "server-debug_trace", { app: "settings", module: "server/index.ts", function: "nothing" });
  b.add("alice", "server-debug_trace", { app: "settings", module: "server/index.ts" });
  b.add("owner", "server-debug_processes", { app: "settings", extra: "ignored" });

  const counts = shares(weights, tools.map((tool) => tool.name), 12, 2);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
