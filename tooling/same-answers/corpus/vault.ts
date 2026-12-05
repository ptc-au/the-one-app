// The Vault's corpus: how ready it is and what's in it, as the owner and alice see it; a request an agent makes, the
// count it adds, and what an agent may not do with it (answer it, give access, use an item nobody let it); a field
// kept and removed; what an app's tools say to a person; the sign-in page asked of a state nobody began; and expire.
// Then calls made from every tool's schema.
import { Builder, from, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "vault_security");
  b.add("owner", "vault_list");
  b.add("owner", "vault_badge");

  // An agent asks, and what it can't give or do.
  const asked = b.add("owner", "vault_request", { title: "GitHub token", fields: { token: { secret: true } }, hosts: ["api.github.com"], why: "To read your repos" });
  b.add("owner", "vault_request", { title: "Signing", fields: { account: { secret: false, value: "ptcsigning" }, password: {} } });
  b.add("owner", "vault_request", { title: "Leaky", fields: { token: { secret: true, value: "nope" } } });
  b.add("owner", "vault_request", { title: "Empty", fields: {} });
  b.add("owner", "vault_request", { title: "For nothing", fields: { token: {} }, app: "nothing" });
  b.add("owner", "vault_request", { title: "Bad field", fields: { "a b": {} } });
  b.add("owner", "vault_badge");
  b.add("owner", "vault_list");
  b.add("owner", "vault_answer", { id: from(asked), decline: true });
  b.add("owner", "vault_answer", { id: "nothing" });

  // A field kept, and what's done with it.
  b.add("owner", "vault_set", { item: "Notes", field: "username", value: "andre", secret: false, hosts: ["example.com"] });
  b.add("owner", "vault_set", { item: "Notes", field: "username", value: "andre", secret: false });
  // A secret kept, given again as it is, replaced, refused where the item changed since, and added beside a field.
  b.add("owner", "vault_set", { item: "Token", field: "token", value: "abc123", hosts: ["api.example.com"] });
  b.add("owner", "vault_set", { item: "Token", field: "token", value: "abc123" });
  b.add("owner", "vault_set", { item: "Token", field: "token", value: "def456" });
  b.add("owner", "vault_set", { item: "Token", field: "token", value: "ghi789", if_unmodified_since: 1 });
  b.add("owner", "vault_set", { item: "Notes", field: "password", value: "hunter2" });
  b.add("owner", "vault_list");
  b.add("owner", "vault_access", { item: "Notes", who: "agents" });
  b.add("owner", "vault_access", { item: "Notes", who: "agents", on: false });
  b.add("owner", "vault_fetch", { item: "Notes", url: "https://example.com/" });
  b.add("owner", "vault_handle", { item: "Notes", field: "username" });
  b.add("owner", "vault_handle", {});
  b.add("owner", "vault_handle", { item: "Notes", field: "username", session: "s" });
  b.add("owner", "vault_remove_field", { item: "Notes", field: "nothing" });
  b.add("owner", "vault_remove_field", { item: "Notes", field: "username" });
  b.add("owner", "vault_names", { artifacts: [] });
  b.add("owner", "vault_names", { artifacts: ["users/owner/made/vault/nothing"] });

  // Nothing's there by these names.
  b.add("owner", "vault_fetch", { item: "nothing", url: "https://example.com/" });
  b.add("owner", "vault_access", { item: "nothing", who: "agents", on: false });
  b.add("owner", "vault_redeem", { handle: "nothing" });

  // What an app's code calls, asked by a person.
  b.add("owner", "vault_items");
  b.add("owner", "vault_state", { item: "Notes", state: "ready" });
  b.add("owner", "vault_sign_in", { service: { name: "X", authorize: "https://x.example/a", token: "https://x.example/t", scopes: [], hosts: ["x.example"], client: "X client" } });
  b.add("owner", "vault_sign_in_state", { state: "nothing" });
  b.add("owner", "vault_oauth_callback", { state: "nothing" });
  b.add("owner", "vault_expire");

  // What others see.
  b.add("alice", "vault_security");
  b.add("alice", "vault_list");
  b.add("alice", "vault_badge");
  b.add("bob", "vault_list");

  const counts = shares(weights, tools.map((tool) => tool.name), 10, 3);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
