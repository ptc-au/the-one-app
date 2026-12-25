// Remote Shell: commands and file transfers on the user's own devices, by name. Each runs on the device itself, in
// this app's functions that use a device's bindings (`env.SHELL`, `env.FILES`), as the person the One App runs as, and is
// logged there in `ran.jsonl` in the app's folder, and a transfer goes through the app's artifact (`env.BLOBS`) as
// bytes in the host, never in V8. A server asks a device with `env.DEVICES.call`; a device answers
// only a server acting for its person, and a call is only ever for its own person's devices.
import mime from "mime";
import { defineApp, mutation, query, RefusedError, type CallContext, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "remote-shell",
  title: "Remote Shell",
  subtitle: "Run commands and copy files on your devices",
  about: "Lets your AI run commands and copy files across your own devices, from anywhere. Every command and transfer is logged on the device it ran on.",
  category: "Devices",
  icon: "icon.svg",
  vault: true,
});

// ---- On the device ----

/** What a device is, which the server picks it by: its name, its system, its app folder, and the key the Vault seals a secret to it with. */
export const about = query({
  internal: true,
  args: { type: "object" },
  handler: (_args, env: Env<"DEVICE" | "FILES">) => ({
    name: env.DEVICE.name,
    os: env.DEVICE.os,
    sealingKey: env.DEVICE.sealingKey,
    folder: env.FILES.folder,
  }),
});

// Adds an entry to the device's log of what it ran: when, who asked, and what.
async function log(env: Env<"FILES">, ctx: CallContext, entry: JsonObject, folder?: string) {
  const by = ctx.caller.kind === "person" ? ctx.caller.user : ctx.caller.kind;
  await env.FILES.append(`${folder ?? env.FILES.folder}/ran.jsonl`, `${JSON.stringify({ time: Date.now(), by, ...entry })}\n`);
}

/** Runs a command here, with each secret opened by this device's key. What it printed of a secret is `<concealed>`. */
export const runCommand = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["command"],
    properties: {
      command: { type: "string" },
      dir: { type: "string" },
      timeout: { type: "integer" },
      secrets: {
        type: "object",
        additionalProperties: {
          type: "object",
          properties: { sealed: { type: "string" }, handle: { type: "string" } },
          required: ["sealed", "handle"],
        },
      },
    },
  },
  handler: async (args, env: Env<"SHELL" | "FILES" | "DEVICE">, ctx) => {
    if (args.command.trim() === "") throw new RefusedError("Give a command");
    const secrets: Record<string, string> = {};
    for (const [name, { sealed, handle }] of Object.entries((args.secrets ?? {}) as Record<string, { sealed: string; handle: string }>)) secrets[name] = await env.DEVICE.open(sealed, handle);
    const ran = await env.SHELL.run(args.command, { dir: args.dir, timeout: args.timeout ?? 60, env: secrets });
    const conceal = (said: string) =>
      Object.values(secrets).reduce((text, value) => (value === "" ? text : text.replaceAll(value, "<concealed>")), said);
    await log(env, ctx, { command: args.command, dir: args.dir ?? null, exit: ran.exit });
    return { exit: ran.exit, stdout: conceal(ran.stdout), stderr: conceal(ran.stderr) };
  },
});

