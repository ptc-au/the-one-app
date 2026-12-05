// Inspector's corpus: no device of anyone's is online here, so what it can say is what a person with none is told,
// for each tool, and the refusal each makes for what isn't asked for as the schema says, then calls made from every
// tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "inspector_windows");
  b.add("alice", "inspector_windows");
  b.add("owner", "inspector_tree", { window: "missing" });
  b.add("owner", "inspector_snap", { window: "missing" });
  b.add("owner", "inspector_tap", { window: "missing", selector: "button" });
  b.add("owner", "inspector_clock", { window: "missing", pause: true });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 2);
  fromSchemas(b, tools, counts, users, (_tool, name) => (name === "window" ? "missing" : undefined));
  return b.corpus();
}
