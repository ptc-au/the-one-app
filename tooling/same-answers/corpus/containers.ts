// Containers' corpus: no machine runs containers here, so what it can say is what a person with none is told: its
// lists, its machines, and the refusal each call makes for a container that isn't there or isn't asked for as the
// schema says, as each person (what each is called is theirs alone), then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "containers_list");
  b.add("alice", "containers_list");
  b.add("owner", "containers_machines");
  b.add("owner", "containers_images");
  b.add("bob", "containers_images");
  b.add("owner", "containers_create", { image: "docker.io/library/ubuntu:24.04", name: "scratch", description: "a first one" });
  b.add("alice", "containers_create", { image: "desktop", name: "Not A Name", description: "bad name" });
  b.add("owner", "containers_create", { image: "desktop", name: "browser" });
  for (const tool of ["start", "stop", "remove", "logs"]) b.add("owner", `containers_${tool}`, { container: "missing" });
  b.add("owner", "containers_exec", { container: "missing", command: "ls" });
  b.add("owner", "containers_exec", { container: "missing", command: "  " });
  b.add("owner", "containers_exec", { container: "missing", command: "ls", timeout: 9999 });
  b.add("owner", "containers_read_file", { container: "missing", path: "/etc/hostname" });
  b.add("owner", "containers_write_file", { container: "missing", path: "/tmp/a", text: "hi" });
  b.add("owner", "containers_write_file", { container: "missing", path: "/tmp/a" });
  b.add("owner", "containers_commit", { container: "missing", name: "saved" });
  b.add("owner", "containers_remove_image", { name: "saved" });
  b.add("owner", "containers_request", { container: "missing", port: 8080 });
  b.add("owner", "containers_screen", { container: "missing", action: "screenshot" });
  b.add("owner", "containers_screen", { container: "missing", action: "resize", width: 800, height: 600 });
  b.add("owner", "containers_screen", { container: "missing", action: "stream" });
  b.add("owner", "containers_stop_idle");
  b.add("alice", "containers_stop_idle");

  const counts = shares(weights, tools.map((tool) => tool.name), 25, 2);
  fromSchemas(b, tools, counts, users, (_tool, name) => (name === "container" ? "missing" : undefined));
  return b.corpus();
}
