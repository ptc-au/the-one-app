// Permissions' corpus: a group made and who's in it, sharing a note of alice's with bob and taking it back, who may
// reach it, a sharing link, the network's owners, and what each person may not do (share what isn't theirs, take the
// last owner off). Then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const note = "users/alice/made/notes/1";
  b.add("owner", "permissions_groups");
  b.add("alice", "permissions_group", { name: "The Smiths" });
  b.add("alice", "permissions_group", { name: "王家" });
  b.add("alice", "permissions_groups");
  b.add("alice", "permissions_members", { of: "groups/the-smiths" });
  b.add("alice", "permissions_share", { artifact: "groups/the-smiths", relation: "member", who: "users/bob" });
  b.add("bob", "permissions_groups");
  b.add("alice", "permissions_members", { of: "groups/the-smiths" });

  b.add("alice", "permissions_share", { artifact: note, relation: "viewer", who: "users/bob" });
  b.add("alice", "permissions_shared", { artifact: note });
  b.add("bob", "permissions_check", { artifact: note });
  b.add("bob", "permissions_check", { artifact: note, relation: "editor" });
  b.add("alice", "permissions_users", { artifact: note, relation: "viewer" });
  b.add("bob", "permissions_share", { artifact: note, relation: "editor", who: "users/bob" });
  b.add("bob", "permissions_share", { artifact: "users/owner/made/notes/1", relation: "viewer", who: "users/bob" });
  b.add("alice", "permissions_unshare", { artifact: note, relation: "viewer", who: "users/bob" });
  b.add("bob", "permissions_check", { artifact: note });
  b.add("alice", "permissions_link", { artifact: note });
  b.add("alice", "permissions_link", { artifact: note, relation: "editor" });

  b.add("owner", "permissions_users", { artifact: "network", relation: "owner" });
  b.add("owner", "permissions_members", { of: "network" });
  b.add("owner", "permissions_unshare", { artifact: "network", relation: "owner", who: "users/owner" });
  b.add("alice", "permissions_share", { artifact: "network", relation: "owner", who: "users/alice" });

  b.add("alice", "permissions_transfer", { artifact: note, to: "users/bob" });
  b.add("bob", "permissions_transfers");
  b.add("bob", "permissions_accept", { artifact: "users/alice/made/notes/9" });
  b.add("bob", "permissions_decline", { artifact: "users/alice/made/notes/9" });
  b.add("alice", "permissions_forget", { who: "users/bob" });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 3);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
