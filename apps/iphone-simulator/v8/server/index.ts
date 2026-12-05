// iPhone Simulator: iOS Simulators, Xcode's, on the user's Macs with the One App open, each with no window (Simulator,
// the app, is never opened) in the Mac's own device set, called `One: <name>`. What each is (its name, what it's for,
// whose, which Mac) is a row in the app's database, and where it is in its life is what the Mac's `simctl` says
// except while a call is under way (`kept`), which `STEPS` is the rules of. A Mac's side is this app's
// `placement: "device"` functions, asked with `env.DEVICES.call`, running Xcode's `simctl` and idb (fbidb.io).
//
// idb's companion, from idb's own release, pinned here and checked, and its CLI, in a Python of its own made with
// uv, are installed the first time, in this app's folder on the Mac.
import { defineApp, mutation, onHook, query, RefusedError, schedule, type CallContext, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "iphone-simulator",
  title: "iPhone Simulator",
  subtitle: "iPhones on your Mac",
  about: "Runs iPhones in Xcode's Simulator on your Mac, to try apps and sites on. Watch and use one live from any device, and let your AI tap through it.",
  category: "Agent tools",
  icon: "icon.svg",
  requires: { webrtc: "to show a simulator's screen live" },
  migrations: [
    `create table simulators (
       udid text primary key, name text not null unique, description text not null, machine text not null, by text,
       model text not null, ios text not null, created integer not null, last_used integer not null,
       kept text, step text, why text, kept_at integer)`,
  ],
});

type State = "stopped" | "starting" | "running" | "stopping" | "removing" | "gone";
type Event = "start" | "started" | "fail" | "stop" | "stopped" | "remove" | "removed";

// A simulator's states, by the state it's in and what happens. `fail` is a start or removal that couldn't finish,
// `stopped` a stop that's over, however it went.
const STEPS: Record<string, State> = {
  "stopped start": "starting",
  "starting started": "running",
  "starting fail": "stopped",
  "starting stop": "stopping",
  "running stop": "stopping",
  "stopping stop": "stopping",
  "stopped stop": "stopped",
  "stopping started": "stopping",
  "stopping fail": "stopping",
  "stopped fail": "stopped",
  "stopping stopped": "stopped",
  "stopped stopped": "stopped",
  "stopped remove": "removing",
  "starting remove": "removing",
  "running remove": "removing",
  "stopping remove": "removing",
  "gone remove": "removing",
  "removing removed": "stopped",
  "removing fail": "stopped",
};
// The states a row keeps while a call is under way, as simctl can't say them.
const KEPT: readonly State[] = ["starting", "stopping", "removing"];
// A call can die with its server, leaving its state kept: it's let go after the longest a start, stop or removal takes.
const KEPT_FOR_MS = 15 * 60 * 1000;
const IDLE_MS = 2 * 60 * 60 * 1000;

function refused(was: State, event: Event) {
  if (was === "removing") return "It's being removed.";
  if (was === "gone") return "It's gone from Xcode, deleted outside the One App. `remove` takes it off the list.";
  if (event === "start") {
    if (was === "starting") return "It's starting already.";
    if (was === "running") return "It's running already.";
    if (was === "stopping") return "It's still stopping. Start it once it's stopped.\n\n`list` says when it is.";
  }
  return `It can't ${event} while it's ${was}.`;
}

interface Row extends Record<string, string | number | null> {
  udid: string;
  name: string;
  description: string;
  machine: string;
  by: string | null;
  model: string;
  ios: string;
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
    model: { type: "string" },
    ios: { type: "string" },
    state: { type: "string", enum: ["stopped", "starting", "running", "stopping", "removing", "gone"] },
    step: { type: ["string", "null"], enum: ["booting", "connecting", null], description: "While it's starting: booting iOS, or connecting to its screen" },
    why: { type: ["string", "null"], description: "Why it couldn't start, when it's stopped for that" },
    machine: { type: ["string", "null"] },
    by: { type: ["string", "null"], description: "Who created it" },
    created: { type: "integer", description: "In milliseconds since 1970" },
    last_used: { type: "integer", description: "In milliseconds since 1970" },
  },
  required: ["name", "description", "state", "step", "why", "machine", "by", "created", "last_used"],
} as const;

const simulatorArg = { type: "string", description: "the simulator, by its name" } as const;
const named = { type: "object", properties: { simulator: { type: "string" } }, required: ["simulator"] } as const;

// ---- On the Mac ----

const IDB = "1.7.8";
const COMPANION_SHA256 = "44369a2df0b62e3a1764de61bd09280999c7e9b27ea8f20bff1ea3a9db0302a2";
// idb's CLI isn't on PyPI past 1.7.7: it's the wheel on the same release.
const CLI_SHA256 = "ed8557a4c54ffee53006c1fe63f070cda567949312ab24be56faf987c5a3d04b";

/** A word for a shell. */
const q = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };
type Mac = Env<"SHELL" | "FILES">;

