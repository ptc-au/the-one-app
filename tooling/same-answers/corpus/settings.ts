// Settings' corpus: the sections and apps it lists as the owner and alice see them, one section and one app by what
// the lists gave, and the same as screens, the badge, and wake-ups of devices that aren't there, then calls made from
// every tool's schema.
import { Builder, from, fromSchemas, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const sections = b.add("owner", "settings_sections");
  const apps = b.add("owner", "settings_apps");
  const section = (n: number) => ({ app: from(sections, `structuredContent.sections.${n}.app`), section: from(sections, `structuredContent.sections.${n}.component`) });
  const appName = (n: number) => from(apps, `structuredContent.apps.${n}.name`);
  const appFor = (n: number) => from(apps, `structuredContent.apps.${n}.for`);

  b.add("owner", "settings_badge");
  b.add("owner", "settings_section", section(0));
  b.add("owner", "settings_section", section(1));
  b.add("owner", "settings_section", { app: from(sections, "structuredContent.sections.0.app") });
  b.add("owner", "settings_section", { app: "nothing" });
  b.add("owner", "settings_section", { app: "settings", section: "nothing" });
  b.add("owner", "settings_section", {});
  b.add("owner", "settings_app", { name: appName(0) });
  b.add("owner", "settings_app", { name: appName(1), for: appFor(1) });
  b.add("owner", "settings_app", { name: appName(1), for: "users/nobody" });
  b.add("owner", "settings_app", { name: "nothing" });
  b.add("owner", "settings_app", {});

  // The screens: the sidebar, a section and an app.
  b.add("owner", "settings_index");
  b.add("owner", "settings_app_section", section(0));
  b.add("owner", "settings_app_section", section(2));
  b.add("owner", "settings_app_section", { app: "nothing" });
  b.add("owner", "settings_apps_name", { name: appName(0) });
  b.add("owner", "settings_apps_name", { name: appName(2), for: appFor(2) });
  b.add("owner", "settings_apps_name", { name: "nothing" });

  // What others see.
  const theirs = b.add("alice", "settings_sections");
  b.add("alice", "settings_apps");
  b.add("alice", "settings_badge");
  b.add("alice", "settings_section", { app: from(theirs, "structuredContent.sections.0.app"), section: from(theirs, "structuredContent.sections.0.component") });
  b.add("alice", "settings_section", section(1));
  b.add("alice", "settings_app", { name: appName(0) });
  b.add("alice", "settings_index");
  b.add("alice", "settings_apps_name", { name: appName(0) });
  b.add("bob", "settings_sections");
  b.add("bob", "settings_apps");
  b.add("bob", "settings_badge");

  // Wake-ups of devices, which only their own people reach.
  b.add("owner", "settings_wake_ups", { device: "device_missing" });
  b.add("owner", "settings_wake_ups", {});
  b.add("alice", "settings_wake_ups", { device: "device_missing" });
  b.add("owner", "settings_switch_wake_ups", { device: "device_missing", off: true });
  b.add("owner", "settings_switch_wake_ups", { device: "device_missing", off: false });
  b.add("owner", "settings_switch_wake_ups", { device: "device_missing" });
  b.add("owner", "settings_switch_wake_ups", { off: true });
  b.add("alice", "settings_switch_wake_ups", { device: "device_missing", off: true });

  const counts = shares(weights, tools.map((tool) => tool.name), 40, 3);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "app") return b.chance(0.2) ? "nothing" : from(sections, `structuredContent.sections.${b.int(0, 3)}.app`);
    if (name === "section") return b.chance(0.5) ? skip : from(sections, `structuredContent.sections.${b.int(0, 3)}.component`);
    if (name === "name") return b.chance(0.2) ? "nothing" : appName(b.int(0, 3));
    if (name === "for") return skip;
    if (name === "device") return "device_missing";
    return undefined;
  });
  return b.corpus();
}
