// Git Repos' corpus: each person makes, lists and reads repos (no pushes: a push is git's, which the wire check in
// `apps/git-repos/v8/checks/wire.ts` covers against real git), what they're refused of one that isn't theirs, and
// removing one, then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

const NOTES = "users/alice/made/git-repos/notes";

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "git-repos_list");
  b.add("alice", "git-repos_create", { name: "notes" });
  b.add("alice", "git-repos_create", { name: "notes" });
  b.add("alice", "git-repos_create", { name: "Not A Name" });
  b.add("owner", "git-repos_create", { name: "plans" });
  b.add("alice", "git-repos_list");
  b.add("bob", "git-repos_list");
  b.add("owner", "git-repos_list");
  b.add("alice", "git-repos_repo", { owner: "alice", name: "notes" });
  b.add("bob", "git-repos_repo", { owner: "alice", name: "notes" });
  b.add("alice", "git-repos_branches", { repo: NOTES });
  b.add("alice", "git-repos_tree", { repo: NOTES });
  b.add("alice", "git-repos_tree", { repo: NOTES, ref: "nope" });
  b.add("alice", "git-repos_file", { repo: NOTES, path: "README.md" });
  b.add("alice", "git-repos_log", { repo: NOTES });
  b.add("alice", "git-repos_commit", { repo: NOTES, sha: "abc1234" });
  b.add("alice", "git-repos_pull_requests", { repo: NOTES });
  b.add("alice", "git-repos_merge", { repo: NOTES, pull_request: "none" });
  b.add("alice", "git-repos_close", { repo: NOTES, pull_request: "none" });
  b.add("bob", "git-repos_remove", { repo: NOTES });
  b.add("alice", "git-repos_remove", { repo: NOTES });
  b.add("alice", "git-repos_list");
  b.add("alice", "git-repos_remove", { repo: NOTES });
  b.add("alice", "git-repos_branches", { repo: "users/alice/made/git-repos/missing" });

  const counts = shares(weights, tools.map((tool) => tool.name), 25, 2);
  fromSchemas(b, tools, counts, users, (_tool, name) => (name === "repo" ? NOTES : undefined));
  return b.corpus();
}
