// Software Update: network-wide dev-build opt-out per device, the network's installers (metadata in `env.DB`, files
// in `env.BLOBS`), its public TestFlight link, and the Dev Builds Home Screen widget.
import { defineApp, mutation, query, RefusedError, type Env } from "one";

const PLATFORMS = ["mac", "mac-intel", "windows", "windows-program", "linux", "android"] as const;
const devicesSchema = {
  type: "object",
  required: ["devices"],
  properties: {
    devices: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "name", "on", "connected"],
        properties: {
          id: { type: "string", description: "What set_dev_build takes, as Sign-In's `devices` lists it" },
          name: { type: "string" },
          on: { type: "boolean", description: "Whether it gets dev builds" },
          connected: { type: "boolean" },
          last_seen: { type: "integer", description: "When it was last connected, in milliseconds since 1970" },
        },
      },
    },
  },
} as const;
const installerSchema = {
  type: "object",
  required: ["platform", "name", "build", "size"],
  properties: {
    platform: { type: "string", enum: PLATFORMS },
    name: { type: "string", description: "Its file's name, as it's downloaded" },
    build: { type: "string", description: "The build of the network's app it installs" },
    size: { type: "integer", description: "In bytes" },
    sha256: { type: "string", description: "Its SHA-256, in hex, where its publisher said it" },
  },
} as const;
const testflightSchema = {
  type: ["string", "null"],
  description: "The network's public TestFlight link, or null where its app is for its internal testers only",
} as const;

type InstallerRow = { readonly platform: string; readonly name: string; readonly build: string; readonly file: string; readonly size: number; readonly sha256: string | null };
type SignInDevice = { readonly id: string; readonly name: string; readonly kind?: string; readonly connected?: boolean; readonly last_seen?: string };

const showInstaller = (r: InstallerRow) => ({ platform: r.platform, name: r.name, build: r.build, size: r.size, ...(r.sha256 ? { sha256: r.sha256 } : {}) });
const readInstallers = (env: Env<"DB">) =>
  env.DB.sql.exec<InstallerRow>("select platform, name, build, file, size, sha256 from installers order by platform").toArray().map(showInstaller);
const readTestflight = (env: Env<"DB">) =>
  env.DB.sql.exec<{ value: string }>("select value from kv where key = 'testflight'").toArray()[0]?.value ?? null;

