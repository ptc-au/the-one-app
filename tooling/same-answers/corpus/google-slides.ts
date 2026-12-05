// Google Slides' corpus, against the emulated Google a local network has: Slides only reads, and the emulated Google has
// no presentations (none can be made through Drive here), so it's the errors for presentations that aren't there and
// inputs that are wrong, as the owner, alice and bob, then calls made from the tool's schema.
import { Builder, fromSchemas, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "google-slides_read", { presentationId: "pres_missing" });
  b.add("owner", "google-slides_read", { presentationId: "https://docs.google.com/presentation/d/pres_missing/edit" });
  b.add("owner", "google-slides_read", { presentationId: "pres_missing", account: "owner@example.com" });
  b.add("owner", "google-slides_read", { presentationId: "pres_missing", account: "nobody@example.com" });
  b.add("owner", "google-slides_read", { presentationId: "" });
  b.add("owner", "google-slides_read", { presentationId: "not an id!" });
  b.add("owner", "google-slides_read", { presentationId: "https://example.com/not/a/presentation" });
  b.add("owner", "google-slides_read", { presentationId: 5 });
  b.add("owner", "google-slides_read", {});
  b.add("alice", "google-slides_read", { presentationId: "pres_missing" });
  b.add("alice", "google-slides_read", {});
  b.add("bob", "google-slides_read", { presentationId: "pres_missing", account: "alice@example.com" });

  const counts = shares(weights, tools.map((tool) => tool.name), 20, 6);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "presentationId") return b.pick(["pres_missing", "pres_other", "https://docs.google.com/presentation/d/pres_missing/edit"]);
    if (name === "account") return b.chance(0.8) ? skip : b.pick(["owner@example.com", "alice@example.com", "nobody@example.com"]);
    return undefined;
  });
  return b.corpus();
}