/** Puts the file, or the folder as a gzipped tar of what's in it, at `path` in this app's artifact as `key`. */
export const sendFile = mutation({
  internal: true,
  args: { type: "object", required: ["path", "key"], properties: { path: { type: "string" }, key: { type: "string" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"FILES" | "BLOBS">, ctx) => {
    const { body, ...file } = await env.FILES.read(args.path);
    await env.BLOBS.put(args.key, body);
    await log(env, ctx, { transfer: "send", path: file.path, kind: file.kind, files: file.files, bytes: file.bytes }, args.folder);
    return { ...file, trailingSlash: file.kind === "folder" && /[/\\]$/.test(args.path) };
  },
});

/** Writes the blob `key` at `path`, as `meta` says it was sent. */
export const receiveFile = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["path", "key", "meta"],
    properties: {
      path: { type: "string" },
      key: { type: "string" },
      folder: { type: "string" },
      deviceName: { type: "string" },
      meta: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["file", "folder"] },
          name: { type: "string" },
          mode: { type: ["integer", "null"] },
          trailingSlash: { type: "boolean" },
        },
        required: ["kind", "name"],
      },
    },
  },
  handler: async (args, env: Env<"FILES" | "BLOBS" | "DEVICE">, ctx) => {
    const stored = await env.BLOBS.get(args.key);
    if (!stored) throw new Error("Couldn't download the file from storage.");
    const { kind, name, mode, trailingSlash } = args.meta;
    const { path } = await env.FILES.write(args.path, stored.body, { kind, name, mode, trailingSlash });
    await log(env, ctx, { transfer: "receive", path, kind }, args.folder);
    return { path, device: args.deviceName ?? env.DEVICE.name };
  },
});

/** Copies a file or folder on this device, keeping modes. */
export const copyLocal = mutation({
  internal: true,
  args: { type: "object", required: ["from", "to"], properties: { from: { type: "string" }, to: { type: "string" } } },
  handler: async (args, env: Env<"FILES">, ctx) => {
    const copied = await env.FILES.copy(args.from, args.to);
    await log(env, ctx, { transfer: "copy_local", from: copied.from, to: copied.to, kind: copied.kind, files: copied.files, bytes: copied.bytes });
    return copied;
  },
});

// ---- On the server ----

interface Device {
  readonly id: string;
  readonly name: string;
  readonly sealingKey: string;
  readonly folder: string;
}

// Resolves the target computer from `DEVICES.list()`, avoiding per-device `about` calls when `needAbout` is false
// (e.g. `run` without Vault secrets). Falls back to probing `about` when `sealingKey`/`folder` is needed or name isn't matched.
async function pick(env: Env<"DEVICES">, name: string | undefined, needAbout = true): Promise<Device> {
  const asked = (await env.DEVICES.list()).filter((d) => d.online && ["macos", "linux", "windows"].includes(d.os));
  if (!needAbout && asked.length > 0) {
    const named = asked.filter((d): d is typeof d & { name: string } => typeof d.name === "string" && d.name.length > 0);
    const found = name === undefined ? named[0] : byName(named, name);
    if (found) return { id: found.id, name: found.name!, sealingKey: "", folder: "" };
  }
  const allOnline = (await env.DEVICES.list()).filter((d) => d.online);
  const whys = new Set<string>();
  const answers = await Promise.all(
    allOnline.map(async (d): Promise<Device | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const about = await Promise.race([
          env.DEVICES.call<{ name: string; sealingKey: string; folder: string }>(d.id, "about"),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 5000);
          }),
        ]);
        return about === null ? null : { id: d.id, name: about.name, sealingKey: about.sealingKey, folder: about.folder };
      } catch (why) {
        whys.add(why instanceof Error ? why.message : String(why));
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const devices = answers.filter((d): d is Device => d !== null);
  const found = name === undefined ? devices[0] : byName(devices, name);
  if (found) return found;
  throw new RefusedError(
    devices.length === 0
      ? `None of your devices with the One App open answered${whys.size > 0 ? `: ${[...whys].join("; ")}` : ""}.`
      : `None of your devices that answered is called ${name}: they're ${devices.map((d) => d.name).join(", ")}.`,
  );
}