/** Runs `command` on this Mac: what went wrong is its own words, its last line. */
async function sh(env: Mac, command: string, timeout = 60, what = command.split(" ")[0]!): Promise<string> {
  const ran = await env.SHELL.run(command, { timeout });
  if (ran.exit === -1) throw new Error(`${what} took longer than ${timeout} s`);
  if (ran.exit !== 0) throw new Error(`${what}: ${(ran.stderr + ran.stdout).trim().slice(-2000)}`);
  return ran.stdout;
}

const simctl = (env: Mac, args: readonly string[], timeout = 60) => sh(env, `xcrun simctl ${args.map(q).join(" ")}`, timeout, `simctl ${args[0]}`);

interface Device {
  readonly udid: string;
  readonly state: string;
}

async function devices(env: Mac): Promise<Record<string, Device>> {
  const all = (JSON.parse(await simctl(env, ["list", "--json", "devices"], 30)) as { devices: Record<string, Device[]> }).devices;
  return Object.fromEntries(Object.values(all).flat().map((d) => [d.udid, d]));
}

/** idb's command, with its companion, installed the first time: the companion from idb's release on GitHub, checked, and idb's CLI in a Python of its own. idb starts a companion for a simulator the first time it's asked about it, with no options of ours, so it's started through a script that adds one: it ends once its simulator shuts down. */
async function idb(env: Mac): Promise<{ idb: string; started: string }> {
  const tools = `${env.FILES.folder}/idb`;
  const dir = `${tools}/idb-companion-${IDB}`;
  const companion = `${dir}/idb_companion`;
  const started = `${dir}/companion`;
  if ((await env.SHELL.run(`[ -e ${q(companion)} ]`)).exit !== 0) {
    const unpacking = `${dir}.unpacking`;
    const url = `https://github.com/facebook/idb/releases/download/v${IDB}/idb-companion.macos-arm64.tar.gz`;
    await sh(
      env,
      `set -e; rm -rf ${q(unpacking)}; mkdir -p ${q(unpacking)}; curl -fsSL --max-time 300 -o ${q(`${unpacking}/companion.tar.gz`)} ${q(url)}; echo ${q(`${COMPANION_SHA256}  ${unpacking}/companion.tar.gz`)} | shasum -a 256 -c - >/dev/null; tar -xzf ${q(`${unpacking}/companion.tar.gz`)} -C ${q(unpacking)}; rm ${q(`${unpacking}/companion.tar.gz`)}; printf '#!/bin/sh\\nexec %s "$@" --terminate-offline true\\n' ${q(q(companion))} >${q(`${unpacking}/companion`)}; chmod 755 ${q(`${unpacking}/companion`)}; mv ${q(unpacking)} ${q(dir)}`,
      300,
      "idb's companion",
    );
  }
  const venv = `${tools}/venv`;
  if ((await env.SHELL.run(`[ -e ${q(`${venv}/idb-${IDB}`)} ]`)).exit !== 0) {
    const uv = (await env.SHELL.run(`command -v uv || ls "$HOME/.local/bin/uv" /opt/homebrew/bin/uv "$HOME/.cargo/bin/uv" 2>/dev/null | head -1`)).stdout.trim();
    if (!uv) throw new Error("This Mac has no uv, which idb is installed with: https://docs.astral.sh/uv/ installs it");
    const cli = `https://github.com/facebook/idb/releases/download/v${IDB}/fb_idb-${IDB}-py3-none-any.whl#sha256=${CLI_SHA256}`;
    await sh(env, `rm -rf ${q(venv)}; ${q(uv)} venv --quiet --python 3.12 ${q(venv)} && ${q(uv)} pip install --quiet --python ${q(`${venv}/bin/python`)} ${q(`fb-idb @ ${cli}`)} && touch ${q(`${venv}/idb-${IDB}`)}`, 300, "installing idb");
  }
  return { idb: `${q(`${venv}/bin/idb`)} --companion-path ${q(started)}`, started };
}

/** Its screen as idb describes it: its size in pixels, and its points for each pixel; `null` where idb can't reach it. */
async function describe(env: Mac, udid: string): Promise<{ width: number; height: number; points: number } | null> {
  const ran = await env.SHELL.run(`${(await idb(env)).idb} describe --json --udid ${q(udid)}`, { timeout: 30 });
  if (ran.exit !== 0) return null;
  const d = (JSON.parse(ran.stdout) as { screen_dimensions?: { width: number; height: number; width_points: number } }).screen_dimensions;
  return d?.width ? { width: d.width, height: d.height, points: d.width_points / d.width } : null;
}

const udidArg = { type: "object", required: ["udid"], properties: { udid: { type: "string" } } } as const;

/** Whether this Mac can run simulators: Xcode's tools are here. */
export const about = query({
  internal: true,
  args: { type: "object" },
  placement: "device",
  handler: async (_args, env: Env<"SHELL" | "DEVICE">) => {
    const xcode = await env.SHELL.run("xcrun --find simctl");
    return { lacks: xcode.exit === 0 ? null : "Xcode's simctl isn't here: install Xcode" };
  },
});

/** Each simulator of this Mac's device set, by its udid, in the state simctl says. */
export const states = query({
  internal: true,
  args: { type: "object" },
  placement: "device",
  handler: async (_args, env: Env<"SHELL" | "FILES">) => Object.fromEntries(Object.values(await devices(env)).map((d) => [d.udid, d.state])),
});

