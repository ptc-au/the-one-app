// Android Emulator: Android phones in the Android SDK's emulator, on the user's Linux machines (their servers), each
// an Android Virtual Device of this app's own, in its folder's `avd/` on the machine (`ANDROID_AVD_HOME`), never one
// of the machine's own. What each is (its name, what it's for, whose, which machine) is a row in the app's database;
// where it is in its life is what the machine says (its processes, and the `.stopping` file a stop leaves) except
// while a call is under way (`kept`), which `STEPS` is the rules of. A machine's side is this app's
// functions that use a device's bindings, asked with `env.DEVICES.call`.
//
// The emulator's own network gives a phone's apps the machine's 127.0.0.1 at 10.0.2.2, with no way not to. So each
// runs in a network of its own (pasta), reaching the internet as the machine does but nothing on its 127.0.0.1, which
// takes in only the phone's console and adb ports.
import { defineApp, mutation, onHook, query, RefusedError, schedule, type CallContext, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "android-emulator",
  title: "Android Emulator",
  subtitle: "Android phones on your own machines",
  about: "Runs Android phones in Google's emulator on your own computers, to try apps and sites on. Watch and use one live from any device, and let your AI tap through it.",
  category: "Agent tools",
  icon: "client/icon.svg",
  requires: { webrtc: "to show an emulator's screen live" },
  migrations: [
    `create table emulators (
       id text primary key, name text not null unique, description text not null, machine text not null, by text,
       created integer not null, last_used integer not null,
       kept text, step text, why text, kept_at integer)`,
  ],
});

type State = "stopped" | "starting" | "running" | "stopping" | "removing";
type Event = "start" | "started" | "fail" | "stop" | "remove" | "removed";

// An emulator's states, by the state it's in and what happens. `fail` is a start or removal that couldn't finish.
const STEPS: Record<string, State> = {
  "stopped start": "starting",
  "starting started": "running",
  "starting fail": "stopped",
  "starting stop": "stopping",
  "running stop": "stopping",
  "stopping stop": "stopping",
  "stopped stop": "stopped",
  "stopping fail": "stopping",
  "stopped fail": "stopped",
  "stopped remove": "removing",
  "starting remove": "removing",
  "running remove": "removing",
  "stopping remove": "removing",
  "removing removed": "stopped",
  "removing fail": "stopped",
};
// The states a row keeps while a call is under way, as the machine can't say them.
const KEPT: readonly State[] = ["starting", "removing"];
// A call can die with its server, leaving its state kept: it's let go after the longest a start or removal takes.
const KEPT_FOR_MS = 15 * 60 * 1000;
const IDLE_MS = 2 * 60 * 60 * 1000;

function refused(was: State, event: Event) {
  if (was === "removing") return "It's being removed.";
  if (event === "start") {
    if (was === "starting") return "It's starting already.";
    if (was === "running") return "It's running already.";
    if (was === "stopping") return "It's still stopping, as it saves where it was. Start it once it's stopped.\n\n`list` says when it is.";
  }
  return `It can't ${event} while it's ${was}.`;
}

interface Row extends Record<string, string | number | null> {
  id: string;
  name: string;
  description: string;
  machine: string;
  by: string | null;
  created: number;
  last_used: number;
  kept: State | null;
  step: string | null;
  why: string | null;
  kept_at: number | null;
}

const failedSchema = {
  type: "object",
  additionalProperties: { type: "string" },
  description: "Why each machine that didn't answer couldn't, by its name: what it has is left out",
} as const;

const listed = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: ["string", "null"], description: "What it's for" },
    state: { type: "string", enum: ["stopped", "starting", "running", "stopping", "removing"] },
    step: { type: ["string", "null"], enum: ["preparing", "booting", null], description: "While it's starting: preparing the SDK, or booting Android" },
    why: { type: ["string", "null"], description: "Why it couldn't start, when it's stopped for that" },
    machine: { type: ["string", "null"] },
    by: { type: ["string", "null"], description: "Who created it" },
    created: { type: "integer", description: "In milliseconds since 1970" },
    last_used: { type: "integer", description: "In milliseconds since 1970" },
  },
  required: ["name", "description", "state", "step", "why", "machine", "by", "created", "last_used"],
} as const;

const emulatorArg = { type: "string", description: "the emulator, by its name" } as const;
const one = <P extends Record<string, JsonObject>>(properties: P) => ({ emulator: emulatorArg, ...properties }) as const;
const named = {
  type: "object",
  properties: { emulator: { type: "string" } },
  required: ["emulator"],
} as const;

// ---- On the machine ----

// Android 16, with Google Play, as Google's emulator images name it.
const ANDROID = "android-36";
const TAG = "google_apis_playstore";
const MEMORY_MB = 2048;
// Its processors at most: it draws on them (SwiftShader), and with as many as the machine has, one phone kept a
// machine shared by many agents at load 85 (23 Nov).
const CORES = 4;
// The command-line tools Google publishes, to install the rest with, where the machine has no SDK.
const CMDLINE_TOOLS = "13114758";
// scrcpy's server, which a stream runs in the phone for its H.264 and its input, and the file's SHA-256.
const SCRCPY = "5.0.1";
const SCRCPY_SHA256 = "764eb6f79811d5211fe9df341120882ba9994c7a61b897d7bf3fb662e53bc536";
const MAX_BYTES = 64 * 1024;

/** A word for a shell. */
const q = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };
type Machine = Env<"SHELL" | "FILES">;

const avdHome = (env: Machine, folder?: string) => `${folder ?? env.FILES.folder}/avd`;
const scope = (id: string) => `android-emulator-${id}`;

/** The SDK: the machine's own, where it has one with the emulator, or this app's, installed here the first time. */
async function sdk(env: Machine, folder?: string): Promise<string> {
  const found = await env.SHELL.run(
    `for d in "$ANDROID_HOME" "$ANDROID_SDK_ROOT" "$HOME/Android/Sdk" "$HOME/Library/Android/sdk"; do [ -n "$d" ] && [ -e "$d/emulator/emulator" ] && echo "$d" && exit; done`,
  );
  return found.stdout.trim() || `${folder ?? env.FILES.folder}/sdk`;
}

async function abi(env: Machine): Promise<string> {
  return /^(aarch64|arm64)/.test((await env.SHELL.run("uname -m")).stdout.trim()) ? "arm64-v8a" : "x86_64";
}

/** Runs `command` for the SDK at `home`, for at most `timeout` seconds: a failure is its own words. */
async function run(env: Machine, command: string, timeout: number, sdkHome?: string, folder?: string): Promise<Ran> {
  const home = sdkHome ?? (await sdk(env, folder));
  return env.SHELL.run(command, {
    timeout,
    env: { ANDROID_HOME: home, ANDROID_SDK_ROOT: home, ANDROID_AVD_HOME: avdHome(env, folder) },
  });
}

