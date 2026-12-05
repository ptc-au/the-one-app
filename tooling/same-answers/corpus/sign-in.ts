// Sign-In's corpus, played on one network for both builds, so it leaves what the network's edge keeps as it found it:
// who's in the network and how they see it, an invitation made and taken back, a name set to what it is, and what
// each person may not do (approve a code nobody shows, take out someone who isn't there, invite as someone who isn't
// an owner). Then calls made from the schemas of the tools that only read.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

const reads = ["everyone", "people", "pictures", "devices", "network", "domains", "waiting", "calling_device", "device_name"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  for (const as of users) {
    b.add(as, "sign-in_everyone");
    b.add(as, "sign-in_people");
    b.add(as, "sign-in_network");
    b.add(as, "sign-in_devices");
    b.add(as, "sign-in_calling_device");
  }
  b.add("owner", "sign-in_domains");
  b.add("owner", "sign-in_waiting");
  b.add("owner", "sign-in_pictures");
  b.add("owner", "sign-in_device_name", { device: "0".repeat(64) });

  b.add("alice", "sign-in_invite");
  b.add("bob", "sign-in_invite", { who: "users/alice" });
  b.add("owner", "sign-in_invite", { who: "users/owner" });
  b.add("owner", "sign-in_invite", { who: "users/nobody" });
  b.add("owner", "sign-in_cancel_invite", { id: "nothing" });
  b.add("owner", "sign-in_remove_person", { who: "users/nobody" });
  b.add("alice", "sign-in_remove_person", { who: "users/bob" });
  b.add("owner", "sign-in_remove_device", { device: "nothing" });
  b.add("owner", "sign-in_approve", { code: "AAAA-AAAA" });
  b.add("owner", "sign-in_deny", { code: "AAAA-AAAA" });
  b.add("owner", "sign-in_phone_code", { code: "AAAA-AAAA" });
  b.add("alice", "sign-in_set_domains", { domains: ["example.org"] });
  b.add("alice", "sign-in_set_network", { name: "Not mine" });
  b.add("owner", "sign-in_name", { called: "" });
  b.add("owner", "sign-in_revoke_grant", { id: "nothing" });
  b.add("owner", "sign-in_remove_passkey", { id: "nothing" });

  const read = tools.filter((tool) => reads.includes(tool.name.replace("sign-in_", "")));
  const counts = shares(weights, read.map((tool) => tool.name), 10, 1);
  fromSchemas(b, read, counts, users, () => undefined);
  return b.corpus();
}