/** Makes a simulator of the newest iPhone Pro on the newest iOS this Mac's Xcode has. */
export const createDevice = mutation({
  internal: true,
  args: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    interface Type {
      readonly name: string;
      readonly identifier: string;
    }
    const runtimes = (
      JSON.parse(await simctl(env, ["list", "--json", "runtimes"])) as { runtimes: { platform: string; isAvailable: boolean; version: string; identifier: string; supportedDeviceTypes: Type[] }[] }
    ).runtimes.filter((r) => r.platform === "iOS" && r.isAvailable);
    if (runtimes.length === 0) throw new Error("Xcode here has no iOS runtime to make one with: Xcode › Settings › Components adds one");
    const version = (v: string) => v.split(".").map(Number);
    const runtime = runtimes.reduce((a, b) => {
      const [x, y] = [version(a.version), version(b.version)];
      for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0) ? a : b;
      return a;
    });
    const pros = runtime.supportedDeviceTypes.flatMap((t) => {
      const m = /^iPhone (\d+) Pro$/.exec(t.name);
      return m ? [{ n: Number(m[1]), type: t }] : [];
    });
    if (pros.length === 0) throw new Error(`iOS ${runtime.version} here runs no iPhone Pro`);
    const kind = pros.reduce((a, b) => (b.n > a.n ? b : a)).type;
    const udid = (await simctl(env, ["create", `One: ${args.name}`, kind.identifier, runtime.identifier])).trim();
    return { udid, model: kind.name, ios: runtime.version };
  },
});

/** Boots it and waits until it has. */
export const boot = mutation({
  internal: true,
  args: udidArg,
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const booted = await env.SHELL.run(`xcrun simctl boot ${q(args.udid)}`, { timeout: 120 });
    if (booted.exit !== 0 && !booted.stderr.includes("current state: Booted")) throw new Error(booted.stderr.trim());
    await simctl(env, ["bootstatus", args.udid, "-b"], 540);
    return {};
  },
});

/** Connects idb to its screen, once it has booted. idb remembers each simulator's companion and keeps asking one that's gone, as each is once its simulator shuts down, rather than starting another: it's told to forget it. */
export const connect = mutation({
  internal: true,
  args: udidArg,
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await env.SHELL.run(`${(await idb(env)).idb} disconnect ${q(args.udid)}`, { timeout: 30 });
    if (!(await describe(env, args.udid))) throw new Error("idb couldn't reach it");
    return {};
  },
});

async function shutdown(env: Mac, udid: string) {
  const ran = await env.SHELL.run(`xcrun simctl shutdown ${q(udid)}`, { timeout: 120 });
  if (ran.exit !== 0 && !ran.stderr.includes("current state: Shutdown")) throw new Error(ran.stderr.trim());
}

export const shutDown = mutation({
  internal: true,
  args: udidArg,
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await shutdown(env, args.udid);
    return {};
  },
});

export const deleteDevice = mutation({
  internal: true,
  args: udidArg,
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    if (args.udid in (await devices(env))) {
      await shutdown(env, args.udid);
      await simctl(env, ["delete", args.udid]);
    }
    return {};
  },
});

/** Its screen, as a PNG in its own pixels, put in this app's artifact as `key`. */
export const screenshot = mutation({
  internal: true,
  args: { type: "object", required: ["udid", "key"], properties: { udid: { type: "string" }, key: { type: "string" } } },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    const file = `${env.FILES.folder}/shot-${args.udid}.png`;
    await simctl(env, ["io", args.udid, "screenshot", "--type=png", file], 30);
    const { body } = await env.FILES.read(file);
    await env.BLOBS.put(args.key, body);
    await env.SHELL.run(`rm -f ${q(file)}`);
    return {};
  },
});

/** Computer Use's action as idb's `ui` plays, each a list of words, those `px:<n>` pixels, which idb takes as points. */
export const act = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["udid", "plays"],
    properties: { udid: { type: "string" }, plays: { type: "array", items: { type: "array", items: { type: "string" } } } },
  },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const screen = await describe(env, args.udid);
    if (!screen) throw new RefusedError("It isn't running.\n\n`start` starts it.");
    const { idb: command } = await idb(env);
    for (const play of args.plays) {
      const words = play.map((w) => (w.startsWith("px:") ? `${Math.round(Number(w.slice(3)) * screen.points)}` : w));
      const ran = await env.SHELL.run(`${command} ui ${words.map(q).join(" ")} --udid ${q(args.udid)}`, { timeout: 60 });
      if (ran.exit !== 0) throw new Error(`idb: ${(ran.stderr + ran.stdout).trim().slice(-2000)}`);
    }
    return {};
  },
});

export const openOnMac = mutation({
  internal: true,
  args: { type: "object", required: ["udid", "url"], properties: { udid: { type: "string" }, url: { type: "string" } } },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await simctl(env, ["openurl", args.udid, args.url]);
    return {};
  },
});