const clip = (text: string) => (text.length > MAX_BYTES ? text.slice(-MAX_BYTES) : text);

async function run_(env: Machine, command: string, timeout: number, what: string): Promise<Ran> {
  const ran = await run(env, command, timeout);
  if (ran.exit !== 0) throw new Error(`${what} failed: ${(ran.stderr + "\n" + ran.stdout).trim()}`);
  return ran;
}

/** The SDK with what an emulator needs (the emulator, adb and the system image), installed if the machine lacks it. */
async function sdkReady(env: Machine): Promise<string> {
  const home = await sdk(env);
  const image = `system-images;${ANDROID};${TAG};${await abi(env)}`;
  const have = await env.SHELL.run(
    `[ -e ${q(`${home}/system-images/${ANDROID}/${TAG}/${(await abi(env))}/system.img`)} ] && [ -e ${q(`${home}/platform-tools/adb`)} ] && [ -e ${q(`${home}/cmdline-tools/latest/bin/sdkmanager`)} ]`,
  );
  if (have.exit === 0) return home;
  const manager = `${home}/cmdline-tools/latest/bin/sdkmanager`;
  const tools = await env.SHELL.run(`[ -e ${q(manager)} ]`);
  if (tools.exit !== 0) {
    const url = `https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS}_latest.zip`;
    const unpacked = `${home}/cmdline-tools.unpacking`;
    const got = await env.SHELL.run(
      `set -e; mkdir -p ${q(home)}/cmdline-tools; rm -rf ${q(unpacked)}; curl -fsSL --max-time 600 -o ${q(`${env.FILES.folder}/cmdline-tools.zip`)} ${q(url)}; unzip -q ${q(`${env.FILES.folder}/cmdline-tools.zip`)} -d ${q(unpacked)}; rm -rf ${q(`${home}/cmdline-tools/latest`)}; mv ${q(`${unpacked}/cmdline-tools`)} ${q(`${home}/cmdline-tools/latest`)}; rm -rf ${q(unpacked)} ${q(`${env.FILES.folder}/cmdline-tools.zip`)}`,
      { timeout: 600 },
    );
    if (got.exit !== 0) throw new Error(`Couldn't install Google's command-line tools: ${got.stderr.trim()}`);
  }
  await run_(env, `yes | ${q(manager)} --sdk_root=${q(home)} --licenses >/dev/null`, 120, "sdkmanager");
  await run_(env, `${q(manager)} --sdk_root=${q(home)} platform-tools emulator ${q(image)}`, 3600, "sdkmanager");
  return home;
}

/** Each running emulator here, by its AVD: its emulator's process (QEMU, which the SDK's `emulator` becomes) and console port. */
async function processes(env: Machine): Promise<Record<string, { port: number | null; emulator: number | null }>> {
  const ps = (await env.SHELL.run("ps -axo pid=,args=")).stdout;
  const running: Record<string, { port: number | null; emulator: number | null }> = {};
  for (const line of ps.split("\n")) {
    const [pid, program, ...args] = line.trim().split(/\s+/);
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    const id = args.includes("-avd") ? after("-avd") : undefined;
    if (!pid || !program || !id) continue;
    const port = args.includes("-port") ? Number.parseInt(after("-port") ?? "", 10) : null;
    const was = running[id] ?? { port: null, emulator: null };
    running[id] = {
      port: was.port ?? port,
      emulator: was.emulator ?? (/^(qemu-system|emulator)/.test(program.split("/").pop() ?? "") ? Number.parseInt(pid, 10) : null),
    };
  }
  return running;
}

/** An emulator's state as the machine says it: none of its processes is stopped, and one a stop left its file beside is stopping. */
async function derived(env: Machine, id: string): Promise<"stopped" | "stopping" | "running"> {
  if (!(await processes(env))[id]) return "stopped";
  return (await env.SHELL.run(`[ -e ${q(`${avdHome(env)}/${id}.stopping`)} ]`)).exit === 0 ? "stopping" : "running";
}

async function serial(env: Machine, id: string): Promise<string> {
  const port = (await processes(env))[id]?.port;
  if (typeof port !== "number") throw new RefusedError("It isn't running.\n\n`start` starts it.");
  return `emulator-${port}`;
}

/** Runs adb for the emulator `id`, for at most `timeout` seconds: a phone whose Android has hung leaves adb waiting for as long as it's let. */
async function adb(env: Machine, id: string, args: readonly string[], timeout: number, folder?: string): Promise<Ran> {
  const home = await sdk(env, folder);
  const ran = await run(env, `${q(`${home}/platform-tools/adb`)} -s ${q(await serial(env, id))} ${args.map(q).join(" ")}`, timeout, home, folder);
  return { ...ran, stdout: clip(ran.stdout), stderr: clip(ran.stderr) };
}

async function adb_(env: Machine, id: string, args: readonly string[], timeout: number, folder?: string): Promise<Ran> {
  const ran = await adb(env, id, args, timeout, folder);
  if (ran.exit === -1) throw new Error(`It stopped answering.\n\nadb had no answer in ${timeout} s. \`stop\` and \`start\` it if it stays so.`);
  if (ran.exit !== 0) throw new Error((ran.stderr + "\n" + ran.stdout).trim());
  return ran;
}

/** `url`'s file at `file`, once it's the one whose SHA-256 is `sha256`. */
async function downloaded(env: Machine, url: string, sha256: string, file: string) {
  const got = await env.SHELL.run(
    `[ -e ${q(file)} ] || { curl -fsSL --max-time 300 -o ${q(`${file}.part`)} ${q(url)} && echo ${q(`${sha256}  ${file}.part`)} | sha256sum -c - >/dev/null && chmod +x ${q(`${file}.part`)} && mv ${q(`${file}.part`)} ${q(file)}; }`,
    { timeout: 300 },
  );
  if (got.exit !== 0) throw new Error(`${url} isn't the file expected`);
}

/** Tells adb's server of the emulator whose adb is at `port`, in adb's own words: `host:emulator:<port>`. */
async function announce(env: Machine, home: string, port: number) {
  const message = `host:emulator:${port}`;
  const told = await env.SHELL.run(`bash -c 'exec 3<>/dev/tcp/127.0.0.1/5037 && printf "%04x%s" ${message.length} ${message} >&3'`, { timeout: 5 });
  if (told.exit !== 0) await env.SHELL.run(`${q(`${home}/platform-tools/adb`)} start-server`, { timeout: 10 });
}

