// App Store's corpus: the Marketplace as the owner, alice and bob see it, each app's page and its details by the
// artifact the Marketplace gave, the same as screens, and artifacts that aren't there, then calls made from every
// tool's schema.
import { Builder, from, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const artifacts: unknown[] = ["network/apps/nothing"];
  const market = b.add("owner", "app-store_marketplace");
  const artifact = (n: number) => from(market, `structuredContent.apps.${n}.app`);
  for (const n of [0, 1, 2, 3]) artifacts.push(artifact(n));
  b.add("owner", "app-store_index");
  b.add("owner", "app-store_app", { app: artifact(0) });
  b.add("owner", "app-store_app", { app: artifact(1) });
  b.add("owner", "app-store_details", { app: artifact(0) });
  b.add("owner", "app-store_details", { app: artifact(2) });
  b.add("owner", "app-store_app_details", { app: artifact(1) });
  b.add("owner", "app-store_app_details", { app: artifact(3) });

  // What others see.
  const theirs = b.add("alice", "app-store_marketplace");
  b.add("alice", "app-store_app", { app: from(theirs, "structuredContent.apps.0.app") });
  b.add("alice", "app-store_details", { app: from(theirs, "structuredContent.apps.1.app") });
  b.add("alice", "app-store_index");
  b.add("bob", "app-store_marketplace");
  b.add("bob", "app-store_app", { app: artifact(0) });
  b.add("bob", "app-store_app_details", { app: artifact(0) });

  // Apps that aren't there, and inputs that are wrong.
  b.add("owner", "app-store_app", { app: "network/apps/nothing" });
  b.add("owner", "app-store_app", { app: "nothing" });
  b.add("owner", "app-store_app", { app: "" });
  b.add("owner", "app-store_app", {});
  b.add("owner", "app-store_app", { app: 5 });
  b.add("owner", "app-store_details", { app: "users/nobody/apps/nothing" });
  b.add("owner", "app-store_details", {});
  b.add("owner", "app-store_app_details", { app: "network/apps/nothing" });
  b.add("owner", "app-store_app_details", {});
  b.add("alice", "app-store_app", { app: "network/apps/nothing" });

  const counts = shares(weights, tools.map((tool) => tool.name), 30, 3);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "app") return b.chance(0.2) ? "network/apps/nothing" : b.pick(artifacts);
    return undefined;
  });
  return b.corpus();
}
