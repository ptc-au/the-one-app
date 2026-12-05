// One Core's own tools: what they answer to the people of a network, and what they refuse (`rw core tools`). Not made
// from schemas: each is a call to one of the tools of `core/runtime/src/serve/tools.json`.
import type { Builder } from "../lib/generate.ts";

export function generate(b: Builder) {
  for (const as of ["owner", "alice"]) {
    b.add(as, "apps");
    b.add(as, "apps", { name: "gmail" });
    b.add(as, "apps", { name: "nothing-by-this-name" });
    b.add(as, "skills");
    b.add(as, "skills", { app: "gmail" });
    b.add(as, "skills", { name: "building-apps" });
    b.add(as, "skills", { name: "adding-apps" });
    b.add(as, "skills", { name: "solid-2.0" });
    b.add(as, "skills", { name: "solid-2.0", file: "CHEATSHEET.md" });
    b.add(as, "skills", { name: "solid-2.0", file: "nothing.md" });
    b.add(as, "skills", { name: "nothing" });
    b.add(as, "skills", { app: "nothing" });
    b.add(as, "skills", { file: "x.md" });
    b.add(as, "skills", { name: "gmail", app: "gmail" });
    b.add(as, "upload", { app: "gmail" });
    b.add(as, "upload", { app: "nothing" });
  }
  b.add("owner", "apps", { name: 1 });
  return b.corpus();
}