/** The resolvers this machine asks, not a stub on its 127.0.0.53, which a phone in its own network can't reach. */
async function dns(env: Machine): Promise<string[]> {
  const text = (await env.SHELL.run("cat /run/systemd/resolve/resolv.conf /etc/resolv.conf 2>/dev/null")).stdout;
  const found = new Set<string>();
  for (const match of text.matchAll(/^nameserver\s+(\d+\.\d+\.\d+\.\d+)\s*$/gm)) if (!match[1]!.startsWith("127.")) found.add(match[1]!);
  return found.size === 0 ? [] : ["-dns-server", [...found].join(",")];
}

/** A console port no emulator here uses, nor anything else on the machine: from 5560, leaving the SDK's own first, 5554, to whoever runs one by hand. Its adb port is the one after it. */
async function freePort(env: Machine): Promise<number> {
  const listening = new Set((await env.SHELL.run("ss -Htln")).stdout.split("\n").map((l) => Number.parseInt(l.trim().split(/\s+/)[3]?.split(":").pop() ?? "", 10)));
  const taken = new Set(Object.values(await processes(env)).map((p) => p.port));
  for (let port = 5560; port <= 5680; port += 2) if (!taken.has(port) && !listening.has(port) && !listening.has(port + 1)) return port;
  throw new Error("Every emulator port here is taken");
}

/** Whether this machine can run emulators, and what it lacks if not. */
export const about = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"SHELL" | "DEVICE" | "FILES">) => {
    const folder = env.FILES.folder;
    const kvm = await env.SHELL.run("[ -e /dev/kvm ]");
    if (kvm.exit !== 0) return { lacks: "Android's emulator needs KVM here (/dev/kvm)", folder };
    const pasta = await env.SHELL.run("command -v pasta");
    if (pasta.exit !== 0) return { lacks: "Android's emulator needs pasta here (the passt package), for a network of its own", folder };
    return { lacks: null, folder };
  },
});

/** Each emulator of this app here that's running or stopping. */
export const states = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"SHELL" | "FILES">) => {
    const out: Record<string, "running" | "stopping"> = {};
    for (const id of Object.keys(await processes(env))) {
      const state = await derived(env, id);
      if (state !== "stopped") out[id] = state;
    }
    return out;
  },
});

const idArg = { type: "object", required: ["id"], properties: { id: { type: "string" } } } as const;

/** Makes the AVD `id` with Google's `avdmanager`, from Android 16's system image with Google Play, installing what the SDK lacks first. */
export const makeAvd = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const home = await sdkReady(env);
    const image = `system-images;${ANDROID};${TAG};${await abi(env)}`;
    await run_(
      env,
      `echo no | ${q(`${home}/cmdline-tools/latest/bin/avdmanager`)} create avd --name ${q(args.id)} --package ${q(image)} --device pixel_8 --path ${q(`${avdHome(env)}/${args.id}.avd`)}`,
      120,
      "avdmanager",
    );
    return {};
  },
});

/**
 * Starts the emulator's process, in a network of its own and in a scope of the user's systemd, so it outlives this
 * app's restarts, which stop everything in the app's own, and what it starts in its network (its own adb server,
 * netsimd) is stopped with it. Its runtime folder is its own, for its own netsimd (its radios): one an emulator in
 * another network started is unreachable from this one, and a phone that waits for it never starts. It carries on
 * from where it was when it last stopped, if that stop saved it (the emulator's Quick Boot snapshot), and otherwise
 * boots: a snapshot taken before a stop that didn't save would take its disk back to then.
 */
export const launch = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const home = await sdkReady(env);
    const id = args.id;
    const port = await freePort(env);
    const log = `${avdHome(env)}/${id}.log`;
    const saved = (await env.SHELL.run(`grep -q "Saving snapshot 'default_boot' took" ${q(log)}`)).exit === 0;
    const runtime = `${env.FILES.folder}/run/${id}`;
    await env.SHELL.run(`rm -f ${q(`${avdHome(env)}/${id}.stopping`)}; mkdir -p ${q(runtime)}`);
    const emulator = [`${home}/emulator/emulator`, "-avd", id, "-port", `${port}`, "-no-window", "-no-audio", "-no-boot-anim", "-gpu", "swiftshader_indirect", "-accel", "on", "-memory", `${MEMORY_MB}`, "-cores", `${CORES}`, ...(saved ? [] : ["-no-snapshot-load"]), ...(await dns(env))];
    const command = [
      "systemd-run", "--user", "--scope", "--unit", scope(id), "--quiet", "--collect", "--", "env", `XDG_RUNTIME_DIR=${runtime}`,
      "pasta", "--config-net", "--no-map-gw", "-T", "none", "-U", "none", "-u", "none", "-t", `127.0.0.1/${port}-${port + 1}`, "--quiet", "--",
      ...emulator,
    ];
    const started = await run(env, `nohup ${command.map(q).join(" ")} >${q(log)} 2>&1 </dev/null &`, 10, home);
    if (started.exit !== 0) throw new Error(`It couldn't be started: ${started.stderr.trim()}`);
    return { port };
  },
});

/** Whether the emulator's process is up and Android has started, with the end of its log if the process isn't. */
export const status = query({
  internal: true,
  args: { type: "object", required: ["id", "port"], properties: { id: { type: "string" }, port: { type: "integer" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const home = await sdk(env);
    // A phone takes a while to start, and nothing says when it has. The emulator tells adb's server it's there, unless
    // it's in a network of its own, where it can't reach it: then it's told here, as the emulator would have.
    await announce(env, home, args.port + 1);
    const running = (await processes(env))[args.id] !== undefined;
    const booted = running && (await adb(env, args.id, ["shell", "getprop", "sys.boot_completed"], 5)).stdout.startsWith("1");
    const log = running ? "" : (await env.SHELL.run(`tail -c 2000 ${q(`${avdHome(env)}/${args.id}.log`)}`)).stdout;
    return { running, booted, log };
  },
});

/** Ends the emulator at once, keeping nothing: its scope, with everything it started. */
export const kill = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL">) => {
    await env.SHELL.run(`systemctl --user kill --signal=KILL ${q(`${scope(args.id)}.scope`)}`, { timeout: 30 });
    return {};
  },
});

/** Stops an emulator as its own SIGTERM does: it saves what it was doing (its Quick Boot snapshot) and ends, a few seconds' work it carries on with alone, and it's stopping until it has. */
export const saveAndStop = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const pid = (await processes(env))[args.id]?.emulator;
    if (typeof pid !== "number") return {};
    await env.SHELL.run(`touch ${q(`${avdHome(env)}/${args.id}.stopping`)} && kill -TERM ${pid}`, { timeout: 10 });
    return {};
  },
});

