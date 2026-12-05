// iPhone Simulator's corpus: no simulators runs here, so what it can say is what a person with none is told: its lists, its
// machines, and the refusal each call makes for a simulator that isn't there or isn't asked for as the schema says, as
// each person (what each is called is theirs alone), then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "iphone-simulator_list");
  b.add("alice", "iphone-simulator_list");
  b.add("owner", "iphone-simulator_machines");
  b.add("bob", "iphone-simulator_machines");
  b.add("owner", "iphone-simulator_simulator", { simulator: "missing" });
  b.add("owner", "iphone-simulator_create", { name: "pixel-1", description: "a first one" });
  b.add("alice", "iphone-simulator_create", { name: "Not A Name", description: "bad name" });
  b.add("owner", "iphone-simulator_create", { name: "pixel-1" });
  for (const tool of ["start", "stop", "remove", "screen"])
    b.add("owner", `iphone-simulator_${tool}`, tool === "screen" ? { simulator: "missing", action: "screenshot" } : { simulator: "missing" });
  b.add("owner", "iphone-simulator_open_url", { simulator: "missing", url: "https://example.com" });
  b.add("owner", "iphone-simulator_open_url", { simulator: "missing" });
  b.add("owner", "iphone-simulator_stop_idle");
  b.add("alice", "iphone-simulator_stop_idle");
  b.add("owner", "iphone-simulator_install", { simulator: "missing", url: "https://example.com/app.zip" });
  b.add("owner", "iphone-simulator_screen", { simulator: "missing", action: "click", x: 10, y: 20 });
  b.add("owner", "iphone-simulator_screen", { simulator: "missing", action: "stream" });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 2);
  fromSchemas(b, tools, counts, users, (_tool, name) => (name === "simulator" ? "missing" : undefined));
  return b.corpus();
}
