// GitHub Sync's corpus: no GitHub App is connected in a test network, so what each person can say is what they're told
// of it: which repos sync (none), what connecting or creating needs, and the refusal of a sync for a repo that isn't
// there, then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "github-sync_repos");
  b.add("alice", "github-sync_repos");
  b.add("owner", "github-sync_connect", { code: "not-a-code" });
  b.add("alice", "github-sync_connect", { code: "not-a-code" });
  b.add("owner", "github-sync_create", { name: "notes" });
  b.add("owner", "github-sync_create", { name: "Not A Name" });
  b.add("alice", "github-sync_create", { name: "notes" });
  b.add("owner", "github-sync_sync", {});
  b.add("alice", "github-sync_sync", {});
  b.add("owner", "github-sync_repos", { extra: "ignored" });

  const counts = shares(weights, tools.map((tool) => tool.name), 12, 2);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