/** Deletes the emulator's AVD and everything beside it. */
export const removeAvd = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const avd = avdHome(env);
    await env.SHELL.run(
      `systemctl --user kill --signal=KILL ${q(`${scope(args.id)}.scope`)}; rm -rf ${q(`${avd}/${args.id}.avd`)} ${q(`${env.FILES.folder}/run/${args.id}`)}; rm -f ${[".ini", ".stopping", ".log"].map((e) => q(`${avd}/${args.id}${e}`)).join(" ")}`,
      { timeout: 30 },
    );
    return {};
  },
});

/** Runs adb for the emulator, with `args`, as adb takes them. */
export const adbCommand = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["id", "args", "timeout"],
    properties: { id: { type: "string" }, args: { type: "array", items: { type: "string" } }, timeout: { type: "integer" } },
  },
  handler: async (args, env: Env<"SHELL" | "FILES">) => adb(env, args.id, args.args, args.timeout),
});

/** Chrome asks to sign in, then about notifications, the first time it opens, and so would every page opened in it. Its command-line file (`--disable-fre`) is read only on a phone that's debuggable, which this image isn't, so the two prompts are answered as a person would, by the text on their buttons. What it answers is kept in the phone's disk. */
export const chromeFirstRun = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await adb_(env, args.id, ["shell", "am start -a android.intent.action.VIEW -d about:blank"], 30);
    for (const button of ["Use without an account", "No thanks"]) {
      const script = `for i in $(seq 60); do uiautomator dump /sdcard/ui.xml >/dev/null 2>&1; set -- $(sed -n 's/.*text="${button}"[^>]*bounds="\\[\\([0-9]*\\),\\([0-9]*\\)\\]\\[\\([0-9]*\\),\\([0-9]*\\)\\]".*/\\1 \\2 \\3 \\4/p' /sdcard/ui.xml); [ $# = 4 ] && exec input tap $((($1 + $3) / 2)) $((($2 + $4) / 2)); sleep 1; done; echo "no \\"${button}\\" button in 60 s"; exit 1`;
      await adb_(env, args.id, ["shell", `sh -c ${q(script)}`], 90);
    }
    await adb_(env, args.id, ["shell", "input keyevent KEYCODE_HOME"], 10);
    return {};
  },
});

/** A PNG of the phone's screen, by Android's `screencap`, put in this app's artifact as `key`. */
export const screenshot = mutation({
  internal: true,
  args: { type: "object", required: ["id", "key"], properties: { id: { type: "string" }, key: { type: "string" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    const home = await sdk(env, args.folder);
    const file = `${args.folder ?? env.FILES.folder}/shot-${args.key.split("/").pop()}.png`;
    const ran = await run(env, `${q(`${home}/platform-tools/adb`)} -s ${q(await serial(env, args.id))} exec-out screencap -p >${q(file)}`, 15, home, args.folder);
    if (ran.exit !== 0) throw new Error(`No screenshot: ${ran.stderr.trim()}`);
    const { body } = await env.FILES.read(file);
    await env.BLOBS.put(args.key, body);
    await env.SHELL.run(`rm -f ${q(file)}`);
    return {};
  },
});

/** Installs an APK, from the blob `key` of this app's artifact or by its URL, granting what it asks for. */
export const installApk = mutation({
  internal: true,
  args: { type: "object", required: ["id"], properties: { id: { type: "string" }, key: { type: "string" }, url: { type: "string" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    const file = `${args.folder ?? env.FILES.folder}/install-${crypto.randomUUID()}.apk`;
    try {
      if (args.key !== undefined) {
        const stored = await env.BLOBS.get(args.key);
        if (!stored) throw new RefusedError("The uploaded APK wasn't found. Send it with the upload tool first.");
        await env.FILES.write(file, stored.body, { kind: "file", name: "install.apk" });
      } else if (args.url !== undefined) {
        const got = await env.SHELL.run(`curl -fsSL --max-time 300 -o ${q(file)} ${q(args.url)}`, { timeout: 300 });
        if (got.exit !== 0) throw new Error(`Couldn't download the APK: ${got.stderr.trim()}`);
      }
      return { said: (await adb_(env, args.id, ["install", "-r", "-g", file], 600, args.folder)).stdout.trim() };
    } finally {
      await env.SHELL.run(`rm -f ${q(file)}`);
    }
  },
});

/** Streams the phone's screen as WebRTC video to the app whose SDP offer `request` has: this machine's sender, with scrcpy's server for its source, answers it and carries on by itself until the app goes. Gives the SDP answer. */
export const stream = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["id", "request"],
    properties: { id: { type: "string" }, request: { type: "object" } },
  },
  handler: async (args, env: Env<"SHELL" | "FILES" | "DEVICE">) => {
    const home = await sdk(env);
    const request = args.request as { offer: string; iceServers: JsonObject[]; sender: Record<string, { url: string; sha256: string }> };
    const arch = (await env.SHELL.run("uname -m")).stdout.trim();
    const sender = request.sender[`linux-${arch}`];
    if (!sender) throw new Error(`WebRTC has no sender for linux-${arch}`);
    const program = `${env.FILES.folder}/stream-${sender.sha256}`;
    await downloaded(env, sender.url, sender.sha256, program);
    const server = `${env.FILES.folder}/scrcpy-server-v${SCRCPY}`;
    await downloaded(env, `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY}/scrcpy-server-v${SCRCPY}`, SCRCPY_SHA256, server);
    await adb_(env, args.id, ["push", server, "/data/local/tmp/scrcpy-server.jar"], 30);
    const config = `${env.FILES.folder}/stream-${crypto.randomUUID()}.json`;
    const source = { kind: "scrcpy", adb: `${home}/platform-tools/adb`, serial: await serial(env, args.id), version: SCRCPY };
    const body = JSON.stringify({ offer: request.offer, iceServers: request.iceServers, log: `${env.FILES.folder}/stream.log`, source });
    await env.FILES.write(config, new Response(body).body!, { kind: "file", name: "stream.json" });
    const ran = await env.SHELL.run(`${q(program)} ${q(config)}`, { timeout: 30 });
    if (ran.exit !== 0) throw new Error(`Couldn't stream its screen: ${ran.stderr.trim()}`);
    return { answer: ran.stdout };
  },
});

// ---- On the server ----

interface Machine_ {
  readonly id: string;
  readonly name: string;
  readonly folder?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const said = (why: unknown) => (why instanceof Error ? why.message : String(why));

/** Asks a machine, its name first in what went wrong. */
function ask<T>(env: Env<"DEVICES">, machine: Machine_, tool: string, args: JsonObject = {}): Promise<T> {
  return env.DEVICES.call<T>(machine.id, tool, args).catch((why: unknown) => {
    if (why instanceof RefusedError) throw why;
    throw new RefusedError(`${machine.name}: ${said(why)}`);
  });
}

// The caller's Linux machines that are up and can run emulators, each asked together: one that doesn't answer in
// time has none. `lacks` is what the others miss, by name.
async function machines(env: Env<"DEVICES">): Promise<{ ready: Machine_[]; lacks: Record<string, string>; off: Machine_[] }> {
  const all = (await env.DEVICES.list()).filter((d) => d.os === "linux");
  const ready: Machine_[] = [];
  const lacks: Record<string, string> = {};
  await Promise.all(
    all
      .filter((d) => d.online)
      .map(async (d) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const about = await Promise.race([
            env.DEVICES.call<{ lacks: string | null; folder: string }>(d.id, "about"),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("its app didn't answer")), 5000);
            }),
          ]);
          if (about.lacks === null) ready.push({ id: d.id, name: d.name, folder: about.folder });
          else lacks[d.name] = about.lacks;
        } catch (why) {
          lacks[d.name] = said(why);
        } finally {
          clearTimeout(timer);
        }
      }),
  );
  return { ready, lacks, off: all.filter((d) => !d.online).map((d) => ({ id: d.id, name: d.name })) };
}

