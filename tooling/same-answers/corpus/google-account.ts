// Google Account's corpus, against the emulated Google a local network has (`tooling/network google`), where owner, alice
// and bob are each signed in: what its tools answer each of them, a sign-in's link with and without an account, and the
// refusals for what only an app's code or the Vault may call, then calls made from every tool's schema.
import { Builder, fromSchemas, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  for (const user of users) {
    b.add(user, "google-account_apps");
    b.add(user, "google-account_accounts");
    b.add(user, "google-account_sign_in");
    b.add(user, "google-account_sign_in", { account: `${user}@example.com` });
    b.add(user, "google-account_oauth_client");
    b.add(user, "google-account_request", { url: "https://openidconnect.googleapis.com/v1/userinfo" });
  }
  b.add("owner", "google-account_sign_in", { account: "" });
  b.add("owner", "google-account_sign_in", { account: 5 });
  b.add("owner", "google-account_request", {});
  b.add("owner", "google-account_request", { url: "https://example.com/", account: "nobody@example.com" });
  b.add("owner", "google-account_request", { url: "https://gmail.googleapis.com/gmail/v1/users/me/profile", json: { a: 1 }, body: "x" });
  b.add("owner", "google-account_accounts", { account: "owner@example.com" });

  const counts = shares(weights, tools.map((tool) => tool.name), 12, 4);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "account") return b.chance(0.7) ? skip : b.pick(["owner@example.com", "alice@example.com", "nobody@example.com"]);
    if (name === "url") return b.pick(["https://gmail.googleapis.com/gmail/v1/users/me/profile", "https://example.com/", "not a url"]);
    return undefined;
  });
  return b.corpus();
}