async function appDevices(env: Env<"APPS" | "NETWORK">): Promise<SignInDevice[]> {
  const [servers, signIn] = await Promise.all([
    env.NETWORK.servers(),
    env.APPS.call<{ devices?: readonly SignInDevice[] }>("sign-in", "devices", {}),
  ]);
  const serverIds = new Set(servers.flatMap((s) => (s.device ? [s.device] : [])));
  return (signIn?.devices ?? [])
    .filter((d) => d.kind === "app" && !serverIds.has(d.id))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

async function listDevBuilds(env: Env<"DB" | "APPS" | "NETWORK">) {
  const off = new Set(env.DB.sql.exec<{ device: string }>("select device from dev_builds_off").toArray().map((r) => r.device));
  return {
    devices: (await appDevices(env)).map((d) => {
      const ms = d.last_seen ? Date.parse(d.last_seen) : NaN;
      return { id: d.id, name: d.name, on: !off.has(d.id), connected: d.connected === true, ...(Number.isFinite(ms) ? { last_seen: ms } : {}) };
    }),
  };
}

function ago(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export const dev_builds = query({
  description:
    "Lists your devices (Sign-In's), each with whether it gets dev builds. `tooling/release client` builds for those that do. A server's own device isn't among them: it gets every release, and isn't yours to switch off",
  args: { type: "object" },
  returns: devicesSchema,
  handler: (_args, env: Env<"DB" | "APPS" | "NETWORK">) => listDevBuilds(env),
});

export const set_dev_build = mutation({
  description: "Switches whether a device gets dev builds. A device that's off keeps its build, and gets the next release once it's on",
  args: {
    type: "object",
    required: ["device", "on"],
    properties: {
      device: { type: "string", description: "The device's id, as `dev_builds` lists it" },
      on: { type: "boolean", description: "Whether it gets dev builds" },
    },
  },
  returns: devicesSchema,
  changes: ["dev_builds", "widget"],
  async handler(args, env: Env<"DB" | "APPS" | "NETWORK">) {
    if (!(await appDevices(env)).some((d) => d.id === args.device)) {
      throw new RefusedError(`There's no device with the id ${args.device}: \`dev_builds\` lists them.`);
    }
    if (args.on) env.DB.sql.exec("delete from dev_builds_off where device = ?", args.device);
    else env.DB.sql.exec("insert or ignore into dev_builds_off (device) values (?)", args.device);
    return listDevBuilds(env);
  },
});

export const installers = query({
  background: true,
  description:
    "Lists the network's own installers, each the network's app for a kind of computer or phone as a person installs it the first time, and its public TestFlight link, an iPhone's: what its download page, <address>/download, offers, each installer at <address>/download/<its name>",
  args: { type: "object" },
  returns: { type: "object", required: ["installers", "testflight"], properties: { installers: { type: "array", items: installerSchema }, testflight: testflightSchema } },
  handler: (_args, env: Env<"DB">) => ({ installers: readInstallers(env), testflight: readTestflight(env) }),
});

export const set_testflight_link = mutation({
  description:
    "Sets the network's public TestFlight link (https://testflight.apple.com/join/...), which its download page offers an iPhone, or null for none: then it opens TestFlight, where the app is listed for its internal testers",
  args: { type: "object", required: ["link"], properties: { link: testflightSchema } },
  returns: { type: "object", required: ["testflight"], properties: { testflight: testflightSchema } },
  changes: ["installers"],
  handler(args, env: Env<"DB">) {
    if (args.link !== null && !args.link.startsWith("https://testflight.apple.com/join/")) {
      throw new RefusedError("A public TestFlight link is https://testflight.apple.com/join/<code>, as App Store Connect gives it.");
    }
    if (args.link) env.DB.sql.exec("insert into kv (key, value) values ('testflight', ?) on conflict(key) do update set value = excluded.value", args.link);
    else env.DB.sql.exec("delete from kv where key = 'testflight'");
    return { testflight: args.link };
  },
});

export const set_oldest_build = mutation({
  description:
    "Sets the oldest build of a client the network serves, as `one builds` names a build (0.52.86+7447.c5340ea3af3b), or null for any: an older one is refused, at the edge where its call would wake a sleeping server and by a server otherwise, and is told it's too old to update itself and to download the app again from <address>/download. Pick one below every device in use (`one builds` lists each device's)",
  args: { type: "object", required: ["build"], properties: { build: { type: ["string", "null"] } } },
  returns: { type: "object", required: ["oldest_build"], properties: { oldest_build: { type: ["string", "null"] } } },
  async handler(args, env: Env<"BLOBS">) {
    if (args.build !== null && !/^\d+\.\d+\.\d+\+\d+/.test(args.build)) {
      throw new RefusedError("A build is named as `one builds` names it: 0.52.86+7447.c5340ea3af3b.");
    }
    // The edge reads this blob where it is (`networkApp(env, "software-update", "oldest-build")`).
    if (args.build !== null) await env.BLOBS.put("oldest-build", args.build);
    else await env.BLOBS.delete("oldest-build");
    return { oldest_build: args.build };
  },
});

export const installer = query({
  background: true,
  description: "Gives one of the network's installers, by its file's name, with a link that downloads it within a minute",
  args: { type: "object", required: ["name"], properties: { name: { type: "string", description: "Its file's name, as `installers` lists it" } } },
  returns: { ...installerSchema, properties: { ...installerSchema.properties, link: { type: "string", description: "Downloads it, within a minute" } } },
  async handler(args, env: Env<"DB" | "BLOBS">) {
    const row = env.DB.sql.exec<InstallerRow>("select platform, name, build, file, size, sha256 from installers where name = ?", args.name).toArray()[0];
    if (!row) throw new RefusedError(`The network has no installer named ${args.name}: \`installers\` lists them.`);
    const { url } = await env.BLOBS.link(row.file, { filename: row.name, expiresIn: 60 });
    return { ...showInstaller(row), link: url };
  },
});

export const publish_installer = mutation({
  description:
    "Publishes the network's installer for a kind of computer or phone, in place of the one before: the network's app as a person installs it the first time, which its download page offers",
  args: {
    type: "object",
    required: ["platform", "name", "build", "file"],
    properties: {
      platform: { type: "string", enum: PLATFORMS },
      name: { type: "string", description: "Its file's name, as it's downloaded: the PTC App.dmg" },
      build: { type: "string", description: "The build of the network's app it installs, as `one builds` names it" },
      file: { type: "string", format: "upload", description: "The installer" },
      sha256: { type: "string", description: "Its SHA-256, in hex, which whatever downloads it checks" },
    },
  },
  returns: { type: "object", required: ["installers"], properties: { installers: { type: "array", items: installerSchema } } },
  changes: ["installers", "installer"],
  async handler(args, env: Env<"DB" | "BLOBS">) {
    if (args.name.includes("/") || args.name.includes("\\") || args.name.trim() !== args.name || args.name === "") {
      throw new RefusedError("An installer's name is a file's name, with no folder: the PTC App.dmg");
    }
    const meta = await env.BLOBS.head(args.file);
    if (!meta) throw new RefusedError(`${args.file} didn't arrive: send the installer to its upload's link first.`);
    const before = env.DB.sql.exec<{ file: string }>("select file from installers where platform = ?", args.platform).toArray()[0]?.file;
    env.DB.sql.exec(
      "insert into installers (platform, name, build, file, size, sha256) values (?, ?, ?, ?, ?, ?) " +
        "on conflict(platform) do update set name = excluded.name, build = excluded.build, file = excluded.file, size = excluded.size, sha256 = excluded.sha256",
      args.platform, args.name, args.build, args.file, meta.size, args.sha256 ?? null,
    );
    if (before && before !== args.file) await env.BLOBS.delete(before);
    // The edge reads this blob where it is (`networkApp(env, "software-update", "installers")`): each installer's build, by
    // platform, which its network's `latest` for a kind of machine follows (`core/edge/updater/core.ts`).
    const kept = readInstallers(env);
    await env.BLOBS.put("installers", JSON.stringify(Object.fromEntries(kept.map(({ platform, build }) => [platform, { build }]))));
    return { installers: kept };
  },
});

export const widget = query({
  description: "The Home Screen widget Dev Builds: a row for each device, pressed to switch it",
  args: { type: "object", properties: { size: { type: "string" } } },
  returns: { type: "object", required: ["part"], properties: { part: { type: "string" } } },
  async handler(_args, env: Env<"DB" | "APPS" | "NETWORK">) {
    const { devices } = await listDevBuilds(env);
    const on = devices.filter((d) => d.on).length;
    return {
      part: "column",
      title: false,
      gap: 4,
      parts: [
        { part: "row", parts: [{ part: "text", text: "Dev Builds", weight: "bold", grow: true }, { part: "text", text: `${on} of ${devices.length}`, size: "sm", tone: "muted" }] },
        ...devices.map((d) => ({
          part: "item",
          title: d.name,
          subtitle: d.connected ? "Online" : d.last_seen !== undefined ? `Seen ${ago(d.last_seen)}` : "Offline",
          on: d.on,
          tool: "set_dev_build",
          inputs: { device: d.id },
        })),
      ],
    };
  },
});

export const app = defineApp({
  name: "software-update",
  title: "Software Update",
  subtitle: "Keeps your network's edge current",
  about: "Updates your network's web address, sign-in pages and web app to the build your servers run, by itself, after every update. Choose which of your devices get dev builds.",
  category: "Admin",
  icon: "icon.svg",
  own: "network",
  requires: { "sign-in": "to list your devices" },
  migrations: [
    "create table dev_builds_off (device text primary key)",
    "create table installers (platform text primary key, name text not null, build text not null, file text not null, size integer not null, sha256 text)",
    "create table kv (key text primary key, value text not null)",
  ],
  widgets: [{ name: "Dev Builds", query: widget, sizes: ["4x4"] }],
  settings: [{ in: "settings", name: "Updates", component: "updates", icon: "client/updates.svg", group: "system", order: 3 }],
});