interface Shown extends Row {
  state: State;
  machineName: string;
}

/** The emulators this subject has, each in its state, on every machine that answers; and why each machine that didn't couldn't. */
async function emulators(env: Env<"DB" | "DEVICES">): Promise<{ shown: Shown[]; failed: Record<string, string> }> {
  const rows = env.DB.sql.exec<Row>("select * from emulators order by created").toArray();
  const { ready, lacks } = await machines(env);
  const failed: Record<string, string> = {};
  const shown: Shown[] = [];
  const names = new Map((await env.DEVICES.list()).map((d) => [d.id, d.name]));
  await Promise.all(
    ready.map(async (machine) => {
      const mine = rows.filter((r) => r.machine === machine.id);
      if (mine.length === 0) return;
      try {
        const running = await ask<Record<string, "running" | "stopping">>(env, machine, "states");
        for (const row of mine) {
          const stale = row.kept !== null && Date.now() - (row.kept_at ?? 0) > KEPT_FOR_MS;
          const kept = stale ? null : row.kept;
          const state = kept ?? running[row.id] ?? "stopped";
          shown.push({ ...row, state, step: state === "starting" ? row.step : null, why: state === "stopped" ? row.why : null, machineName: names.get(machine.id) ?? machine.name });
        }
      } catch (why) {
        failed[machine.name] = said(why).replace(`${machine.name}: `, "");
      }
    }),
  );
  for (const [name, why] of Object.entries(lacks)) if (rows.some((r) => names.get(r.machine) === name)) failed[name] = why;
  shown.sort((a, b) => a.created - b.created);
  return { shown, failed };
}

const present = (e: Shown) => ({
  name: e.name,
  description: e.description,
  state: e.state,
  step: e.step,
  why: e.why,
  machine: e.machineName,
  by: e.by,
  created: e.created,
  last_used: e.last_used,
});

const unanswered = (failed: Record<string, string>) =>
  Object.keys(failed).length === 0 ? "" : `. ${Object.entries(failed).map(([machine, why]) => `${machine} didn't answer: ${why}`).join("; ")}`;

async function emulator(env: Env<"DB" | "DEVICES">, name: string): Promise<{ e: Shown; machine: Machine_ }> {
  const { shown, failed } = await emulators(env);
  const e = shown.find((s) => s.name === name);
  if (!e) throw new RefusedError(`You have no emulator called ${name}${unanswered(failed)}`);
  return { e, machine: { id: e.machine, name: e.machineName } };
}

/** Takes the emulator one step (`event`, by `STEPS`), with `changes`, and gives its state. */
function step(env: Env<"DB">, e: Shown, event: Event, changes: { step?: string; why?: string } = {}): State {
  const to = STEPS[`${e.state} ${event}`];
  if (to === undefined) throw new RefusedError(refused(e.state, event));
  // Why a start failed is kept until the next step, and only for one that was starting.
  const why = event === "fail" && e.state === "starting" ? (changes.why ?? null) : null;
  const kept = KEPT.includes(to) ? to : null;
  env.DB.sql.exec(
    "update emulators set kept = ?, step = ?, why = ?, kept_at = ? where id = ?",
    kept,
    to === "starting" ? (changes.step ?? e.step) : null,
    why,
    kept === null ? null : Date.now(),
    e.id,
  );
  e.state = to;
  return to;
}

const touch = (env: Env<"DB">, id: string) => void env.DB.sql.exec("update emulators set last_used = ? where id = ?", Date.now(), id);

/** Starts an emulator and waits for Android to have started. */
async function boot(env: Env<"DB" | "DEVICES">, ctx: CallContext, e: Shown, machine: Machine_) {
  step(env, e, "start", { step: "preparing" });
  try {
    ctx.progress(`Starting ${e.name} on ${machine.name}`);
    touch(env, e.id);
    // Preparing is getting Android's SDK and image the first time; booting, once its emulator runs.
    const { port } = await ask<{ port: number }>(env, machine, "launch", { id: e.id });
    env.DB.sql.exec("update emulators set step = 'booting' where id = ?", e.id);
    const since = Date.now();
    let seen = false;
    // Nothing says when Android has started (the outside world doesn't tell), so it's asked every second, for at most five minutes.
    for (;;) {
      const s = await ask<{ running: boolean; booted: boolean; log: string }>(env, machine, "status", { id: e.id, port });
      if (s.booted) break;
      const waited = Date.now() - since;
      if (!s.running && (seen || waited > 10_000)) throw new Error(`Its emulator stopped as it started.\n\n${s.log}`);
      if (waited > 300_000) {
        await ask(env, machine, "kill", { id: e.id });
        throw new Error(`It didn't start in 5 minutes, so it was stopped.\n\n${s.log}`);
      }
      seen ||= s.running;
      await sleep(1000);
    }
    for (const args of [["shell", "svc", "power", "stayon", "true"], ["shell", "input", "keyevent", "KEYCODE_WAKEUP"], ["shell", "wm", "dismiss-keyguard"]])
      await ask(env, machine, "adbCommand", { id: e.id, args, timeout: 10 });
    step(env, e, "started");
  } catch (why) {
    step(env, e, "fail", { why: said(why) });
    throw why;
  }
}

// ---- Tools ----

