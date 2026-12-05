// Notifications' corpus: each person's inbox as others send to it, read, cleared and muted, a device registered and
// removed, and the refusals of what isn't theirs, then calls made from every tool's schema.
import { Builder, fromSchemas, shares } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  b.add("owner", "notifications_inbox");
  b.add("alice", "notifications_inbox");
  b.add("owner", "notifications_apps");
  b.add("owner", "notifications_devices");
  b.add("owner", "notifications_send", { title: "Backup finished", text: "Your network was backed up." });
  b.add("owner", "notifications_send", { title: "Second", text: "Another one" });
  b.add("owner", "notifications_send", { title: "" });
  b.add("alice", "notifications_send", { title: "Hello from alice" });
  b.add("owner", "notifications_inbox");
  b.add("alice", "notifications_inbox");
  b.add("owner", "notifications_inbox", { before: 2 });
  b.add("owner", "notifications_inbox", { after: 1 });
  b.add("owner", "notifications_read", { id: 1 });
  b.add("owner", "notifications_read", { id: 999 });
  b.add("alice", "notifications_read", { id: 1 });
  b.add("owner", "notifications_read");
  b.add("owner", "notifications_apps");
  b.add("owner", "notifications_allow", { app: "backups", allow: false });
  b.add("owner", "notifications_allow", { app: "backups", allow: true });
  b.add("owner", "notifications_clear", { id: 2 });
  b.add("alice", "notifications_clear", { id: 1 });
  b.add("owner", "notifications_inbox");
  b.add("owner", "notifications_clear");
  b.add("owner", "notifications_inbox");
  b.add("owner", "notifications_register", { token: "not-a-token", via: "apns", name: "A phone", key: "AAAA", device: "devices/a-phone" });
  b.add("owner", "notifications_unregister", { token: "not-a-token" });
  b.add("owner", "notifications_devices");

  const counts = shares(weights, tools.map((tool) => tool.name), 25, 2);
  fromSchemas(b, tools, counts, users, () => undefined);
  return b.corpus();
}
