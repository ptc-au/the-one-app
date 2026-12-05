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
    b.add(as, "search", { query: "gmail.search" });
    b.add(as, "search", { query: "tools.gmail.search" });
    b.add(as, "search", { query: "unread email", limit: 2 });
    b.add(as, "search", { query: "zzzzqx" });
    b.add(as, "search", { query: "privacy sections" });
    b.add(as, "search", { limit: 1 });
    b.add(as, "call", { calls: { path: "tools.privacy.sections" } });
    b.add(as, "call", { calls: [{ path: "privacy.sections" }, { path: "tools.nothing.here" }, { path: "tools.apps", input: { name: "gmail" } }] });
    b.add(as, "call", { calls: { path: "tools.nothing.here" } });
    b.add(as, "call", { calls: [] });
    b.add(as, "open", { name: "privacy" });
    b.add(as, "open", { name: "gmail" });
    b.add(as, "open", { name: "google-docs", denied: ["google-account"] });
    b.add(as, "open", { name: "google-docs" });
    b.add(as, "open", { name: "nothing-by-this-name" });
    b.add(as, "services");
    b.add(as, "install_service", { app: "gmail", service: "Gmail.Anything" });
    b.add(as, "uninstall_service", { app: "gmail", service: "Gmail.Anything" });
    b.add(as, "install_service", { app: "nothing-by-this-name", service: "X" });
    b.add(as, "add_server", { key: "not-a-key" });
    b.add(as, "remove_server", { key: "a".repeat(64) });
    b.add(as, "upload", { app: "gmail" });
    b.add(as, "upload", { app: "nothing" });
  }
  b.add("owner", "apps", { name: 1 });
  return b.corpus();
}