export const list = query({
  description:
    "The emulators you can use, on every machine: each one's name, state (stopped, starting, running, stopping, removing), machine, what it's for, who created it, and when it was created and last used (ms since 1970). A machine that didn't answer is in `failed`, with why.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { emulators: { type: "array", items: listed }, failed: failedSchema }, required: ["emulators", "failed"] },
  handler: async (_args, env: Env<"DB" | "DEVICES">) => {
    const { shown, failed } = await emulators(env);
    return { emulators: shown.map(present), failed };
  },
});

export const emulatorOne = query({
  name: "emulator",
  description: "One emulator, as `list` gives it: its state, what it's doing and why it didn't start. It is the screen of it beside the list, live where it runs: /android-emulator/pixel-1.",
  args: { type: "object", required: ["emulator"], properties: { emulator: emulatorArg } },
  returns: listed,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const e = (await emulators(env)).shown.find((x) => x.name === args.emulator);
    if (!e) throw new RefusedError(`No emulator is called ${args.emulator}`);
    return present(e);
  },
});

export const machinesList = query({
  name: "machines",
  description: "The machines that run emulators, each by the name `create` takes, whether it's on now, and if not when it last was (ms since 1970).",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      machines: {
        type: "array",
        items: {
          type: "object",
          properties: {
            machine: { type: ["string", "null"], description: "What create's machine takes" },
            on: { type: "boolean" },
            last_on: { type: "integer", description: "When it last was, if it's off, in milliseconds since 1970" },
          },
          required: ["machine", "on"],
        },
      },
    },
    required: ["machines"],
  },
  handler: async (_args, env: Env<"DEVICES">) => {
    const { ready, off } = await machines(env);
    return { machines: [...ready.map((m) => ({ machine: m.name, on: true })), ...off.map((m) => ({ machine: m.name, on: false }))] };
  },
});