/** An app built for the simulator, its .app zipped: the blob `key` of this app's artifact, or by its `url`. */
export const installApp = mutation({
  internal: true,
  args: { type: "object", required: ["udid"], properties: { udid: { type: "string" }, key: { type: "string" }, url: { type: "string" } } },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    const work = `${env.FILES.folder}/install-${crypto.randomUUID()}`;
    try {
      await sh(env, `mkdir -p ${q(work)}`);
      const zip = `${work}/app.zip`;
      if (args.key !== undefined) {
        const stored = await env.BLOBS.get(args.key);
        if (!stored) throw new RefusedError("The uploaded app wasn't found. Send it with the upload tool first.");
        await env.FILES.write(zip, stored.body, { kind: "file", name: "app.zip" });
      } else if (args.url !== undefined) {
        await sh(env, `curl -fsSL --max-time 300 -o ${q(zip)} ${q(args.url)}`, 300, "downloading it");
      }
      // ditto is how a Mac unzips an app, keeping what a bundle needs (its links, its signature's attributes).
      if ((await env.SHELL.run(`ditto -x -k ${q(zip)} ${q(`${work}/app`)}`, { timeout: 120 })).exit !== 0) throw new Error("couldn't unzip it: zip the .app built for the simulator");
      const found = (await env.SHELL.run(`find ${q(`${work}/app`)} -name '*.app' -prune -print | awk '{ print length, $0 }' | sort -n | head -1 | cut -d' ' -f2-`)).stdout.trim();
      if (!found) throw new Error("There's no .app in it: zip the .app built for the simulator");
      await simctl(env, ["install", args.udid, found], 300);
      return { said: `Installed ${found.split("/").pop()}` };
    } finally {
      await env.SHELL.run(`rm -rf ${q(work)}`);
    }
  },
});

/** Each of these simulators' screens as `describe` gives it, for the ones idb reaches. */
export const screens = query({
  internal: true,
  args: { type: "object", required: ["udids"], properties: { udids: { type: "array", items: { type: "string" } } } },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const out: Record<string, { width: number; height: number }> = {};
    for (const udid of args.udids) {
      const d = await describe(env, udid);
      if (d) out[udid] = { width: d.width, height: d.height };
    }
    return out;
  },
});

/** Streams its screen as WebRTC video to the app whose SDP offer `request` has, with WebRTC's sender for a Mac, its source idb's companion: the sender answers it and carries on by itself until the app goes. Gives the SDP answer. */
export const stream = mutation({
  internal: true,
  args: { type: "object", required: ["udid", "request"], properties: { udid: { type: "string" }, request: { type: "object" } } },
  placement: "device",
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const request = args.request as { offer: string; iceServers: JsonObject[]; sender: Record<string, { url: string; sha256: string }> };
    const { started } = await idb(env);
    const screen = await describe(env, args.udid);
    if (!screen) throw new RefusedError("It isn't running.\n\n`start` starts it.");
    const sender = request.sender["macos-aarch64"];
    if (!sender) throw new Error("WebRTC has no sender for macos-aarch64");
    const program = `${env.FILES.folder}/stream-${sender.sha256}`;
    await sh(
      env,
      `[ -e ${q(program)} ] || { curl -fsSL --max-time 300 -o ${q(`${program}.part`)} ${q(sender.url)} && echo ${q(`${sender.sha256}  ${program}.part`)} | shasum -a 256 -c - >/dev/null && chmod 755 ${q(`${program}.part`)} && mv ${q(`${program}.part`)} ${q(program)}; }`,
      300,
      `${sender.url} isn't the file expected`,
    );
    const config = `${env.FILES.folder}/stream-${crypto.randomUUID()}.json`;
    const source = { kind: "idb", companion: started, udid: args.udid, points: screen.points };
    const body = JSON.stringify({ offer: request.offer, iceServers: request.iceServers, log: `${env.FILES.folder}/stream.log`, source });
    await env.FILES.write(config, new Response(body).body!, { kind: "file", name: "stream.json" });
    const ran = await env.SHELL.run(`${q(program)} ${q(config)}`, { timeout: 30 });
    if (ran.exit !== 0) throw new Error(`Couldn't stream its screen: ${ran.stderr.trim().slice(-2000)}`);
    return { answer: ran.stdout };
  },
});

// ---- On the server ----

interface Machine {
  readonly id: string;
  readonly name: string;
}

const said = (why: unknown) => (why instanceof Error ? why.message : String(why));

/** Asks a Mac, its name first in what went wrong. */
function ask<T>(env: Env<"DEVICES">, mac: Machine, tool: string, args: JsonObject = {}): Promise<T> {
  return env.DEVICES.call<T>(mac.id, tool, args).catch((why: unknown) => {
    if (why instanceof RefusedError) throw why;
    throw new RefusedError(`${mac.name}: ${said(why)}`);
  });
}

// The caller's Macs with the One App open that have Xcode, each asked together: one that doesn't answer in time has none.
async function macs(env: Env<"DEVICES">): Promise<{ ready: Machine[]; lacks: Record<string, string> }> {
  const all = (await env.DEVICES.list()).filter((d) => d.os === "macos" && d.online);
  const ready: Machine[] = [];
  const lacks: Record<string, string> = {};
  await Promise.all(
    all.map(async (d) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const about = await Promise.race([
          env.DEVICES.call<{ lacks: string | null }>(d.id, "about"),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("its app didn't answer")), 5000);
          }),
        ]);
        if (about.lacks === null) ready.push({ id: d.id, name: d.name });
        else lacks[d.name] = about.lacks;
      } catch (why) {
        lacks[d.name] = said(why);
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return { ready, lacks };
}

