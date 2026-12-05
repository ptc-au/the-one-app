// Encryption's corpus, on a network where nobody has made their key yet: what each person's key and the network's
// standing say, a reencrypt and a check of nothing, and what's refused (a device handed a key nobody has, a device
// asking or taken off that isn't one, what only the sign-in page stores). Then calls made from the schemas of the tools
// that only read.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

const NOBODY = "0".repeat(64);

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  for (const as of users) {
    b.add(as, "encryption_key");
    b.add(as, "encryption_key", { device: NOBODY });
    b.add(as, "encryption_reencrypt");
    b.add(as, "encryption_check");
  }
  b.add("owner", "encryption_hand_over", { device: NOBODY, name: "Nobody's" });
  b.add("owner", "encryption_ask", { device: NOBODY, name: "Nobody's", x_wing: "nope" });
  b.add("owner", "encryption_ask", {});
  b.add("owner", "encryption_revoke", { device: NOBODY });
  b.add("alice", "encryption_revoke", { device: NOBODY });
  b.add("owner", "encryption_store", {});

  const read = tools.filter((tool) => ["encryption_key"].includes(tool.name));
  const counts = shares(weights, read.map((tool) => tool.name), 6, 1);
  fromSchemas(b, read, counts, users, () => undefined);
  return b.corpus();
}
