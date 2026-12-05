// Home Screen's corpus: each person's pages and App Library, putting an app on a page, arranging pages, taking an app
// off, putting groups in an order and the once-only tips, as the owner (who also arranges the network's) and alice and
// bob (who arrange only their own), then calls made from every tool's schema.
import { Builder, from, fromSchemas, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];
const TIPS = ["connect-ai", "get-app", "pull-home", "shortcut", "vault", "vault-unlock", "welcome"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const apps: unknown[] = ["nothing/client/index.html", "nothing"];

  b.add("owner", "home-screen_pages");
  const library = b.add("owner", "home-screen_library");
  const entry = (n: number) => from(library, `structuredContent.library.0.entrypoints.${n}.entrypoint`);
  const named = (n: number) => from(library, `structuredContent.library.0.entrypoints.${n}.name`);
  for (const n of [0, 1, 2]) apps.push(entry(n));
  b.add("owner", "home-screen_index");
  b.add("owner", "home-screen_tips");
  b.add("alice", "home-screen_pages");
  b.add("alice", "home-screen_library");
  b.add("bob", "home-screen_pages");

  // Putting apps on pages and taking them off.
  b.add("owner", "home-screen_add", { entrypoint: entry(0) });
  b.add("owner", "home-screen_add", { entrypoint: entry(0) });
  b.add("owner", "home-screen_add", { entrypoint: entry(1) });
  b.add("owner", "home-screen_add", { entrypoint: named(2) });
  b.add("owner", "home-screen_pages");
  b.add("owner", "home-screen_remove", { entrypoint: entry(1) });
  b.add("owner", "home-screen_remove", { entrypoint: entry(1) });
  b.add("owner", "home-screen_pages");
  b.add("owner", "home-screen_add", { entrypoint: "nothing/client/index.html" });
  b.add("owner", "home-screen_add", { entrypoint: "nothing" });
  b.add("owner", "home-screen_add", { entrypoint: "" });
  b.add("owner", "home-screen_add", {});
  b.add("owner", "home-screen_remove", { entrypoint: "nothing" });
  b.add("owner", "home-screen_remove", {});
  b.add("alice", "home-screen_add", { entrypoint: entry(0) });
  b.add("alice", "home-screen_add", { entrypoint: entry(2) });
  b.add("alice", "home-screen_pages");
  b.add("alice", "home-screen_remove", { entrypoint: entry(2) });
  b.add("owner", "home-screen_pages");
  b.add("bob", "home-screen_add", { entrypoint: entry(1) });
  b.add("bob", "home-screen_remove", { entrypoint: entry(1) });

  // Arranging.
  b.add("owner", "home-screen_arrange", { pages: [{ items: [{ entrypoint: entry(0) }, { entrypoint: entry(1) }] }, { items: [{ entrypoint: entry(2) }], hidden: true }] });
  b.add("owner", "home-screen_pages");
  b.add("owner", "home-screen_arrange", { items: [{ entrypoint: entry(2) }, { entrypoint: entry(0) }] });
  b.add("owner", "home-screen_arrange", { pages: [{ items: [{ entrypoint: "nothing/client/index.html" }, { entrypoint: entry(1) }] }] });
  b.add("owner", "home-screen_arrange", { pages: [{ items: [{ widget: "nothing/glance", size: "2x2" }] }] });
  b.add("owner", "home-screen_arrange", { pages: [] });
  b.add("owner", "home-screen_arrange", {});
  b.add("owner", "home-screen_pages");
  b.add("alice", "home-screen_arrange", { items: [{ entrypoint: entry(1) }, { entrypoint: entry(0) }] });
  b.add("alice", "home-screen_pages");
  b.add("bob", "home-screen_arrange", { pages: [{ items: [{ entrypoint: entry(0) }] }] });
  b.add("owner", "home-screen_arrange", { items: [{ entrypoint: entry(0) }, { entrypoint: entry(1) }] });

  // The network's own, which only its owner arranges.
  b.add("owner", "home-screen_pages", {}, "network");
  b.add("alice", "home-screen_pages", {}, "network");
  b.add("owner", "home-screen_add", { entrypoint: entry(0) }, "network");
  b.add("owner", "home-screen_arrange", { items: [{ entrypoint: entry(0) }] }, "network");
  b.add("alice", "home-screen_add", { entrypoint: entry(1) }, "network");
  b.add("alice", "home-screen_arrange", { items: [{ entrypoint: entry(1) }] }, "network");
  b.add("alice", "home-screen_remove", { entrypoint: entry(0) }, "network");
  b.add("owner", "home-screen_remove", { entrypoint: entry(0) }, "network");
  b.add("bob", "home-screen_library", {}, "network");
  b.add("owner", "home-screen_pages", {}, "network");

  // Group order and tips.
  b.add("owner", "home-screen_reorder", { order: ["groups/family", "groups/work"] });
  b.add("owner", "home-screen_pages");
  b.add("owner", "home-screen_reorder", { order: ["groups/work", "groups/work"] });
  b.add("owner", "home-screen_reorder", { order: [] });
  b.add("owner", "home-screen_reorder", {});
  b.add("owner", "home-screen_reorder", {}, "network");
  b.add("alice", "home-screen_reorder", { order: ["groups/family"] });
  b.add("owner", "home-screen_tip", { name: "welcome", seen: true });
  b.add("owner", "home-screen_tip", { name: "vault", seen: true });
  b.add("owner", "home-screen_tips");
  b.add("owner", "home-screen_tip", { name: "welcome", seen: false });
  b.add("owner", "home-screen_tips");
  b.add("owner", "home-screen_tip", { name: "not a tip", seen: true });
  b.add("owner", "home-screen_tip", { name: "welcome" });
  b.add("alice", "home-screen_tips");
  b.add("alice", "home-screen_tip", { name: "get-app", seen: true });
  b.add("alice", "home-screen_tips");
  b.add("bob", "home-screen_tips");
  b.add("owner", "home-screen_tips");

  const counts = shares(weights, tools.map((tool) => tool.name), 60, 4);
  const item = () => (b.chance(0.2) ? { widget: "nothing/glance", size: b.pick(["2x2", "4x2", "4x4"]) } : { entrypoint: b.chance(0.2) ? "nothing/client/index.html" : b.pick(apps) });
  fromSchemas(b, tools, counts, users, (tool, name) => {
    if (name === "entrypoint") return b.pick(apps);
    if (name === "order") return b.pick([["groups/family"], ["groups/work", "groups/family"], []]);
    if (name === "name") return b.pick(TIPS);
    if (name === "seen" && tool === "home-screen_tip") return b.chance(0.7);
    if (name === "pages") return Array.from({ length: b.int(0, 2) }, () => ({ items: Array.from({ length: b.int(1, 3) }, item), ...(b.chance(0.3) ? { hidden: true } : {}) }));
    if (name === "items") return Array.from({ length: b.int(0, 3) }, item);
    if (name === "size") return skip;
    return undefined;
  });
  return b.corpus();
}
