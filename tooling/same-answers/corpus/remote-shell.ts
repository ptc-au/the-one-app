// Remote Shell's corpus: no device of anyone's is online here, so what it can say is what a person with none is told,
// and the refusal each call makes for what isn't asked for as the schema says, as each person, then calls made from
// every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "remote-shell_run", { command: "echo hi" });
  b.add("alice", "remote-shell_run", { command: "echo hi", device: "nope" });
  b.add("owner", "remote-shell_run", { command: "echo hi", timeout: 99999 });
  b.add("owner", "remote-shell_run", { command: "echo $T", secrets: { T: "not-a-handle" } });
  b.add("owner", "remote-shell_copy", { from: "a:/tmp/x", to: "b:/tmp/y" });
  b.add("owner", "remote-shell_copy", { from: "/tmp/x", to: "b:/tmp/y" });
  b.add("owner", "remote-shell_download", { path: "~/shot.png" });
  b.add("owner", "remote-shell_upload", { file: "uploads/0123456789abcdef0123456789abcdef", path: "/tmp/a" });
  b.add("owner", "remote-shell_upload", { file: "/etc/passwd", path: "/tmp/a" });
  b.add("owner", "remote-shell_upload", { file: "uploads/0123456789abcdef0123456789abcdef", path: "/tmp/" });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 2);
  fromSchemas(b, tools, counts, users, (_tool, name) => (name === "file" ? "uploads/0123456789abcdef0123456789abcdef" : undefined));
  return b.corpus();
}