interface Shown extends Row {
  state: State;
  machineName: string;
}

// A simulator's state, as its Mac's simctl says it.
const simctlState = (state: string | undefined): State => (state === "Booted" ? "running" : state === "Booting" ? "starting" : state === "Shutting Down" ? "stopping" : state === undefined ? "gone" : "stopped");

/** The simulators this subject has, on each of its Macs with the One App open, each in the state kept for it, or else the one its Mac says; and why each Mac that didn't answer couldn't. */
async function simulators(env: Env<"DB" | "DEVICES">): Promise<{ shown: Shown[]; failed: Record<string, string> }> {
  const rows = env.DB.sql.exec<Row>("select * from simulators order by created").toArray();
  const { ready, lacks } = await macs(env);
  const failed: Record<string, string> = { ...lacks };
  const shown: Shown[] = [];
  await Promise.all(
    ready.map(async (mac) => {
      const mine = rows.filter((r) => r.machine === mac.id);
      if (mine.length === 0) return;
      try {
        const on = await ask<Record<string, string>>(env, mac, "states");
        for (const row of mine) {
          const stale = row.kept !== null && Date.now() - (row.kept_at ?? 0) > KEPT_FOR_MS;
          const state = (stale ? null : row.kept) ?? simctlState(on[row.udid]);
          shown.push({ ...row, state, step: state === "starting" ? row.step : null, why: state === "stopped" ? row.why : null, machineName: mac.name });
        }
      } catch (why) {
        failed[mac.name] = said(why).replace(`${mac.name}: `, "");
      }
    }),
  );
  shown.sort((a, b) => a.created - b.created);
  return { shown, failed };
}

const present = (s: Shown) => ({
  name: s.name,
  description: s.description,
  model: s.model,
  ios: s.ios,
  state: s.state,
  step: s.step,
  why: s.why,
  machine: s.machineName,
  by: s.by,
  created: s.created,
  last_used: s.last_used,
});

const unanswered = (failed: Record<string, string>) =>
  Object.keys(failed).length === 0 ? "" : `. ${Object.entries(failed).map(([machine, why]) => `${machine} didn't answer: ${why}`).join("; ")}`;

async function simulator(env: Env<"DB" | "DEVICES">, name: string): Promise<{ s: Shown; mac: Machine }> {
  const { shown, failed } = await simulators(env);
  const s = shown.find((x) => x.name === name);
  if (!s) throw new RefusedError(`You have no simulator called ${name}${unanswered(failed)}`);
  return { s, mac: { id: s.machine, name: s.machineName } };
}

/** Takes the simulator one step (`event`, by `STEPS`), with `changes`, and gives its state. */
function step(env: Env<"DB">, s: Shown, event: Event, changes: { step?: string; why?: string } = {}): State {
  const to = STEPS[`${s.state} ${event}`];
  if (to === undefined) throw new RefusedError(refused(s.state, event));
  // Why a start failed is kept until the next step, and only for one that was starting.
  const why = event === "fail" && s.state === "starting" ? (changes.why ?? null) : null;
  const kept = KEPT.includes(to) ? to : null;
  env.DB.sql.exec(
    "update simulators set kept = ?, step = ?, why = ?, kept_at = ? where udid = ?",
    kept,
    to === "starting" ? (changes.step ?? s.step) : null,
    why,
    kept === null ? null : Date.now(),
    s.udid,
  );
  s.state = to;
  return to;
}

const touch = (env: Env<"DB">, udid: string) => void env.DB.sql.exec("update simulators set last_used = ? where udid = ?", Date.now(), udid);

/** Boots it and waits until it has, and until idb's companion for it has started, which takes seconds the first time: Computer Use's list of screens, which asks idb for each, gives an app no longer than that. */
async function start_(env: Env<"DB" | "DEVICES">, ctx: CallContext, s: Shown, mac: Machine) {
  step(env, s, "start", { step: "booting" });
  try {
    ctx.progress(`Booting ${s.name} on ${mac.name}`);
    touch(env, s.udid);
    await ask(env, mac, "boot", { udid: s.udid });
    env.DB.sql.exec("update simulators set step = 'connecting' where udid = ?", s.udid);
    await ask(env, mac, "connect", { udid: s.udid });
    step(env, s, "started");
  } catch (why) {
    step(env, s, "fail", { why: said(why) });
    throw why;
  }
}

/** Shuts it down, and it's `stopping` until it has. */
async function stop_(env: Env<"DB" | "DEVICES">, s: Shown, mac: Machine) {
  if (step(env, s, "stop") === "stopping") {
    try {
      await ask(env, mac, "shutDown", { udid: s.udid });
    } finally {
      step(env, s, "stopped");
    }
  }
}

// ---- Tools ----

