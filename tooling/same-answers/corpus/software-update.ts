// Software Update's corpus: the devices that get dev builds and the network's installers as the owner and alice see
// them, switching a device's dev builds off and on, the public TestFlight link, the oldest build, installers that aren't there and
// publishing one that never arrived, then calls made from every tool's schema. (Nothing is published or downloaded.)
import { Builder, from, fromSchemas, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];
const LINK = "https://testflight.apple.com/join/abc123";
const PLATFORMS = ["mac", "mac-intel", "windows", "windows-program", "linux", "android"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const devices = b.add("owner", "software-update_dev_builds");
  const device = (n: number) => from(devices, `structuredContent.devices.${n}.id`);
  const installers = b.add("owner", "software-update_installers");
  const named = (n: number) => from(installers, `structuredContent.installers.${n}.name`);

  b.add("owner", "software-update_widget");
  b.add("owner", "software-update_widget", { size: "4x4" });
  b.add("owner", "software-update_installer", { name: named(0) });
  b.add("owner", "software-update_installer", { name: named(1) });
  b.add("owner", "software-update_installer", { name: "nothing.dmg" });
  b.add("owner", "software-update_installer", { name: "" });
  b.add("owner", "software-update_installer", {});

  // Dev builds.
  b.add("owner", "software-update_set_dev_build", { device: device(0), on: false });
  b.add("owner", "software-update_dev_builds");
  b.add("owner", "software-update_widget");
  b.add("owner", "software-update_set_dev_build", { device: device(0), on: true });
  b.add("owner", "software-update_set_dev_build", { device: device(0), on: true });
  b.add("owner", "software-update_set_dev_build", { device: device(1), on: false });
  b.add("owner", "software-update_set_dev_build", { device: device(1), on: true });
  b.add("owner", "software-update_set_dev_build", { device: "device_missing", on: false });
  b.add("owner", "software-update_set_dev_build", { device: device(0) });
  b.add("owner", "software-update_set_dev_build", { on: true });
  b.add("owner", "software-update_set_dev_build", { device: device(0), on: "yes" });
  b.add("alice", "software-update_dev_builds");
  b.add("alice", "software-update_widget");
  b.add("alice", "software-update_set_dev_build", { device: device(0), on: true });
  b.add("bob", "software-update_dev_builds");

  // The TestFlight link.
  b.add("owner", "software-update_set_testflight_link", { link: LINK });
  b.add("owner", "software-update_installers");
  b.add("owner", "software-update_set_testflight_link", { link: null });
  b.add("owner", "software-update_installers");
  b.add("owner", "software-update_set_testflight_link", { link: "https://example.com/join/abc123" });
  b.add("owner", "software-update_set_testflight_link", { link: "" });
  b.add("owner", "software-update_set_testflight_link", {});
  b.add("owner", "software-update_set_testflight_link", { link: 5 });
  b.add("alice", "software-update_set_testflight_link", { link: LINK });
  b.add("alice", "software-update_installers");
  b.add("bob", "software-update_installers");

  // The oldest build, which the edge reads where it's kept: a build as `one builds` names it, a malformed one, and none.
  b.add("owner", "software-update_set_oldest_build", { build: "0.49.0+6900" });
  b.add("owner", "software-update_set_oldest_build", { build: "0.52.86+7447.c5340ea3af3b" });
  b.add("owner", "software-update_set_oldest_build", { build: null });
  b.add("owner", "software-update_set_oldest_build", { build: null });
  b.add("owner", "software-update_set_oldest_build", { build: "dev" });
  b.add("owner", "software-update_set_oldest_build", { build: "" });
  b.add("owner", "software-update_set_oldest_build", { build: 5 });
  b.add("owner", "software-update_set_oldest_build", {});
  b.add("alice", "software-update_set_oldest_build", { build: "0.49.0+6900" });
  b.add("owner", "software-update_set_oldest_build", { build: null });

  // Publishing, which needs the file sent first, and so is refused here.
  b.add("owner", "software-update_publish_installer", { platform: "linux", name: "The App.AppImage", build: "dev", file: "uploads/nothing" });
  b.add("owner", "software-update_publish_installer", { platform: "linux", name: "folder/The App.AppImage", build: "dev", file: "uploads/nothing" });
  b.add("owner", "software-update_publish_installer", { platform: "linux", name: " padded ", build: "dev", file: "uploads/nothing", sha256: "00" });
  b.add("owner", "software-update_publish_installer", { platform: "amiga", name: "x", build: "dev", file: "uploads/nothing" });
  b.add("owner", "software-update_publish_installer", { platform: "linux", name: "x", build: "dev" });
  b.add("owner", "software-update_publish_installer", {});
  b.add("alice", "software-update_publish_installer", { platform: "mac", name: "x.dmg", build: "dev", file: "uploads/nothing" });
  b.add("owner", "software-update_installers");

  const counts = shares(weights, tools.map((tool) => tool.name), 40, 3);
  fromSchemas(b, tools, counts, users, (tool, name) => {
    if (name === "device") return b.chance(0.2) ? "device_missing" : device(b.int(0, 1));
    if (name === "name" && tool === "software-update_installer") return b.chance(0.3) ? "nothing.dmg" : named(b.int(0, 1));
    if (name === "link") return b.pick([LINK, null, "https://example.com/x"]);
    if (name === "platform") return b.pick(PLATFORMS);
    if (name === "file") return "uploads/nothing";
    if (name === "sha256") return skip;
    if (name === "size") return skip;
    return undefined;
  });
  return b.corpus();
}
