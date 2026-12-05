// Android Emulator's corpus: no emulators runs here, so what it can say is what a person with none is told: its lists, its
// machines, and the refusal each call makes for a emulator that isn't there or isn't asked for as the schema says, as
// each person (what each is called is theirs alone), then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "android-emulator_list");
  b.add("alice", "android-emulator_list");
  b.add("owner", "android-emulator_machines");
  b.add("bob", "android-emulator_machines");
  b.add("owner", "android-emulator_emulator", { emulator: "missing" });
  b.add("owner", "android-emulator_create", { name: "pixel-1", description: "a first one" });
  b.add("alice", "android-emulator_create", { name: "Not A Name", description: "bad name" });
  b.add("owner", "android-emulator_create", { name: "pixel-1" });
  for (const tool of ["start", "stop", "remove", "screen"])
    b.add("owner", `android-emulator_${tool}`, tool === "screen" ? { emulator: "missing", action: "screenshot" } : { emulator: "missing" });
  b.add("owner", "android-emulator_open_url", { emulator: "missing", url: "https://example.com" });
  b.add("owner", "android-emulator_open_url", { emulator: "missing" });
  b.add("owner", "android-emulator_stop_idle");
  b.add("alice", "android-emulator_stop_idle");
  b.add("owner", "android-emulator_install", { emulator: "missing", url: "https://example.com/app.apk" });
  b.add("owner", "android-emulator_shell", { emulator: "missing", command: "pm list packages" });
  b.add("owner", "android-emulator_shell", { emulator: "missing", command: "ls", timeout: 9999 });
  b.add("owner", "android-emulator_screen", { emulator: "missing", action: "click", x: 10, y: 20 });
  b.add("owner", "android-emulator_screen", { emulator: "missing", action: "stream" });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 2);
  fromSchemas(b, tools, counts, users, (_tool, name) => (name === "emulator" ? "missing" : undefined));
  return b.corpus();
}