export const list = query({
  description:
    "The simulators you can use, on every Mac: each one's name, model, iOS version, state (stopped, starting, running, stopping, removing, gone), machine, what it's for, who created it, and when it was created and last used (ms since 1970). A Mac that didn't answer is in `failed`, with why.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { simulators: { type: "array", items: listed }, failed: failedSchema }, required: ["simulators", "failed"] },
  handler: async (_args, env: Env<"DB" | "DEVICES">) => {
    const { shown, failed } = await simulators(env);
    return { simulators: shown.map(present), failed };
  },
});

export const simulatorOne = query({
  name: "simulator",
  description: "One simulator, as `list` gives it: its state, what it's doing and why it didn't start. It is the screen of it beside the list, live where it runs: /iphone-simulator/iphone-1.",
  args: { type: "object", required: ["simulator"], properties: { simulator: simulatorArg } },
  returns: listed,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const s = (await simulators(env)).shown.find((x) => x.name === args.simulator);
    if (!s) throw new RefusedError(`No simulator is called ${args.simulator}`);
    return present(s);
  },
});

export const machines = query({
  description: "Your Macs with the One App open, which run simulators, each by the name `create` takes.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: { machines: { type: "array", items: { type: "object", properties: { machine: { type: "string", description: "What create's machine takes" } }, required: ["machine"] } } },
    required: ["machines"],
  },
  handler: async (_args, env: Env<"DEVICES">) => ({ machines: (await macs(env)).ready.map((m) => ({ machine: m.name })) }),
});