// macOS names a computer with a curly apostrophe ("Andre’s MacBook Air"), which an agent types as a straight one, and
// agents often give only part of a name ("mac"): the start of a word, or words, of its name names it when no other device's name has them.
const fold = (s: string) => s.replace(/[\u2018\u2019]/g, "'").toLowerCase();
function byName<D extends { name: string }>(devices: D[], name: string): D | undefined {
  const want = fold(name);
  const exact = devices.find((d) => fold(d.name) === want);
  if (exact) return exact;
  const part = devices.filter((d) => ` ${fold(d.name)}`.replace(/[^a-z0-9']+/g, " ").includes(` ${want.replace(/[^a-z0-9']+/g, " ").trim()}`));
  return part.length === 1 ? part[0] : undefined;
}

const call = <T>(env: Env<"DEVICES">, device: Device, tool: string, args: JsonObject) =>
  env.DEVICES.call<T>(device.id, tool, args).catch((why: unknown) => {
    if (why instanceof RefusedError) throw why;
    throw new RefusedError(`${device.name}: ${why instanceof Error ? why.message : String(why)}`);
  });

function parseSpec(spec: string): { device: string; path: string } {
  const colon = spec.indexOf(":");
  const device = colon < 0 ? "" : spec.slice(0, colon).trim();
  const path = colon < 0 ? "" : spec.slice(colon + 1);
  if (device === "" || path.trim() === "") throw new RefusedError('Give "<device>:<path>", like "MacBook:~/Desktop/shot.png".');
  return { device, path };
}

function parseMode(mode: string | undefined): number | null {
  if (mode === undefined) return null;
  const parsed = /^[0-7]+$/.test(mode.trim()) ? Number.parseInt(mode.trim(), 8) : Number.NaN;
  if (!(parsed >= 0 && parsed <= 0o7777)) throw new RefusedError('mode must be octal permissions like "0755" or "644".');
  return parsed;
}

const deviceArg = (verb: string) =>
  ({ type: "string", description: `the device to ${verb}, by its name; else the first of yours that answers` }) as const;

// Each secret, by the variable it's given in, sealed by the Vault to the device that runs the command, which alone
// opens it.
async function sealed(env: Env<"APPS">, secrets: Readonly<Record<string, string>>, device: Device) {
  const out: Record<string, { sealed: string; handle: string }> = {};
  for (const [name, handle] of Object.entries(secrets)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new RefusedError("A variable's name is letters, digits and _, like AZURE_CLIENT_SECRET.");
    const redeemed = await env.APPS.call<{ sealed: string }>("vault", "redeem", { handle, to: { device: device.id, x_wing: device.sealingKey } });
    out[name] = { sealed: redeemed.sealed, handle };
  }
  return out;
}

export const run = mutation({
  description:
    'Run a shell command on one of your devices, as its owner, and wait for it to finish. Gives { exit, stdout, stderr }: exit 0 when it worked, and what it printed, the last 64 KB of each when longer. To leave a process running in the background after the call ends, start it detached with its output redirected (like "nohup python3 -m http.server 8123 >/tmp/http.log 2>&1 & echo $!"); stop it later with "kill <pid>". Only the call\'s own foreground process group (on Windows its process tree) is stopped if it times out. Every command is logged on the device it ran on. On Windows it runs in the session of the user the server runs as, so what it opens is on their screen.',
  direct: { arg: "device", os: ["macos", "linux", "windows"], except: ["secrets"], export: "runCommand" },
  args: {
    type: "object",
    required: ["command"],
    properties: {
      command: {
        type: "string",
        description: 'the command line, run by sh -c (cmd.exe /c on Windows), like "df -h" or "cd src && git status"; it reads no input',
      },
      dir: { type: "string", description: "the folder to run it in, as an absolute path; default the home folder" },
      secrets: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          'variables it\'s given, each the secret of a handle from vault_handle, by name, like {"AZURE_CLIENT_SECRET": "<handle>"}: the command sees them, you don\'t, and what it prints of them is <concealed>',
      },
      timeout: { type: "integer", minimum: 1, maximum: 600, description: "seconds to wait before stopping it, 1 to 600; default 60" },
      device: deviceArg("run it on"),
    },
  },
  returns: {
    type: "object",
    properties: {
      exit: { type: "integer", description: "Its exit code: 0 when it worked, -1 when it was stopped" },
      stdout: { type: "string", description: "What it printed, its last 64 KB" },
      stderr: { type: "string", description: "What it printed as errors, its last 64 KB" },
    },
    required: ["exit", "stdout", "stderr"],
  },
  handler: async (args, env: Env<"DEVICES" | "APPS">) => {
    if (args.command.trim() === "") throw new RefusedError("Give a command");
    const hasSecrets = Object.keys((args.secrets ?? {}) as Record<string, string>).length > 0;
    const device = await pick(env, args.device, hasSecrets);
    return call(
      env,
      device,
      "runCommand",
      {
        command: args.command,
        ...(args.dir === undefined ? {} : { dir: args.dir }),
        timeout: args.timeout ?? 60,
        secrets: hasSecrets ? await sealed(env, (args.secrets ?? {}) as Record<string, string>, device) : {},
      },
    );
  },
});

const random = () => crypto.randomUUID().replaceAll("-", "");

export const copy = mutation({
  taskSupport: "optional",
  description:
    'Copy a file or folder from one of your devices to another (like scp/rsync), of any size, keeping file modes. Give from and to as "<device>:<path>", where ~ is the user\'s home folder and relative paths are from home.',
  args: {
    type: "object",
    required: ["from", "to"],
    properties: {
      from: { type: "string", description: 'source as "<device>:<path>", like "MacBook:~/Desktop/shots" or "workspace:/tmp/out.png"' },
      to: {
        type: "string",
        description:
          'destination as "<device>:<path>", like "workspace:/tmp/shots"; copying a file into an existing folder keeps its name, and copying a folder into an existing folder puts it inside unless from ends with /',
      },
    },
  },
  returns: {
    type: "object",
    properties: {
      from: { type: "string", description: "Resolved source as <device>:<path>" },
      to: { type: "string", description: "Resolved destination as <device>:<path>" },
      kind: { type: "string", enum: ["file", "folder"], description: "Whether a file or folder was copied" },
      files: { type: "integer", description: "Number of files copied" },
      bytes: { type: "integer", description: "Total bytes of the copied files" },
    },
    required: ["from", "to", "kind", "files", "bytes"],
  },
  handler: async (args, env: Env<"DEVICES" | "BLOBS">, ctx) => {
    const from = parseSpec(args.from);
    const to = parseSpec(args.to);
    const source = await pick(env, from.device);
    const target = await pick(env, to.device);
    if (source.id === target.id) {
      const copied = await call<{ from: string; to: string; kind: string; files: number; bytes: number }>(env, source, "copyLocal", { from: from.path, to: to.path });
      return { ...copied, from: `${source.name}:${copied.from}`, to: `${target.name}:${copied.to}` };
    }
    const blob = `transfers/${random()}`;
    try {
      ctx.progress(`Uploading from ${source.name}`);
      const sent = await call<JsonObject & { path: string; kind: string; files: number; bytes: number }>(env, source, "sendFile", {
        path: from.path,
        key: blob,
        folder: source.folder,
      });
      ctx.progress(`Downloading to ${target.name}`);
      const received = await call<{ path: string }>(env, target, "receiveFile", {
        path: to.path,
        key: blob,
        folder: target.folder,
        deviceName: target.name,
        meta: { kind: sent.kind, name: sent.name, mode: sent.mode, trailingSlash: sent.trailingSlash },
      });
      return { from: `${source.name}:${sent.path}`, to: `${target.name}:${received.path}`, kind: sent.kind, files: sent.files, bytes: sent.bytes };
    } finally {
      await env.BLOBS.delete(blob);
    }
  },
});

// Downloaded blobs stay long enough for the caller to fetch their short-lived link, then are pruned on later calls.
const DOWNLOAD_TTL_MS = 60 * 60 * 1000;

async function pruneDownloads(env: Env<"BLOBS">) {
  const cutoff = Date.now() - DOWNLOAD_TTL_MS;
  const { objects } = await env.BLOBS.list({ prefix: "downloads/" });
  const old = objects.filter((o) => Number.parseInt(o.key.slice("downloads/".length), 10) < cutoff).map((o) => o.key);
  if (old.length > 0) await env.BLOBS.delete(old);
}

export const download = query({
  description:
    "Download a file from one of your devices to where you are, of any size (if path is a folder, returns it as a .tar.gz archive). The CLI writes the file to stdout (e.g. one remote-shell download --device MacBook --path ~/shot.png > shot.png); over MCP, returns a resource_link you can download.",
  args: {
    type: "object",
    required: ["path"],
    properties: {
      path: { type: "string", description: 'path on the device, like "~/Desktop/shot.png" or "/tmp/logs"; ~ expands to home' },
      device: deviceArg("download from"),
    },
  },
  returns: {
    type: "object",
    properties: { mimeType: { type: "string", description: "The file's MIME type (application/gzip for a folder)" } },
    required: ["mimeType"],
  },
  handler: async (args, env: Env<"DEVICES" | "BLOBS">, ctx) => {
    ctx.waitUntil(pruneDownloads(env));
    const device = await pick(env, args.device);
    const blob = `downloads/${Date.now()}-${random().slice(0, 16)}`;
    try {
      const sent = await call<{ path: string; kind: string }>(env, device, "sendFile", { path: args.path, key: blob, folder: device.folder });
      const stored = await env.BLOBS.get(blob);
      if (!stored) throw new Error("The device's file didn't arrive.");
      const type = sent.kind === "folder" ? "application/gzip" : (mime.getType(sent.path) ?? "application/octet-stream");
      return new Response(stored.body, { headers: { "content-type": type } });
    } catch (why) {
      await env.BLOBS.delete(blob);
      throw why;
    }
  },
});

export const upload = mutation({
  taskSupport: "optional",
  description:
    'Upload a file from where you are to one of your devices, of any size. In the CLI, pass --file-from <local path>; over MCP, upload the file first with the upload tool (app: "remote-shell") and pass its upload name as file.',
  args: {
    type: "object",
    required: ["file", "path"],
    properties: {
      file: { type: "string", format: "upload", description: "the file to send, from the upload tool (or --file-from <path> in the CLI)" },
      path: { type: "string", description: 'destination path on the device, like "~/Desktop/shot.png" or "/tmp/out.bin"' },
      device: deviceArg("upload to"),
      mode: { type: "string", description: 'optional Unix file permissions in octal, like "0755" or "644"' },
    },
  },
  returns: {
    type: "object",
    properties: {
      device: { type: "string", description: "The device the file was written on" },
      path: { type: "string", description: "The resolved path written on that device" },
      bytes: { type: "integer", description: "Bytes written" },
    },
    required: ["device", "path", "bytes"],
  },
  handler: async (args, env: Env<"DEVICES" | "BLOBS">) => {
    if (args.path.trim() === "" || /[/\\]$/.test(args.path)) throw new RefusedError("Give a file path for path, not a folder ending in /.");
    const stored = await env.BLOBS.head(args.file);
    if (!stored) throw new RefusedError(`The uploaded file ${args.file} wasn't found. Send it with the upload tool first.`);
    const device = await pick(env, args.device);
    try {
      const name = args.path.split(/[/\\]/).pop() ?? args.path;
      const received = await call<{ path: string }>(env, device, "receiveFile", {
        path: args.path,
        key: args.file,
        folder: device.folder,
        deviceName: device.name,
        meta: { kind: "file", name, mode: parseMode(args.mode) },
      });
      return { device: device.name, path: received.path, bytes: stored.size };
    } finally {
      await env.BLOBS.delete(args.file);
    }
  },
});
