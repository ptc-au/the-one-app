// Privacy's corpus: the sections the network's apps say of the data they keep, read as each person (a link to the
// network reads them without signing in on the real page), then calls made from the tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "privacy_sections");
  b.add("alice", "privacy_sections");
  b.add("bob", "privacy_sections");
  b.add("owner", "privacy_sections", { extra: "ignored" });
  b.add("owner", "privacy_sections", { nothing: null });
  b.add("owner", "privacy_sections");

  const counts = shares(weights, tools.map((tool) => tool.name), 10, 3);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