export const create = mutation({
  description:
    "Create an iOS Simulator, the newest iPhone Pro on the newest iOS the Mac's Xcode has, and boot it, which takes a minute or so; the first on a Mac installs idb first. Gives it as `list` does.",
  args: {
    type: "object",
    required: ["name", "description"],
    properties: {
      name: { type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$", description: "its name, unique among yours" },
      description: { type: "string", description: "what it's for, in a few words, for whoever sees it later" },
      machine: { type: "string", description: "the Mac to run it on, as `machines` names it; default the first" },
    },
  },
  returns: listed,
  handler: async (args, env: Env<"DB" | "DEVICES">, ctx) => {
    if (env.DB.sql.exec("select 1 from simulators where name = ?", args.name).toArray().length > 0) throw new RefusedError(`You have a simulator called ${args.name} already`);
    const { ready } = await macs(env);
    if (ready.length === 0) throw new RefusedError("None of your Macs has the One App open.");
    const mac = args.machine === undefined ? ready[0]! : ready.find((m) => m.name.toLowerCase() === args.machine!.toLowerCase());
    if (!mac) throw new RefusedError(`None of your Macs with the One App open is called ${args.machine}: they're ${ready.map((m) => m.name).join(", ")}.`);
    const made = await ask<{ udid: string; model: string; ios: string }>(env, mac, "createDevice", { name: args.name });
    const now = Date.now();
    env.DB.sql.exec(
      "insert into simulators (udid, name, description, machine, by, model, ios, created, last_used) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      made.udid, args.name, args.description, mac.id, ctx.caller.kind === "person" ? ctx.caller.user : ctx.subject, made.model, made.ios, now, now,
    );
    const row = env.DB.sql.exec<Row>("select * from simulators where udid = ?", made.udid).one();
    await start_(env, ctx, { ...row, state: "stopped", machineName: mac.name }, mac);
    return present((await simulator(env, args.name)).s);
  },
});

export const start = mutation({
  description: "Boot a stopped simulator. Its apps and files are as they were; what was open isn't.",
  args: { type: "object", required: ["simulator"], properties: { simulator: simulatorArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES">, ctx) => {
    const { s, mac } = await simulator(env, args.simulator);
    await start_(env, ctx, s, mac);
    return { simulator: args.simulator };
  },
});

export const stop = mutation({
  description: "Shut a simulator down. Its apps and files stay, and `start` boots it again.",
  args: { type: "object", required: ["simulator"], properties: { simulator: simulatorArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { s, mac } = await simulator(env, args.simulator);
    await stop_(env, s, mac);
    return { simulator: args.simulator };
  },
});

export const remove = mutation({
  description: "Remove a simulator and everything on it, for good.",
  args: { type: "object", required: ["simulator"], properties: { simulator: simulatorArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { s, mac } = await simulator(env, args.simulator);
    step(env, s, "remove");
    try {
      await ask(env, mac, "deleteDevice", { udid: s.udid });
    } catch (why) {
      step(env, s, "fail");
      throw why;
    }
    step(env, s, "removed");
    env.DB.sql.exec("delete from simulators where udid = ?", s.udid);
    return { simulator: args.simulator };
  },
});

export const install = mutation({
  description: "Install an app built for the simulator on a running one: its .app, zipped (`ditto -c -k --keepParent My.app My.zip`), uploaded or by its url.",
  args: {
    type: "object",
    required: ["simulator"],
    properties: {
      simulator: simulatorArg,
      app: { type: "string", format: "upload", description: "the zipped .app, uploaded" },
      url: { type: "string", description: "or a URL to download the zipped .app from" },
    },
  },
  returns: {
    type: "object",
    properties: { simulator: { type: "string" }, said: { type: "string", description: "What installing it said" } },
    required: ["simulator", "said"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "BLOBS">) => {
    const { s, mac } = await simulator(env, args.simulator);
    if (args.app === undefined && args.url === undefined) throw new RefusedError("Give the zipped .app, uploaded, or its url");
    touch(env, s.udid);
    try {
      const { said } = await ask<{ said: string }>(env, mac, "installApp", args.app === undefined ? { udid: s.udid, url: args.url! } : { udid: s.udid, key: args.app });
      return { simulator: args.simulator, said };
    } finally {
      if (args.app !== undefined) await env.BLOBS.delete(args.app);
    }
  },
});

export const open_url = mutation({
  description: "Open a URL on a running simulator, in the app for it or Safari.",
  args: { type: "object", required: ["simulator", "url"], properties: { simulator: simulatorArg, url: { type: "string", description: "the URL, like https://example.com or myapp://home" } } },
  returns: { type: "object", properties: { simulator: { type: "string" }, url: { type: "string" } }, required: ["simulator", "url"] },
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const { s, mac } = await simulator(env, args.simulator);
    touch(env, s.udid);
    await ask(env, mac, "openOnMac", { udid: s.udid, url: args.url });
    return { simulator: args.simulator, url: args.url };
  },
});

// Computer Use's `action` as idb's `ui` plays, each a list of its arguments, a coordinate in the screenshot's pixels as
// `px:<n>`, which the Mac turns into the whole points idb takes: a click is a tap, a right click a long press, a drag
// a swipe, a scroll a swipe the other way.
type Word = string;
type Inputs = { x?: number; y?: number; button?: "left" | "right" | "middle"; path?: readonly { x: number; y: number }[]; direction?: "up" | "down" | "left" | "right"; amount?: number; text?: string; keys?: string };

function plays(action: string, a: Inputs): Word[][] {
  const more = () => new RefusedError(`${action} needs more: Computer Use's tools say what each action takes`);
  const need = (): { x: number; y: number } => {
    if (a.x === undefined || a.y === undefined) throw more();
    return { x: a.x, y: a.y };
  };
  const at = (x: number, y: number): Word[] => [`px:${x}`, `px:${y}`];
  switch (action) {
    case "click": {
      if (a.button === "middle") return [["button", "HOME"]];
      const { x, y } = need();
      return [["tap", ...at(x, y), ...(a.button === "right" ? ["--duration", "1"] : [])]];
    }
    case "double_click": {
      const { x, y } = need();
      return [["tap", ...at(x, y)], ["tap", ...at(x, y)]];
    }
    case "drag": {
      const first = a.path?.[0];
      const last = a.path?.[a.path.length - 1];
      if (!first || !last || a.path!.length < 2) throw more();
      return [["swipe", ...at(first.x, first.y), ...at(last.x, last.y), "--duration", "0.5"]];
    }
    // A scroll is a swipe the other way, as a finger scrolls: 80 pixels for each step, at most 600.
    case "scroll": {
      const { x, y } = need();
      if (a.direction === undefined) throw more();
      const far = Math.min(80 * (a.amount ?? 5), 600);
      const d = { up: [0, far], down: [0, -far], left: [far, 0], right: [-far, 0] }[a.direction];
      return [["swipe", ...at(x, y), ...at(Math.max(x + d[0]!, 0), Math.max(y + d[1]!, 0)), "--duration", "0.3"]];
    }
    case "type":
      if (a.text === undefined) throw more();
      return [["text", a.text]];
    case "key":
      if (a.keys === undefined) throw more();
      return a.keys.split(/\s+/).filter(Boolean).map(key);
    default:
      throw more();
  }
}

// A key or a combination, as xdotool names them (ctrl+a, Return), as idb presses it: the key's USB HID usage, with its
// modifiers. A Mac's ⌘ is idb's --command.
const USAGES: Record<string, number> = {
  return: 40, enter: 40, escape: 41, backspace: 42, tab: 43, space: 44, delete: 76, right: 79, left: 80, down: 81, up: 82,
  home: 74, end: 77, prior: 75, next: 78, page_up: 75, page_down: 78,
};
const MODIFIERS: Record<string, string> = { ctrl: "--control", control: "--control", shift: "--shift", alt: "--option", super: "--command", cmd: "--command" };

function key(combination: string): Word[] {
  const parts = combination.toLowerCase().split("+");
  const name = parts.pop()!;
  const usage =
    USAGES[name] ??
    (/^[a-z]$/.test(name) ? 4 + name.charCodeAt(0) - 97 : /^[1-9]$/.test(name) ? 30 + name.charCodeAt(0) - 49 : name === "0" ? 39 : undefined);
  if (usage === undefined) throw new RefusedError(`idb has no key ${name}`);
  return ["key", ...parts.map((m) => MODIFIERS[m] ?? (() => { throw new RefusedError(`idb has no modifier ${m}`); })()), `${usage}`];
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
    "Look at or act on a simulator's screen, for Computer Use, whose tools are how agents use a screen: they say what each action takes. A click is a tap, a right click a long press, a middle click the Home button, a drag a swipe, and keys are as xdotool names them (super is ⌘). `stream` is for a person's app to show it as live video over WebRTC: with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}, the screen's.",
  args: {
    type: "object",
    required: ["simulator", "action"],
    properties: {
      simulator: simulatorArg,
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
    if (args.action === "move") return { done: "An iPhone has no pointer to move: nothing to do" };
    // An action that doesn't say enough is refused before its simulator is looked for.
    const played = ["screenshot", "stream"].includes(args.action) ? [] : plays(args.action, args);
    const { s, mac } = await simulator(env, args.simulator);
    if (args.action === "stream") {
      // Both are given only to whoever reaches the simulator, as everything here is.
      const ice = await env.APPS.call<{ iceServers: JsonObject[] }>("webrtc", "ice_servers", {});
      if (args.offer === undefined) return ice;
      touch(env, s.udid);
      const sender = await env.APPS.call("webrtc", "sender", {});
      return ask(env, mac, "stream", { udid: s.udid, request: { ...ice, offer: args.offer, sender } as JsonObject });
    }
    touch(env, s.udid);
    if (args.action === "screenshot") return picture(env, s, mac);
    await ask(env, mac, "act", { udid: s.udid, plays: played });
    return { done: did(args.action, args) };
  },
});

// Its screen is a file on its Mac, too big for what a call answers: the Mac puts it in the app's artifact.
async function picture(env: Env<"DEVICES" | "BLOBS">, s: Shown, mac: Machine) {
  const key = `shots/${crypto.randomUUID()}`;
  try {
    await ask(env, mac, "screenshot", { udid: s.udid, key });
    const png = await env.BLOBS.get(key);
    if (!png) throw new Error("The screenshot didn't arrive.");
    return new Response(await png.arrayBuffer(), { headers: { "content-type": "image/png" } });
  } finally {
    await env.BLOBS.delete(key);
  }
}

/** A screenshot of the simulator, as `screen` takes one, for Computer Use's looks, which only read: it's no use of it. */
export const look = query({
  internal: true,
  args: { type: "object", required: ["simulator"], properties: { simulator: simulatorArg } },
  handler: async (args, env: Env<"DB" | "DEVICES" | "BLOBS">) => {
    const { s, mac } = await simulator(env, args.simulator);
    return picture(env, s, mac);
  },
});

/** Shuts down each running simulator that's gone unused for two hours, and gives the ones it shut down. */
async function stopIdle(env: Env<"DB" | "DEVICES">) {
  const { shown, failed } = await simulators(env);
  const stopped: { machine: string; name: string }[] = [];
  for (const s of shown) {
    if (s.state !== "running" || Date.now() - s.last_used <= IDLE_MS) continue;
    const mac = { id: s.machine, name: s.machineName };
    try {
      await stop_(env, s, mac);
      stopped.push({ machine: mac.name, name: s.name });
    } catch (why) {
      failed[mac.name] = said(why);
    }
  }
  return { stopped, failed };
}

export const stop_idle = mutation({
  description:
    "Shut down each of your running simulators that has gone unused for 2 hours, on each of your Macs. Your timer calls it as your first running one would have gone unused that long, and it gives the ones it shut down.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      stopped: { type: "array", items: { type: "object", properties: { machine: { type: ["string", "null"] }, name: { type: "string" } }, required: ["machine", "name"] } },
      failed: failedSchema,
    },
    required: ["stopped", "failed"],
  },
  handler: (_args, env: Env<"DB" | "DEVICES">) => stopIdle(env),
});

// What leaves a simulator running is a person's forgetting, so each subject's idle ones are shut down every quarter hour.
export const idle = schedule({
  cron: "*/15 * * * *",
  description: "Shuts down the simulators that have gone unused for two hours",
  handler: async (env: Env<"DB" | "DEVICES">) => void (await stopIdle(env)),
});

// Computer Use asks for the caller's screens: each running simulator of theirs is one, called what it is, and acted on with `screen`.
export const screens_ = onHook({
  hook: "computer-use.screens",
  handler: async (_about, env: Env<"DB" | "DEVICES">) => {
    const { shown, failed } = await simulators(env);
    const running = shown.filter((x) => x.state === "running");
    // Each Mac is asked once, for all its running simulators, and the Macs together.
    const sizes: Record<string, { width: number; height: number }> = {};
    await Promise.all(
      [...new Set(running.map((s) => s.machine))].map(async (id) => {
        const on = running.filter((s) => s.machine === id);
        try {
          Object.assign(sizes, await ask(env, { id, name: on[0]!.machineName }, "screens", { udids: on.map((s) => s.udid) }));
        } catch (why) {
          failed[on[0]!.machineName] = said(why).replace(`${on[0]!.machineName}: `, "");
        }
      }),
    );
    const out = running.flatMap((s) => {
      const size = sizes[s.udid];
      return size ? [{ name: s.name, description: `${s.description}, an ${s.model} simulator on ${s.machineName}`, width: size.width, height: size.height, tool: "screen", look: "look", inputs: { simulator: s.name } }] : [];
    });
    return { screens: out, failed };
  },
});
