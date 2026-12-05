// Agent Skills' corpus: a device reading the network's skills, then again with the hash it has (nothing has changed) and
// with a hash that isn't the network's, as the owner, alice and bob, then calls made from the tool's schema.
import { Builder, from, fromSchemas, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const first = b.add("owner", "agent-skills_files");
  b.add("owner", "agent-skills_files", { have: from(first, "structuredContent.hash") });
  b.add("owner", "agent-skills_files", { have: "not the hash of anything" });
  b.add("owner", "agent-skills_files", { have: "" });
  b.add("owner", "agent-skills_files", { have: 7 });
  const second = b.add("alice", "agent-skills_files");
  b.add("alice", "agent-skills_files", { have: from(second, "structuredContent.hash") });
  b.add("alice", "agent-skills_files", { have: from(first, "structuredContent.hash") });
  b.add("bob", "agent-skills_files");
  b.add("owner", "agent-skills_files", { have: from(first, "structuredContent.hash") });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 3);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "have") return b.pick([skip, "stale", from(first, "structuredContent.hash"), from(second, "structuredContent.hash")]);
    return undefined;
  });
  return b.corpus();
}