export const create = mutation({
  description:
    "Create an Android emulator (Android 16 with Google Play, a Pixel 8's screen) and start it, which takes a minute or two; the first on a machine may install the Android SDK first, which takes longer. Gives it as `list` does.",
  args: {
    type: "object",
    required: ["name", "description"],
    properties: {
      name: { type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "its name, unique among yours" },
      description: { type: "string", description: "what it's for, in a few words, for whoever sees it later" },
      machine: { type: "string", description: "the machine to run it on, as `machines` names it; default the first" },
    },
  },
  returns: listed,
  handler: async (args, env: Env<"DB" | "DEVICES">, ctx) => {
    if (env.DB.sql.exec("select 1 from emulators where name = ?", args.name).toArray().length > 0) throw new RefusedError(`You have an emulator called ${args.name} already`);
    const { ready, lacks } = await machines(env);
    if (ready.length === 0)
      throw new RefusedError(
        `No computer runs Android emulators yet. ${Object.entries(lacks).map(([machine, why]) => `${machine}: ${why}.`).join(" ") || "None of your Linux machines with the One App open has what it needs: KVM, pasta and Java."}`,
      );
    const machine = args.machine === undefined ? ready[0]! : ready.find((m) => m.name.toLowerCase() === args.machine!.toLowerCase());
    if (!machine) throw new RefusedError(`None of your machines that run emulators is called ${args.machine}: they're ${ready.map((m) => m.name).join(", ")}.`);
    const id = `${args.name}-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
    const now = Date.now();
    const by = ctx.caller.kind === "person" ? ctx.caller.user : ctx.subject;
    env.DB.sql.exec(
      "insert into emulators (id, name, description, machine, by, created, last_used, kept, step, kept_at) values (?, ?, ?, ?, ?, ?, ?, 'starting', 'preparing', ?)",
      id, args.name, args.description, machine.id, by, now, now, now,
    );
    try {
      ctx.progress(`Preparing ${args.name} on ${machine.name}`);
      await ask(env, machine, "makeAvd", { id });
    } catch (why) {
      env.DB.sql.exec("delete from emulators where id = ?", id);
      throw why;
    }
    const row = env.DB.sql.exec<Row>("select * from emulators where id = ?", id).one();
    const e: Shown = { ...row, state: "stopped", machineName: machine.name };
    await boot(env, ctx, e, machine);
    await ask(env, machine, "chromeFirstRun", { id });
    return present((await emulator(env, args.name)).e);
  },
});

export const start = mutation({
  description: "Start a stopped emulator, carrying on from where it was when it stopped. Takes up to a minute or two.",
  args: { type: "object", required: ["emulator"], properties: { emulator: emulatorArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES">, ctx) => {
    const { e, machine } = await emulator(env, args.emulator);
    await boot(env, ctx, e, machine);
    return { emulator: args.emulator };
  },
});

export const stop_ = mutation({
  name: "stop",
  description: "Stop an emulator. It saves what it was doing, and `start` carries on from there.",
  args: { type: "object", required: ["emulator"], properties: { emulator: emulatorArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { e, machine } = await emulator(env, args.emulator);
    if (step(env, e, "stop") === "stopping") await ask(env, machine, "saveAndStop", { id: e.id });
    return { emulator: args.emulator };
  },
});

export const remove = mutation({
  description: "Remove an emulator and everything on it, for good.",
  args: { type: "object", required: ["emulator"], properties: { emulator: emulatorArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { e, machine } = await emulator(env, args.emulator);
    step(env, e, "remove");
    try {
      await ask(env, machine, "removeAvd", { id: e.id });
    } catch (why) {
      step(env, e, "fail");
      throw why;
    }
    step(env, e, "removed");
    env.DB.sql.exec("delete from emulators where id = ?", e.id);
    return { emulator: args.emulator };
  },
});

export const install_ = mutation({
  name: "install",
  description: "Install an app on a running emulator from its APK, granting what it asks for. Give the APK as an upload, or its url.",
  args: {
    type: "object",
    required: ["emulator"],
    properties: {
      emulator: emulatorArg,
      apk: { type: "string", format: "upload", description: "the APK, uploaded" },
      url: { type: "string", description: "or a URL to download the APK from" },
    },
  },
  returns: {
    type: "object",
    properties: { emulator: { type: "string" }, said: { type: "string", description: "What installing it said" } },
    required: ["emulator", "said"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "BLOBS">) => {
    const { e, machine } = await emulator(env, args.emulator);
    if (args.apk === undefined && args.url === undefined) throw new RefusedError("Give the APK, uploaded, or its url");
    touch(env, e.id);
    try {
      const { said } = await ask<{ said: string }>(env, machine, "installApk", {
        ...(args.apk === undefined ? { id: e.id, url: args.url! } : { id: e.id, key: args.apk }),
        ...(machine.folder && { folder: machine.folder }),
      });
      return { emulator: args.emulator, said };
    } finally {
      if (args.apk !== undefined) await env.BLOBS.delete(args.apk);
    }
  },
});

export const open_url = mutation({
  description: "Open a URL on a running emulator, in the app for it or the browser (Chrome).",
  args: { type: "object", required: ["emulator", "url"], properties: { emulator: emulatorArg, url: { type: "string", description: "the URL, like https://example.com or myapp://home" } } },
  returns: { type: "object", properties: { emulator: { type: "string" }, url: { type: "string" } }, required: ["emulator", "url"] },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { e, machine } = await emulator(env, args.emulator);
    touch(env, e.id);
    await adbOk(env, machine, e.id, ["shell", `am start -a android.intent.action.VIEW -d ${q(args.url)}`], 30);
    return { emulator: args.emulator, url: args.url };
  },
});

/** adb's answer, or what went wrong as its own words: a stop that's `-1` says it stopped answering. */
async function adbOk(env: Env<"DEVICES">, machine: Machine_, id: string, args: readonly string[], timeout: number): Promise<Ran> {
  const ran = await ask<Ran>(env, machine, "adbCommand", { id, args: [...args], timeout });
  if (ran.exit === -1) throw new Error(`It stopped answering.\n\nadb had no answer in ${timeout} s. \`stop\` and \`start\` it if it stays so.`);
  if (ran.exit !== 0) throw new Error((ran.stderr + "\n" + ran.stdout).trim());
  return ran;
}

export const shell = mutation({
  description:
    "Run a command in a running emulator's shell (adb shell), as its shell user, and wait for it: `logcat -d -t 200` for its log, `pm list packages -3` for the apps installed, `am force-stop <package>`. Gives { exit, stdout, stderr }, the last 64 KB of each.",
  args: {
    type: "object",
    required: ["emulator", "command"],
    properties: {
      emulator: emulatorArg,
      command: { type: "string", description: "the command line" },
      timeout: { type: "integer", minimum: 1, maximum: 600, description: "seconds to wait, 1 to 600; default 60" },
    },
  },
  returns: {
    type: "object",
    properties: {
      exit: { type: "integer", description: "0 when it worked, -1 once its timeout passed" },
      stdout: { type: "string" },
      stderr: { type: "string" },
    },
    required: ["exit", "stdout", "stderr"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { e, machine } = await emulator(env, args.emulator);
    touch(env, e.id);
    return ask<Ran>(env, machine, "adbCommand", { id: e.id, args: ["shell", args.command], timeout: args.timeout ?? 60 });
  },
});

// Computer Use's actions, as Android's `input` takes them: each a list of its words, run one after another.
type Inputs = { x?: number; y?: number; button?: "left" | "right" | "middle"; path?: readonly { x: number; y: number }[]; direction?: "up" | "down" | "left" | "right"; amount?: number; text?: string; keys?: string };

function inputs(action: string, a: Inputs): string[][] {
  const { x, y } = a;
  const more = () => new RefusedError(`${action} needs more: Computer Use's tools say what each action takes`);
  const at = () => {
    if (x === undefined || y === undefined) throw more();
    return { x, y };
  };
  switch (action) {
    case "click":
      if (a.button === "middle") return [["keyevent", "KEYCODE_HOME"]];
      if (a.button === "right") return [["swipe", `${at().x}`, `${at().y}`, `${at().x}`, `${at().y}`, "800"]];
      return [["tap", `${at().x}`, `${at().y}`]];
    case "double_click":
      return [["tap", `${at().x}`, `${at().y}`], ["tap", `${at().x}`, `${at().y}`]];
    case "drag": {
      const [first, ...rest] = a.path ?? [];
      if (!first || rest.length === 0) throw more();
      const last = rest[rest.length - 1]!;
      if (rest.length === 1) return [["swipe", `${first.x}`, `${first.y}`, `${last.x}`, `${last.y}`, "400"]];
      return [["motionevent", "DOWN", `${first.x}`, `${first.y}`], ...rest.map((p) => ["motionevent", "MOVE", `${p.x}`, `${p.y}`]), ["motionevent", "UP", `${last.x}`, `${last.y}`]];
    }
    // A scroll is a swipe the other way, as a finger scrolls, a fifth of a phone's height for each step.
    case "scroll": {
      if (a.direction === undefined) throw more();
      const far = 160 * (a.amount ?? 5);
      const d = { up: [0, far], down: [0, -far], left: [far, 0], right: [-far, 0] }[a.direction];
      return [["swipe", `${at().x}`, `${at().y}`, `${Math.max(at().x + d[0]!, 0)}`, `${Math.max(at().y + d[1]!, 0)}`, "500"]];
    }
    // Text as Android's `input text` takes it, which reads %s as a space.
    case "type":
      if (a.text === undefined) throw more();
      return [["text", a.text.replaceAll(" ", "%s")]];
    case "key":
      if (a.keys === undefined) throw more();
      return a.keys.split(/\s+/).filter(Boolean).map(key);
    default:
      throw more();
  }
}

// A key or a combination, as xdotool names them (ctrl+a, Return), as Android's key codes: one alone is a key event,
// more a combination, held together.
const KEYCODES: Record<string, string> = {
  return: "ENTER", enter: "ENTER", backspace: "DEL", delete: "FORWARD_DEL", escape: "BACK", tab: "TAB", space: "SPACE",
  up: "DPAD_UP", down: "DPAD_DOWN", left: "DPAD_LEFT", right: "DPAD_RIGHT", home: "MOVE_HOME", end: "MOVE_END",
  prior: "PAGE_UP", page_up: "PAGE_UP", next: "PAGE_DOWN", page_down: "PAGE_DOWN", ctrl: "CTRL_LEFT", control: "CTRL_LEFT",
  shift: "SHIFT_LEFT", alt: "ALT_LEFT", super: "META_LEFT", back: "BACK", menu: "MENU", app_switch: "APP_SWITCH",
};

function key(combination: string): string[] {
  const codes = combination.split("+").map((name) => {
    const lower = name.toLowerCase();
    return `KEYCODE_${KEYCODES[lower] ?? KEYCODES[lower.replace(/_[lr]$/, "")] ?? lower.replace(/^keycode_/, "").toUpperCase()}`;
  });
  return [codes.length === 1 ? "keyevent" : "keycombination", ...codes];
}

function did(action: string, a: Inputs): string {
  switch (action) {
    case "click":
      return a.button === "right" ? `Long-pressed at ${a.x}, ${a.y}` : a.button === "middle" ? "Pressed Home" : `Tapped at ${a.x}, ${a.y}`;
    case "double_click":
      return `Tapped twice at ${a.x}, ${a.y}`;
    case "drag":
      return `Swiped through ${a.path?.length} points`;
    case "scroll":
      return `Scrolled ${a.direction} ${a.amount ?? 5}`;
    case "type":
      return `Typed ${[...(a.text ?? "")].length} characters`;
    default:
      return `Pressed ${a.keys}`;
  }
}

export const screen = mutation({
  description:
    "Look at or act on an emulator's screen, for Computer Use, whose tools are how agents use a screen: they say what each action takes. A click is a tap, a right click a long press, a drag a swipe, and keys are as xdotool names them (Escape is Back). `stream` is for a person's app to show it as live video over WebRTC: with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}, the screen's.",
  args: {
    type: "object",
    required: ["emulator", "action"],
    properties: {
      emulator: emulatorArg,
      action: { type: "string", enum: ["screenshot", "click", "double_click", "move", "drag", "scroll", "type", "key", "stream"] },
      offer: { type: "string", description: "for stream: the app's SDP offer, with its candidates" },
      x: { type: "integer", minimum: 0 },
      y: { type: "integer", minimum: 0 },
      button: { type: "string", enum: ["left", "right", "middle"] },
      path: { type: "array", minItems: 2, items: { type: "object", required: ["x", "y"], properties: { x: { type: "integer" }, y: { type: "integer" } } } },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 },
      text: { type: "string" },
      keys: { type: "string" },
    },
  },
  returns: {
    type: "object",
    description: "As Computer Use says: a screenshot, what it did, or for stream, the ICE servers or the screen's answer",
    properties: {
      mimeType: { type: "string" },
      size: { type: "integer" },
      done: { type: "string", description: "What it did, in a few words" },
      iceServers: { type: "array", items: { type: "object" } },
      answer: { type: "string", description: "The screen's SDP answer" },
    },
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "BLOBS" | "APPS">) => {
    if (args.action === "move") return { done: "A phone has no pointer to move: nothing to do" };
    // An action that doesn't say enough is refused before its emulator is looked for.
    const played = ["screenshot", "stream"].includes(args.action) ? [] : inputs(args.action, args);
    const { e, machine } = await emulator(env, args.emulator);
    if (args.action === "stream") {
      // Both are given only to whoever reaches the emulator, as everything here is.
      const ice = await env.APPS.call<{ iceServers: JsonObject[] }>("webrtc", "ice_servers", {});
      if (args.offer === undefined) return ice;
      touch(env, e.id);
      const sender = await env.APPS.call("webrtc", "sender", {});
      return ask(env, machine, "stream", { id: e.id, request: { ...ice, offer: args.offer, sender } as JsonObject });
    }
    touch(env, e.id);
    if (args.action === "screenshot") return picture(env, e, machine);
    for (const words of played) await adbOk(env, machine, e.id, ["shell", `input ${words.map(q).join(" ")}`], 30);
    return { done: did(args.action, args) };
  },
});

async function picture(env: Env<"DEVICES" | "BLOBS">, e: Shown, machine: Machine_) {
  const key = `shots/${crypto.randomUUID()}`;
  try {
    await ask(env, machine, "screenshot", { id: e.id, key, ...(machine.folder && { folder: machine.folder }) });
    const png = await env.BLOBS.get(key);
    if (!png) throw new Error("The screenshot didn't arrive.");
    return new Response(await png.arrayBuffer(), { headers: { "content-type": "image/png" } });
  } finally {
    await env.BLOBS.delete(key);
  }
}

/** A screenshot of the emulator, as `screen` takes one, for Computer Use's looks, which only read: it's no use of it. */
export const look = query({
  internal: true,
  args: { type: "object", required: ["emulator"], properties: { emulator: emulatorArg } },
  handler: async (args, env: Env<"DB" | "DEVICES" | "BLOBS">) => {
    const { e, machine } = await emulator(env, args.emulator);
    return picture(env, e, machine);
  },
});

/** Stops each running emulator that's gone unused for two hours, and gives the ones it stopped. */
async function stopIdle(env: Env<"DB" | "DEVICES">) {
  const { shown, failed } = await emulators(env);
  const stopped: { machine: string; name: string }[] = [];
  for (const e of shown) {
    if (e.state !== "running" || Date.now() - e.last_used <= IDLE_MS) continue;
    const machine = { id: e.machine, name: e.machineName };
    try {
      if (step(env, e, "stop") === "stopping") await ask(env, machine, "saveAndStop", { id: e.id });
      stopped.push({ machine: machine.name, name: e.name });
    } catch (why) {
      failed[machine.name] = said(why);
    }
  }
  return { stopped, failed };
}

export const stop_idle = mutation({
  description:
    "Stop each of your running emulators that has gone unused for 2 hours, on each machine. It's called for you every quarter of an hour, and it gives the ones it stopped.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      stopped: {
        type: "array",
        items: { type: "object", properties: { machine: { type: ["string", "null"] }, name: { type: "string" } }, required: ["machine", "name"] },
      },
      failed: failedSchema,
    },
    required: ["stopped", "failed"],
  },
  handler: (_args, env: Env<"DB" | "DEVICES">) => stopIdle(env),
});

// What leaves an emulator running is a person's forgetting, so each subject's idle ones are stopped every quarter hour.
export const idle = schedule({
  cron: "*/15 * * * *",
  description: "Stops the emulators that have gone unused for two hours",
  handler: async (env: Env<"DB" | "DEVICES">) => void (await stopIdle(env)),
});

// Computer Use asks for the caller's screens: each running emulator of theirs is one, called what it is, and acted on with `screen`.
export const screens = onHook({
  hook: "computer-use.screens",
  handler: async (_about, env: Env<"DB" | "DEVICES">) => {
    const { shown, failed } = await emulators(env);
    const out: JsonObject[] = [];
    // The running ones are asked their sizes together.
    await Promise.all(shown.filter((e) => e.state === "running").map(async (e) => {
      const size = await ask<Ran>(env, { id: e.machine, name: e.machineName }, "adbCommand", { id: e.id, args: ["shell", "wm", "size"], timeout: 10 }).catch(() => null);
      const m = size?.exit === 0 ? /(\d+)x(\d+)\s*$/.exec(size.stdout.trim()) : null;
      if (!m) return;
      out.push({
        name: e.name,
        description: `${e.description}, an Android emulator on ${e.machineName}`,
        width: Number.parseInt(m[1]!, 10),
        height: Number.parseInt(m[2]!, 10),
        tool: "screen",
        look: "look",
        inputs: { emulator: e.name },
      });
    }));
    out.sort((a, b) => shown.findIndex((e) => e.name === a.name) - shown.findIndex((e) => e.name === b.name));
    return { screens: out, failed };
  },
});
