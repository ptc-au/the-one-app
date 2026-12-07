// Containers: Linux containers on the user's Linux machines (their servers), run by Podman through its own CLI as the
// user the One App runs as there: rootless where that's how Podman is set up. A machine's side is this app's
// functions that use a device's bindings, asked with `env.DEVICES.call`. Each container carries labels saying whose it is
// (`one.whose`), what it's called, what it's for, its size, restart policy and who asked for it, so Podman holds all
// of it; the app's own database keeps only each name with the machine its container is on, so a name is taken while
// that machine is off too. An image made with `commit` carries its own `one.whose` and `one.name`. Another network's
// server on the same machine shares its Podman, so each container and image carries which network made it
// (`one.made`), as Compose labels a container with its project, and a network lists, stops and creates from only its
// own. When a container was last used is a file's time in this app's folder on the machine, `used/<its name in Podman>`.
// One more machine, `cloudflare`, isn't a computer of theirs: a Linux sandbox on the network's edge (`edge/worker.ts`), for
// when none of theirs is on and when it's asked for by name. Its containers are in `names` too, with what `list` says of
// them, since nothing else keeps it; it runs commands and holds files, nothing of a desktop, an image of its own, ports or mounts.
import { defineApp, mutation, query, RefusedError, schedule, onHook, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "containers",
  title: "Containers",
  subtitle: "Linux machines when you need one",
  about: "Starts Linux containers on your own machines: somewhere to install, build and try things without touching your devices.",
  category: "Devices",
  icon: "icon.svg",
  // Its data is everyone's together: each person's names for their containers.
  own: "network",
  requires: { webrtc: "to show a container's screen live" },
  vault: true,
  migrations: [
    "create table names (whose text not null, name text not null, machine text not null, primary key (whose, name))",
    "alter table names add column description text",
    "alter table names add column size text",
    "alter table names add column created integer",
  ],
});

const IDLE_MS = 2 * 60 * 60 * 1000;
const REMOVE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
// The most of each of what a command prints that's given back: the end of it, where errors usually are.
const MAX_BYTES = 64 * 1024;
// The most of a file, a screenshot or a response's body that's given back.
const LARGEST = 16 * 1024 * 1024;
const SIZES: Record<string, [string, string]> = { small: ["1", "1g"], medium: ["2", "4g"], large: ["4", "8g"] };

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
    image: { type: "string" },
    state: { type: "string", description: "Podman's: created, running, paused, exited, removing, or unknown while its machine is off" },
    exit_code: { type: "integer", description: "An exited one's, as its command ended" },
    finished: { type: "integer", description: "When an exited one did, in milliseconds since 1970" },
    machine: { type: ["string", "null"] },
    last_on: { type: "integer", description: "When its machine, off now, was last on, in milliseconds since 1970" },
    size: { type: ["string", "null"], description: "small, medium or large" },
    restart: { type: "string", enum: ["no", "on-failure", "always"], description: "Its restart policy" },
    keep: { type: "boolean", description: "Whether it is kept when exited and unused (never auto-removed)" },
    by: { type: ["string", "null"], description: "Who created it" },
    created: { type: "integer", description: "In milliseconds since 1970" },
    last_used: { type: "integer", description: "In milliseconds since 1970" },
    ports: {
      type: "array",
      items: {
        type: "object",
        properties: {
          port: { type: "integer", description: "The container's" },
          host_port: { type: "integer", description: "Where it's published, on the machine's own loopback" },
        },
      },
    },
  },
  required: ["name", "state", "machine"],
} as const;

const containerArg = { type: "string", description: "the container, by its name" } as const;
const named = { type: "object", properties: { container: { type: "string" } }, required: ["container"] } as const;
const ran = {
  type: "object",
  properties: {
    exit: { type: "integer", description: "0 when it worked, -1 once its timeout passed" },
    stdout: { type: "string", description: "Its last 64 KB" },
    stderr: { type: "string", description: "Its last 64 KB" },
  },
  required: ["exit", "stdout", "stderr"],
} as const;
const nameOf = { type: "string", pattern: "^[a-z0-9][a-z0-9_.-]*$" } as const;

// ---- On the machine ----

/** A word for a shell. */
const q = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

type Ran = { readonly exit: number; readonly stdout: string; readonly stderr: string };
type Machine = Env<"SHELL" | "FILES">;

const podman = (env: Machine, args: readonly string[], timeout = 60, vars?: Record<string, string>): Promise<Ran> =>
  env.SHELL.run(`podman ${args.map(q).join(" ")}`, { timeout, env: vars });

// Its last `Error:` line, without the word: what a person reads of what Podman said went wrong.
function reason(stderr: string): string {
  const lines = stderr.trim().split("\n").filter(Boolean);
  const error = [...lines].reverse().find((l) => l.startsWith("Error: ")) ?? lines[lines.length - 1] ?? "Podman failed";
  return error.replace(/^Error: /, "");
}

// What Podman said went wrong: that line, then all it said, where there's more, as its warnings and retries before it.
const why = (stderr: string) => (stderr.trim().split("\n").filter(Boolean).length > 1 ? `${reason(stderr)}\n\n${stderr.trim()}` : reason(stderr));

async function podman_(env: Machine, args: readonly string[], timeout = 60): Promise<string> {
  const r = await podman(env, args, timeout);
  if (r.exit === -1) throw new Error(`podman ${args[0]} took longer than ${timeout} s`);
  if (r.exit !== 0) throw new Error(why(r.stderr));
  return r.stdout;
}

const json = async <T,>(env: Machine, args: readonly string[]): Promise<T> => (JSON.parse((await podman_(env, args)) || "null") ?? []) as T;

const usedFile = (env: Machine, id: string, base?: string) => `${base ?? env.FILES.folder}/used/${id}`;
const touch = (env: Machine, id: string, base?: string) => env.SHELL.run(`mkdir -p ${q(`${base ?? env.FILES.folder}/used`)} && touch ${q(usedFile(env, id, base))}`);

/** A folder of its own, gone after. */
async function within<T>(env: Machine, run: (folder: string) => Promise<T>, base?: string): Promise<T> {
  const folder = `${base ?? env.FILES.folder}/cp-${crypto.randomUUID()}`;
  await env.SHELL.run(`mkdir -p ${q(folder)}`);
  try {
    return await run(folder);
  } finally {
    await env.SHELL.run(`rm -rf ${q(folder)}`);
  }
}

interface PodmanContainer {
  readonly Names: string[];
  readonly Labels: Record<string, string> | null;
  readonly Image: string;
  readonly State: string;
  readonly Created: number;
  readonly ExitCode: number;
  readonly ExitedAt: number;
  readonly Ports: { container_port: number; host_port: number }[] | null;
}

/** Every container the One App made here for this network, as Podman says them, with when each was last used. */
async function containers(env: Machine, made: string) {
  const all = await json<PodmanContainer[]>(env, ["ps", "--all", "--filter", "label=one.whose", "--filter", `label=one.made=${made}`, "--format", "json"]);
  const used = new Map<string, number>(
    (await env.SHELL.run(`cd ${q(`${env.FILES.folder}/used`)} 2>/dev/null && for f in *; do [ -e "$f" ] && echo "$f $(stat -c %Y "$f")"; done`)).stdout
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [id, at] = l.split(" ");
        return [id!, Number(at) * 1000];
      }),
  );
  return all.map((c) => {
    const labels = c.Labels ?? {};
    const id = c.Names[0]!;
    const restart = labels["one.restart"] ?? "no";
    return {
      id,
      name: labels["one.name"]!,
      whose: labels["one.whose"]!,
      description: labels["one.description"] ?? null,
      size: labels["one.size"] ?? null,
      restart,
      keep: labels["one.keep"] === "true" || restart === "always",
      by: labels["one.by"] ?? null,
      image: c.Image,
      state: c.State,
      created: c.Created * 1000,
      last_used: used.get(id) ?? c.Created * 1000,
      ports: (c.Ports ?? []).map((p) => ({ port: p.container_port, host_port: p.host_port })),
      ...(c.State === "exited" ? { exit_code: c.ExitCode, finished: c.ExitedAt * 1000 } : {}),
    };
  });
}

type Listed = Awaited<ReturnType<typeof containers>>[number];

const forMade = { type: "object", required: ["made"], properties: { made: { type: "string" } } } as const;

/** Whether this machine can run containers, and what it lacks if not; and its name, app folder, and the key a Vault secret is sealed to it with. */
export const about = query({
  internal: true,
  args: { type: "object" },
  handler: async (_args, env: Env<"SHELL" | "DEVICE" | "FILES">) => {
    const sealingKey = env.DEVICE.sealingKey;
    const folder = env.FILES.folder;
    if ((await env.SHELL.run("command -v podman")).exit !== 0) return { lacks: "Podman isn't installed", sealingKey, folder };
    const info = await env.SHELL.run("podman info", { timeout: 30 });
    if (info.exit !== 0) return { lacks: `Podman is installed, but it can't run containers on this machine: ${reason(info.stderr)}`, sealingKey, folder };
    return { lacks: null, sealingKey, folder };
  },
});

export const containersHere = query({
  internal: true,
  name: "containersHere",
  args: forMade,
  handler: async (args, env: Env<"SHELL" | "FILES">) => containers(env, args.made),
});

interface PodmanImage {
  readonly Id: string;
  readonly Names: string[] | null;
  readonly Labels: Record<string, string> | null;
  readonly Size: number;
  readonly Created: number;
}

/** The images on this machine: what `commit` made, with whose each is and whether this network made it, and the rest as Podman names them. */
export const imagesHere = query({
  internal: true,
  name: "imagesHere",
  args: forMade,
  handler: async (args, env: Env<"SHELL" | "FILES">) =>
    (await json<PodmanImage[]>(env, ["images", "--format", "json"])).map((i) => {
      const labels = i.Labels ?? {};
      return {
        id: i.Id,
        name: labels["one.name"] ?? i.Names?.[0] ?? i.Id,
        whose: labels["one.whose"] ?? null,
        ours: labels["one.made"] === args.made,
        tags: i.Names ?? [],
        size: i.Size,
        created: i.Created * 1000,
      };
    }),
});

// The desktop images this network built, newest first.
async function desktops(env: Machine, made: string): Promise<string[]> {
  return (
    await podman_(env, ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "reference=localhost/containers-desktop", "--filter", `label=one.made=${made}`])
  )
    .split("\n")
    .filter(Boolean);
}

const FILES_OF_DESKTOP = ["Containerfile", "desktop.sh", "browser.sh"];

// The ISO week of a day, with its year, as the image of a week is named.
function isoWeek(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const year = d.getUTCFullYear();
  return `${year}-${Math.ceil(((d.getTime() - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7)}`;
}

// How far a build of the Containerfile is, from the lines it printed: apt's packages, which it counts as it downloads,
// unpacks and sets up each, then Chrome, which it downloads, saying how far, and installs, then Playwright's MCP server,
// then the image saved.
function progressOf(log: string): string {
  let phase = "Starting";
  let of = 0;
  let done = 0;
  for (const line of log.split("\n")) {
    const packages = /^\d+ upgraded, (\d+) newly installed/.exec(line);
    if (packages) {
      phase = phase === "Starting" ? "Installing packages" : "Installing Chrome";
      of = Number(packages[1]) * 3;
      done = 0;
    } else if ((phase === "Installing packages" || phase === "Installing Chrome") && /^(Get:\d+ |Unpacking |Setting up )/.test(line)) {
      done++;
      if (phase === "Installing Chrome" && line.startsWith("Setting up google-chrome-stable")) phase = "Installing Playwright";
      else if (phase === "Installing packages" && done >= of) {
        phase = "Downloading Chrome";
        of = 0;
        done = 0;
      }
    } else if (phase === "Downloading Chrome" && /^#+\s+\d+(\.\d+)?%/.test(line)) {
      of = 100;
      done = Number(/\d+/.exec(line)![0]);
    } else if (/^(STEP \d+\/\d+: (COPY|CMD)|COMMIT)/.test(line)) phase = "Saving the image";
  }
  return (phase === "Installing packages" || phase === "Downloading Chrome") && of > 0 ? `${phase}: ${Math.min(Math.floor((done * 10) / of) * 10, 90)}%` : phase;
}

// What went wrong in a build, in a line: apt's, npm's or curl's first error, or Podman's own.
function whyNotBuilt(stderr: string): string {
  const lines = stderr.split("\n").filter(Boolean);
  let reasonOf: string | undefined;
  for (const l of lines) {
    const m = /^(?:E: |npm (?:ERR!|error) |curl: \(\d+\) )(.+)/.exec(l);
    if (m) {
      reasonOf = m[1];
      break;
    }
  }
  reasonOf ??= (lines[lines.length - 1] ?? "its build stopped").replace(/^Error: /, "");
  return `The desktop image couldn't be built: ${reasonOf!.replace(/\.$/, "")}.`;
}

/**
 * The desktop image, built for this week and the files it's built from. It's built again from scratch each week for
 * Google Chrome's security fixes, which it downloads as it's built, so the build runs on its own (detached, its log
 * beside it) and this says where it is: the image once there's one, else how far the build is, or why it failed.
 * `start` begins one if none runs; the ones this network built before it are removed, but those a container still
 * uses, which Podman refuses to remove: a later build does.
 */
export const desktop = mutation({
  internal: true,
  args: { type: "object", required: ["made", "start"], properties: { made: { type: "string" }, start: { type: "boolean" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES" | "ASSETS">) => {
    const folder = `${args.folder ?? env.FILES.folder}/desktop`;
    const sources = await Promise.all(FILES_OF_DESKTOP.map(async (f) => [f, await (await env.ASSETS.fetch(`server/desktop/${f}`)).arrayBuffer()] as const));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await new Blob(sources.map(([, b]) => b)).arrayBuffer()));
    const image = `localhost/containers-desktop:${[...digest.slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("")}-${isoWeek(new Date())}`;
    if ((await podman(env, ["image", "exists", image], 10)).exit === 0) return { image, progress: null, error: null };
    const log = `${folder}/build.log`;
    const running = (await env.SHELL.run(`[ -e ${q(`${folder}/build.pid`)} ] && kill -0 "$(cat ${q(`${folder}/build.pid`)})" 2>/dev/null`)).exit === 0;
    if (!running && args.start) {
      await env.SHELL.run(`rm -rf ${q(folder)}; mkdir -p ${q(folder)}`);
      for (const [name, bytes] of sources) await env.FILES.write(`${folder}/${name}`, new Response(bytes).body!, { kind: "file", name });
      const build = `podman build --pull=newer --no-cache --label ${q(`one.made=${args.made}`)} -t ${q(image)} ${q(folder)}`;
      // Podman stopped from outside ends 0 too, having built nothing: the image is what says it was built.
      await env.SHELL.run(
        `nohup sh -c ${q(`${build} >${q(log)} 2>&1; echo $? >${q(`${folder}/build.exit`)}`)} >/dev/null 2>&1 </dev/null & echo $! >${q(`${folder}/build.pid`)}`,
        { timeout: 10 },
      );
      return { image: null, progress: "Starting", error: null };
    }
    const text = (await env.SHELL.run(`cat ${q(log)} 2>/dev/null`)).stdout;
    if (running) return { image: null, progress: progressOf(text), error: null };
    const ended = (await env.SHELL.run(`[ -e ${q(`${folder}/build.exit`)} ]`)).exit === 0;
    if (!ended) return { image: null, progress: null, error: null };
    const lines = text.split("\n");
    return { image: null, progress: null, error: `${whyNotBuilt(text)}\n\nWhat its build said last:\n\n${lines.slice(-60).join("\n").trim()}` };
  },
});

/** Removes the desktop images this network built before `keep`, and the dangling ones; gives the ones removed. */
async function prune(env: Machine, made: string, keep: string | null): Promise<string[]> {
  const old: string[] = [];
  for (const before of await desktops(env, made)) if (before !== keep && (await podman(env, ["rmi", before], 60)).exit === 0) old.push(before);
  const dangling = await podman(env, ["image", "prune", "--force", "--filter", `label=one.made=${made}`], 60);
  return [...old, ...(dangling.exit === 0 ? dangling.stdout.split("\n").filter(Boolean) : [])];
}

/** The image to create from, if it's on this machine: `image` as it's named. `null` where there's none, to pull. */
export const hasImage = query({
  internal: true,
  args: { type: "object", required: ["image"], properties: { image: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => ({
    image: (await podman(env, ["image", "exists", args.image], 10)).exit === 0 ? args.image : null,
  }),
});

export const pull = mutation({
  internal: true,
  args: { type: "object", required: ["image"], properties: { image: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await podman_(env, ["pull", "--quiet", args.image], 900);
    return { image: args.image };
  },
});

export const newestDesktop = query({
  internal: true,
  args: forMade,
  handler: async (args, env: Env<"SHELL" | "FILES">) => ({ image: (await desktops(env, args.made))[0] ?? null }),
});

interface Spec {
  readonly id: string;
  readonly image: string;
  readonly size: string;
  readonly restart: string;
  readonly ports?: readonly number[];
  readonly command?: readonly string[];
  readonly env?: Record<string, string>;
  readonly mounts?: readonly { source: string; target: string; read_only?: boolean }[];
  readonly labels: Record<string, string>;
}

async function start(env: Machine, id: string) {
  // Podman starts only a container that's created or stopped (`exited`): a paused one is let carry on instead.
  const status = (await podman_(env, ["inspect", "--format", "{{.State.Status}}", id])).trim();
  if (status === "paused") await podman_(env, ["unpause", id]);
  else if (status !== "running") {
    // Started in a systemd scope of its own, so it outlives this app: Podman's conmon, which `start` leaves running
    // beside the container and holds its terminal, would be in the app's cgroup, which systemd kills whole as the app
    // stops for an update, and the container's init hangs up with it.
    const started = await env.SHELL.run(`systemd-run --user --scope --collect --quiet podman start ${q(id)} 2>&1 || podman start ${q(id)}`, { timeout: 60 });
    if (started.exit !== 0) throw new Error(why(started.stdout + started.stderr));
  }
  await touch(env, id);
}

/**
 * Creates a container from an image on this machine and starts it. Podman starts a container again by its policy as
 * its command ends; after a reboot, only Podman's `podman-restart` user service starts one, those whose policy is
 * `always`, so creating one enables that service first. Podman stops a container by sending its command SIGTERM and
 * killing what's left once its stop timeout passes, which is long enough here for a desktop's Chrome to write its
 * profile down and quit.
 */
export const createContainer = mutation({
  internal: true,
  args: { type: "object", required: ["spec"], properties: { spec: { type: "object" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const spec = args.spec as unknown as Spec;
    const [cpus, memory] = SIZES[spec.size]!;
    if (spec.restart === "always") {
      const enabled = await env.SHELL.run("systemctl --user enable podman-restart.service && loginctl enable-linger", { timeout: 60 });
      if (enabled.exit !== 0)
        throw new Error(
          `This machine can't start a container again after a reboot: ${(enabled.stdout + enabled.stderr).trim()}\n\nIt needs Podman's podman-restart user service enabled (systemctl --user enable podman-restart.service) and the user lingering (loginctl enable-linger).`,
        );
    }
    // Each variable is passed on from Podman's own environment (`--env NAME`), so no value is in a command line, as
    // `systemd-run` and process lists show. Desktop's Chrome needs time to flush its profile on SIGTERM; a shell image
    // ignores SIGTERM so a short timeout stops it promptly.
    const vars = spec.env ?? {};
    const args_ = [
      "create", "--name", spec.id, "--init", "--tty", "--interactive", "--cpus", cpus, "--memory", memory,
      "--pids-limit", "4096", "--shm-size", "1g", "--stop-timeout", spec.image.startsWith("localhost/containers-desktop:") ? "30" : "3", "--restart", spec.restart,
      ...Object.entries(spec.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
      ...(spec.ports ?? []).flatMap((p) => ["--publish", `127.0.0.1::${p}`]),
      ...Object.keys(vars).flatMap((n) => ["--env", n]),
      ...(spec.mounts ?? []).flatMap((m) => ["--volume", `${m.source}:${m.target}${m.read_only ? ":ro" : ""}`]),
      spec.image,
      ...(spec.command ?? []),
    ];
    const created = await podman(env, args_, 60, vars);
    if (created.exit !== 0) throw new Error(why(created.stderr));
    // A container that couldn't start is left to nobody: it's removed, as `create` made none.
    try {
      await start(env, spec.id);
    } catch (e) {
      await podman(env, ["rm", "--force", "--time", "2", spec.id]);
      throw e;
    }
    return {};
  },
});

const idArg = { type: "object", required: ["id"], properties: { id: { type: "string" } } } as const;

export const startContainer = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await start(env, args.id);
    return {};
  },
});

export const stopContainer = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await podman_(env, ["stop", args.id]);
    return {};
  },
});

export const removeContainer = mutation({
  internal: true,
  args: idArg,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await podman_(env, ["rm", "--force", "--time", "2", args.id]);
    await env.SHELL.run(`rm -f ${q(usedFile(env, args.id))}`);
    return {};
  },
});

/** Stops running containers unused for `idle` ms, removes exited non-kept containers unused for `removeAfter` ms, and prunes older desktop images and dangling images this network made. */
export const clean = mutation({
  internal: true,
  args: { type: "object", required: ["made", "idle", "removeAfter"], properties: { made: { type: "string" }, idle: { type: "integer" }, removeAfter: { type: "integer" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const now = Date.now();
    const all = await containers(env, args.made);
    const stopped: string[] = [];
    for (const c of all) {
      if (c.state !== "running" || now - c.last_used <= args.idle) continue;
      await podman_(env, ["stop", c.id]);
      stopped.push(c.name);
    }
    const removed: { whose: string; name: string; by: string | null }[] = [];
    for (const c of all) {
      if (c.state !== "exited" || c.keep || c.restart === "always" || now - Math.max(c.last_used, c.finished ?? c.created) <= args.removeAfter) continue;
      await podman_(env, ["rm", "--force", "--time", "2", c.id]);
      await env.SHELL.run(`rm -f ${q(usedFile(env, c.id))}`);
      removed.push({ whose: c.whose, name: c.name, by: c.by });
    }
    const newest = (await desktops(env, args.made))[0] ?? null;
    return { stopped, removed, pruned_images: await prune(env, args.made, newest) };
  },
});

export const logs_ = query({
  internal: true,
  name: "logsOf",
  args: { type: "object", required: ["id", "tail"], properties: { id: { type: "string" }, tail: { type: "integer" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">): Promise<Ran> => podman(env, ["logs", "--tail", `${args.tail}`, args.id], 30),
});

/** Runs `command` with `sh -c` in the container, in `dir`, for at most `timeout` seconds, with each secret opened by this machine's key and given by the variable it's named: Podman passes each on from its own environment (`--env NAME`), so none is in a command line, and what it printed has `<concealed>` in place of them. */
export const execIn = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["id", "command", "timeout"],
    properties: {
      id: { type: "string" },
      command: { type: "string" },
      dir: { type: "string" },
      timeout: { type: "integer" },
      secrets: {
        type: "object",
        additionalProperties: { type: "object", properties: { sealed: { type: "string" }, handle: { type: "string" } }, required: ["sealed", "handle"] },
      },
    },
  },
  handler: async (args, env: Env<"SHELL" | "FILES" | "DEVICE">) => {
    await touch(env, args.id);
    const secrets: Record<string, string> = {};
    for (const [name, { sealed, handle }] of Object.entries((args.secrets ?? {}) as Record<string, { sealed: string; handle: string }>)) secrets[name] = await env.DEVICE.open(sealed, handle);
    const conceal = (text: string) => Object.values(secrets).reduce((t, v) => (v === "" ? t : t.replaceAll(v, "<concealed>")), text);
    const done = await podman(
      env,
      ["exec", ...Object.keys(secrets).flatMap((n) => ["--env", n]), ...(args.dir === undefined ? [] : ["--workdir", args.dir]), args.id, "sh", "-c", args.command],
      args.timeout,
      secrets,
    );
    return { exit: done.exit, stdout: conceal(done.stdout.slice(-MAX_BYTES)), stderr: conceal(done.stderr.slice(-MAX_BYTES)) };
  },
});

/** A file of the container, by `podman cp`, which reads a stopped container's too, put in this app's artifact as `key`. Refused where it's a folder or too large. */
export const readFile = mutation({
  internal: true,
  args: { type: "object", required: ["id", "path", "key", "limit"], properties: { id: { type: "string" }, path: { type: "string" }, key: { type: "string" }, limit: { type: "integer" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    await touch(env, args.id, args.folder);
    return within(env, async (folder) => {
      const copied = await podman(env, ["cp", `${args.id}:${args.path}`, folder], 600);
      if (copied.exit !== 0) {
        const msg = reason(copied.stderr);
        if (msg.includes("could not be found") || msg.includes("no such file or directory")) return { refused: msg };
        throw new Error(why(copied.stderr));
      }
      const file = `${folder}/${args.path.split("/").pop()}`;
      if ((await env.SHELL.run(`[ -d ${q(file)} ]`)).exit === 0) return { refused: `${args.path} is a folder.\n\n\`exec\` with ls lists it or packs one with tar.` };
      const size = Number((await env.SHELL.run(`wc -c <${q(file)}`)).stdout.trim());
      if (size > args.limit) return { refused: `${args.path} is larger than 16 MB.\n\n\`exec\` reads part of it.` };
      await env.BLOBS.put(args.key, (await env.FILES.read(file)).body);
      return { size };
    }, args.folder);
  },
});

/** Writes the blob `key` of this app's artifact into the container at `path`, by `podman cp`. Its folder must be there. */
export const writeFile = mutation({
  internal: true,
  args: { type: "object", required: ["id", "path", "key"], properties: { id: { type: "string" }, path: { type: "string" }, key: { type: "string" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    await touch(env, args.id, args.folder);
    return within(env, async (folder) => {
      const stored = await env.BLOBS.get(args.key);
      if (!stored) throw new RefusedError(`The file ${args.key} wasn't found.`);
      const file = `${folder}/file`;
      await env.FILES.write(file, stored.body, { kind: "file", name: "file" });
      await podman_(env, ["cp", file, `${args.id}:${args.path}`], 600);
      return { size: stored.size };
    }, args.folder);
  },
});

export const commitContainer = mutation({
  internal: true,
  args: { type: "object", required: ["id", "image", "labels"], properties: { id: { type: "string" }, image: { type: "string" }, labels: { type: "object", additionalProperties: { type: "string" } } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const changes = Object.entries(args.labels as Record<string, string>).flatMap(([k, v]) => ["--change", `LABEL ${k}=${v}`]);
    await podman_(env, ["commit", "--quiet", ...changes, args.id, args.image]);
    return {};
  },
});

export const removeImageById = mutation({
  internal: true,
  args: { type: "object", required: ["image"], properties: { image: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await podman_(env, ["rmi", args.image]);
    return {};
  },
});

/** A PNG of the X display the container's `DISPLAY` names, taken by ImageMagick's `import` in it, put in this app's artifact as `key`. */
export const screenshotOf = mutation({
  internal: true,
  args: { type: "object", required: ["id", "key"], properties: { id: { type: "string" }, key: { type: "string" }, folder: { type: "string" } } },
  handler: async (args, env: Env<"SHELL" | "FILES" | "BLOBS">) => {
    await touch(env, args.id, args.folder);
    return within(env, async (folder) => {
      const file = `${folder}/shot.png`;
      const done = await env.SHELL.run(`podman exec ${q(args.id)} import -window root png:- >${q(file)}`, { timeout: 30 });
      if (done.exit !== 0) throw new Error(`No screenshot: ${done.stderr.trim()}. It needs a display, as the image desktop has`);
      await env.BLOBS.put(args.key, (await env.FILES.read(file)).body);
      return {};
    }, args.folder);
  },
});

/** The running containers the One App made here that have a screen: a `DISPLAY` in their environment, as the image desktop has. Each as `containers` gives it, with its display's `width` and `height` as they are now. */
export const screensHere = query({
  internal: true,
  name: "screensHere",
  args: forMade,
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    const running = (await containers(env, args.made)).filter((c) => c.state === "running");
    if (running.length === 0) return [];
    const inspected = await json<{ Config: { Env: string[] | null } }[]>(env, ["container", "inspect", ...running.map((c) => c.id)]);
    const out: (Listed & { width: number; height: number })[] = [];
    for (const [i, c] of running.entries()) {
      if (!(inspected[i]?.Config.Env ?? []).some((e) => e.startsWith("DISPLAY="))) continue;
      const size = await podman(env, ["exec", c.id, "xdotool", "getdisplaygeometry"], 10);
      const [width, height] = size.stdout.trim().split(/\s+/).map(Number);
      if (size.exit === 0 && width && height) out.push({ ...c, width, height });
    }
    return out;
  },
});

/** Makes the container's display `width` × `height`, as RandR does a monitor's mode: the image desktop's X server, Xvnc, takes any size, and its output is `VNC-0`. A mode already made is made again in vain, and that's let be. */
export const resizeDisplay = mutation({
  internal: true,
  args: { type: "object", required: ["id", "width", "height"], properties: { id: { type: "string" }, width: { type: "integer" }, height: { type: "integer" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await touch(env, args.id);
    const { width: w, height: h } = args;
    const mode = `${w}x${h}`;
    const script = `xrandr --newmode ${mode} 60 ${w} ${w} ${w} ${w} ${h} ${h} ${h} ${h} 2>/dev/null; xrandr --addmode VNC-0 ${mode} 2>/dev/null; xrandr --fb ${mode} --output VNC-0 --mode ${mode}`;
    await podman_(env, ["exec", args.id, "sh", "-c", script], 30);
    return {};
  },
});

/** Runs xdotool in the container, on its display, with `args` as its words. */
export const xdotool = mutation({
  internal: true,
  args: { type: "object", required: ["id", "args"], properties: { id: { type: "string" }, args: { type: "array", items: { type: "string" } } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await touch(env, args.id);
    await podman_(env, ["exec", args.id, "xdotool", ...args.args], 30);
    return {};
  },
});

/** Makes an HTTP request to a port the container published, from this machine, and gives the response. */
export const requestPort = mutation({
  internal: true,
  args: {
    type: "object",
    required: ["id", "port", "method", "path", "headers", "body"],
    properties: {
      id: { type: "string" },
      port: { type: "integer" },
      method: { type: "string" },
      path: { type: "string" },
      headers: { type: "object", additionalProperties: { type: "string" } },
      body: { type: "string" },
    },
  },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await touch(env, args.id);
    const published = await podman(env, ["port", args.id, `${args.port}/tcp`], 10);
    const host = published.exit === 0 ? /^127\.0\.0\.1:(\d+)/.exec(published.stdout.trim())?.[1] : undefined;
    if (!host) throw new RefusedError("The container has no port " + args.port + " published.");
    return within(env, async (folder) => {
      const vars: Record<string, string> = { ONE_BODY: args.body };
      const headers = Object.entries(args.headers as Record<string, string>).map(([k, v], i) => {
        vars[`ONE_HEADER_${i}`] = `${k}: ${v}`;
        return `-H "$ONE_HEADER_${i}"`;
      });
      const url = `http://127.0.0.1:${host}${args.path.startsWith("/") ? "" : "/"}${args.path}`;
      const out = `${folder}/body`;
      const head = `${folder}/head`;
      // The status is the last thing it prints; a connection that's refused or reset is curl's exit 7 or 56.
      const done = await env.SHELL.run(
        `curl -sS --max-time 60 -X ${q(args.method)} ${headers.join(" ")} ${args.body === "" ? "" : '--data-binary "$ONE_BODY"'} -D ${q(head)} -o ${q(out)} -w '%{http_code}' ${q(url)}`,
        { timeout: 65, env: vars },
      );
      if (done.exit === 7 || done.exit === 56 || done.exit === 52) return { closed: true };
      if (done.exit !== 0) throw new Error(done.stderr.trim());
      const response: Record<string, string> = {};
      for (const line of (await env.SHELL.run(`cat ${q(head)}`)).stdout.split(/\r?\n/).slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          const k = line.slice(0, colon).toLowerCase();
          response[k] = k in response ? `${response[k]}, ${line.slice(colon + 1).trim()}` : line.slice(colon + 1).trim();
        }
      }
      const size = Number((await env.SHELL.run(`wc -c <${q(out)}`)).stdout.trim());
      const body = await new Response((await env.FILES.read(out)).body).text();
      return { status: Number(done.stdout.trim()), headers: response, body: size > LARGEST ? body.slice(0, LARGEST) : body };
    });
  },
});

/** Streams the container's display as WebRTC video to the app whose SDP offer `request` has: this machine's sender, put in the container, answers it with its display for its source, and carries on by itself until the app goes. Gives the SDP answer. */
export const streamOf = mutation({
  internal: true,
  args: { type: "object", required: ["id", "request"], properties: { id: { type: "string" }, request: { type: "object" } } },
  handler: async (args, env: Env<"SHELL" | "FILES">) => {
    await touch(env, args.id);
    const request = args.request as { offer: string; iceServers: JsonObject[]; sender: Record<string, { url: string; sha256: string }> };
    const arch = (await env.SHELL.run("uname -m")).stdout.trim();
    const sender = request.sender[`linux-${arch}`];
    if (!sender) throw new Error(`WebRTC has no sender for linux-${arch}`);
    // WebRTC's sender for this kind of machine, which its containers are too, downloaded the first time, and checked.
    const file = `${env.FILES.folder}/stream-${sender.sha256}`;
    const got = await env.SHELL.run(
      `[ -e ${q(file)} ] || { curl -fsSL --max-time 300 -o ${q(`${file}.part`)} ${q(sender.url)} && echo ${q(`${sender.sha256}  ${file}.part`)} | sha256sum -c - >/dev/null && chmod +x ${q(`${file}.part`)} && mv ${q(`${file}.part`)} ${q(file)}; }`,
      { timeout: 300 },
    );
    if (got.exit !== 0) throw new Error(`${sender.url} isn't the file expected`);
    // Named for its build, so a stream already running from the one before isn't written over.
    const program = `/tmp/stream-${sender.sha256}`;
    const config = `/tmp/stream-${crypto.randomUUID()}.json`;
    const body = JSON.stringify({ offer: request.offer, iceServers: request.iceServers, log: "/tmp/stream.log", source: { kind: "x11" } });
    await within(env, async (folder) => {
      await env.FILES.write(`${folder}/stream.json`, new Response(body).body!, { kind: "file", name: "stream.json" });
      await podman_(env, ["cp", file, `${args.id}:${program}`]);
      await podman_(env, ["cp", `${folder}/stream.json`, `${args.id}:${config}`]);
    });
    const ran = await podman(env, ["exec", args.id, program, config], 30);
    if (ran.exit !== 0) throw new Error(`Couldn't stream its screen: ${ran.stderr.trim()}`);
    return { answer: ran.stdout };
  },
});

// ---- On the server ----

interface Mach {
  readonly id: string;
  readonly name: string;
  readonly folder?: string;
}

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Asks a machine, its name first in what went wrong. */
function ask<T>(env: Env<"DEVICES">, machine: Mach, tool: string, args: JsonObject = {}): Promise<T> {
  return env.DEVICES.call<T>(machine.id, tool, args).catch((e: unknown) => {
    if (e instanceof RefusedError) throw e;
    throw new RefusedError(`${machine.name}: ${said(e)}`);
  });
}

type Servers = {
  ready: (Mach & { sealingKey: string; folder: string })[];
  lacks: Record<string, string>;
  failed: Record<string, string>;
  off: Mach[];
};

// The caller's Linux machines, each asked together: the ones that run containers, what the others lack, those that
// didn't answer in time, and those that are off.
async function machines(env: Env<"DEVICES">): Promise<Servers> {
  const all = (await env.DEVICES.list()).filter((d) => d.os === "linux");
  const found: Servers = { ready: [], lacks: {}, failed: {}, off: all.filter((d) => !d.online).map((d) => ({ id: d.id, name: d.name })) };
  await Promise.all(
    all
      .filter((d) => d.online)
      .map(async (d) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const about = await Promise.race([
            env.DEVICES.call<{ lacks: string | null; sealingKey: string; folder: string }>(d.id, "about"),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("its app didn't answer")), 5000);
            }),
          ]);
          if (about.lacks === null) found.ready.push({ id: d.id, name: d.name, sealingKey: about.sealingKey, folder: about.folder });
          else found.lacks[d.name] = about.lacks;
        } catch (e) {
          found.failed[d.name] = said(e);
        } finally {
          clearTimeout(timer);
        }
      }),
  );
  return found;
}

// Why no machine runs containers: each that can't says what it lacks.
function none(m: Servers): string {
  const why = Object.entries(m.lacks).map(([machine, lacks]) => `${machine}: ${lacks}.`);
  return `No computer runs containers. ${why.length > 0 ? why.join(" ") : "Containers runs on each of your Linux machines with the One App open that has Podman, and none is on."}`;
}

const madeBy = async (env: Env<"NETWORK">) => env.NETWORK.address ?? "network";

// ---- The `cloudflare` machine ----

/** What `machine` names it, and what a container of it has for its machine's id. */
const CLOUDFLARE = "cloudflare";
/** The one image it runs, which `edge/sandbox/Dockerfile` makes. */
const SANDBOX = "sandbox";

type Cloud = { id: string; name: string; description: string | null; size: string; created: number };

/** A container of `whose` on the `cloudflare` machine, by its name. */
function onCloudflare(env: Env<"DB">, whose: string | null, name: string): Cloud | null {
  return cloudContainers(env, whose).find((c) => c.name === name) ?? null;
}

function cloudContainers(env: Env<"DB">, whose: string | null): Cloud[] {
  return env.DB.sql
    .exec<{ name: string; description: string | null; size: string | null; created: number | null }>("select name, description, size, created from names where whose = ? and machine = ? order by created", whose ?? "", CLOUDFLARE)
    .toArray()
    .map((r) => ({ id: `${whose ?? ""}/${r.name}`, name: r.name, description: r.description, size: r.size ?? "small", created: r.created ?? 0 }));
}

/** Asks the network's edge about a sandbox, by what it's asked (`edge/worker.ts`), and gives its answer or why it couldn't. */
async function sandbox<T>(env: Env<"EDGE">, c: Cloud, what: string, body: JsonObject = {}): Promise<T> {
  const response = await env.EDGE.fetch(`/containers/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: c.id, idle: IDLE_MS, ...body }) });
  const answer = (await response.json()) as { refused?: string; detail?: string };
  if (response.status !== 200) throw new Error(`${CLOUDFLARE}: the network's edge answered ${response.status}${answer.detail ? `: ${answer.detail}` : ""}`);
  if (typeof answer.refused === "string") throw new RefusedError(answer.refused);
  return answer as T;
}

/** Waits until `c` runs a program, asking again every time the edge says not yet, or until `until`: whether it does. */
async function up(env: Env<"EDGE">, c: Cloud, until = Infinity) {
  for (;;) {
    if ((await sandbox<{ ready: boolean }>(env, c, "ready")).ready) return true;
    if (Date.now() >= until) return false;
  }
}

/** A container of the `cloudflare` machine as `list` shows it, with whether it runs. */
async function shownOnCloudflare(env: Env<"EDGE">, c: Cloud) {
  const { running } = await sandbox<{ running: boolean }>(env, c, "state");
  return { name: c.name, description: c.description, image: SANDBOX, state: running ? "running" : "exited", machine: CLOUDFLARE, size: c.size, restart: "no", keep: false, created: c.created, ports: [] };
}

/** The containers of `whose` on the `cloudflare` machine, and why it couldn't say of them where it didn't. */
async function cloudShown(env: Env<"DB" | "EDGE">, whose: string | null) {
  const shown: Awaited<ReturnType<typeof shownOnCloudflare>>[] = [];
  const failed: Record<string, string> = {};
  await Promise.all(
    cloudContainers(env, whose).map(async (c) => {
      try {
        shown.push(await shownOnCloudflare(env, c));
      } catch (e) {
        failed[CLOUDFLARE] = said(e).replace(`${CLOUDFLARE}: `, "");
        shown.push({ name: c.name, description: c.description, image: SANDBOX, state: "unknown", machine: CLOUDFLARE, size: c.size, restart: "no", keep: false, created: c.created, ports: [] });
      }
    }),
  );
  return { shown: shown.sort((a, b) => a.created - b.created), failed };
}

/** What the `cloudflare` machine can't do, said where it's asked, with the machine that can. */
const cloudCant = (what: string) => new RefusedError(`${CLOUDFLARE} is a sandbox on the network's edge: it has no ${what}. A machine of yours that runs containers does (\`machines\`).`);

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

type Shown = Listed & { machine: string; machineId: string };

/** The containers this subject has, on every machine that's up, and why each that didn't answer couldn't. */
async function mine(env: Env<"DEVICES" | "NETWORK">, whose: string | null) {
  const m = await machines(env);
  const made = await madeBy(env);
  const shown: Shown[] = [];
  const failed: Record<string, string> = { ...m.failed };
  await Promise.all(
    m.ready.map(async (machine) => {
      try {
        for (const c of await ask<Listed[]>(env, machine, "containersHere", { made })) if (c.whose === whose) shown.push({ ...c, machine: machine.name, machineId: machine.id });
      } catch (e) {
        failed[machine.name] = said(e).replace(`${machine.name}: `, "");
      }
    }),
  );
  shown.sort((a, b) => a.created - b.created);
  return { shown, failed, m };
}

const present = (c: Shown | Record<string, unknown>) => {
  const { id: _id, whose: _whose, machineId: _machineId, ...rest } = c as Shown;
  return rest;
};

const unanswered = (failed: Record<string, string>) =>
  Object.keys(failed).length === 0 ? "" : `. ${Object.entries(failed).map(([machine, why]) => `${machine} didn't answer: ${why}`).join("; ")}`;

// A container on a machine that's off is known only by its name, kept with its machine.
function offline(env: Env<"DB">, whose: string | null, m: Servers) {
  return env.DB.sql
    .exec<{ name: string; machine: string }>("select name, machine from names where whose = ?", whose ?? "")
    .toArray()
    .flatMap((r) => {
      const off = m.off.find((o) => o.id === r.machine);
      return off ? [{ name: r.name, machine: off.name, state: "unknown" }] : [];
    });
}

async function container(env: Env<"DB" | "DEVICES" | "NETWORK">, whose: string | null, name: string) {
  const { shown, failed, m } = await mine(env, whose);
  const found = shown.find((c) => c.name === name);
  if (found) return { c: found, machine: { id: found.machineId, name: found.machine, folder: m.ready.find((x) => x.id === found.machineId)?.folder } };
  const off = offline(env, whose, m).find((c) => c.name === name);
  if (off) throw new RefusedError(`${name} is on ${off.machine}, which is off`);
  throw new RefusedError(`You have no container called ${name}${unanswered(failed)}${shown.length === 0 ? ". You have none" : `. The ones you have: ${shown.map((c) => c.name).join(", ")}`}`);
}

const running = (c: Shown) => {
  if (c.state !== "running") throw new RefusedError(`${c.name} isn't running, it's ${c.state}: \`start\` starts it.`);
};

// ---- Tools ----

export const list = query({
  description:
    "The containers you can use, on every machine, `cloudflare` too: each one's name, image, state as Podman says it (created, running, paused, exited, with its exit code and when, or removing), machine, size, restart policy, what it's for, who created it, when it was created and last used (ms since 1970), and its ports, each published on the machine's own loopback. One on a machine that's off is unknown, with when its machine was last on. A machine that didn't answer is in `failed`, with why.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { containers: { type: "array", items: listed }, failed: failedSchema }, required: ["containers", "failed"] },
  handler: async (_args, env: Env<"DB" | "DEVICES" | "NETWORK" | "EDGE">, ctx) => {
    const { shown, failed, m } = await mine(env, ctx.subject);
    const cloud = await cloudShown(env, ctx.subject);
    return { containers: [...shown.map(present), ...offline(env, ctx.subject, m), ...cloud.shown], failed: { ...failed, ...cloud.failed } };
  },
});

export const machinesList = query({
  name: "machines",
  description:
    "The machines that run containers, each by the name `create` takes, and `cloudflare`, a sandbox on the network's edge that's always on, shell only, which `create` uses when none of yours is on, whether it's on now, and if not when it last was (ms since 1970), and where it's on and has no desktop image yet, how far its build is. Containers runs by itself on each server that can; each that can't says what it lacks, as `lacks`. Each machine builds the desktop image by itself as Containers starts there, in about a minute, and again each week. One that's on and doesn't answer says why, as `failed`.",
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
            desktop: {
              type: ["string", "null"],
              description: 'How far the image desktop\'s build is, as a person reads it, while the machine has none yet: "Installing packages: 40%". Null otherwise.',
            },
            failed: { type: "string", description: "Why it didn't answer, if it's on and didn't: it has no `desktop` then" },
            lacks: { type: "string", description: "What the machine lacks to run containers, in words, if it can't: Podman isn't installed" },
          },
          required: ["machine", "on"],
        },
      },
    },
    required: ["machines"],
  },
  handler: async (_args, env: Env<"DEVICES" | "NETWORK">) => {
    const m = await machines(env);
    const made = await madeBy(env);
    const ready = await Promise.all(
      m.ready.map(async (machine) => {
        try {
          const { progress } = await ask<{ progress: string | null }>(env, machine, "desktop", { made, start: false, ...(machine.folder && { folder: machine.folder }) });
          return { machine: machine.name, on: true, desktop: progress };
        } catch (e) {
          return { machine: machine.name, on: true, failed: said(e).replace(`${machine.name}: `, "") };
        }
      }),
    );
    return {
      machines: [
        ...ready,
        { machine: CLOUDFLARE, on: true, desktop: null },
        ...m.off.map((o) => ({ machine: o.name, on: false })),
        ...Object.entries(m.lacks).map(([machine, lacks]) => ({ machine, on: true, lacks })),
        ...Object.entries(m.failed).map(([machine, failed]) => ({ machine, on: true, failed })),
      ],
    };
  },
});

// The images this subject may create from, or `all` of them, with whose each is, on every machine that's up.
async function images(env: Env<"DEVICES" | "NETWORK">, whose: string | null, which: "reached" | "all" = "reached") {
  const m = await machines(env);
  const made = await madeBy(env);
  const failed: Record<string, string> = { ...m.failed };
  const out: { id: string; name: string; whose: string | null; ours: boolean; tags: string[]; size: number | null; created: number; machine: string; machineId: string }[] = [];
  await Promise.all(
    m.ready.map(async (machine) => {
      try {
        for (const i of await ask<Omit<(typeof out)[number], "machine" | "machineId">[]>(env, machine, "imagesHere", { made }))
          if (which === "all" || i.whose === null || (i.ours && i.whose === whose)) out.push({ ...i, machine: machine.name, machineId: machine.id });
      } catch (e) {
        failed[machine.name] = said(e).replace(`${machine.name}: `, "");
      }
    }),
  );
  return { images: out, failed, m };
}

export const imagesList = query({
  name: "images",
  description:
    "The images on each machine to create a container from: the ones you made with `commit`, by their names, and the ones pulled there. Any other image is pulled from its registry when a container is created from it. `cloudflare` has one, `sandbox`: Bun, Node, Git and a C toolchain.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      images: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "What create's image takes" },
            tags: { type: "array", items: { type: "string" } },
            size: { type: ["integer", "null"], description: "In bytes" },
            created: { type: "integer", description: "In milliseconds since 1970" },
            machine: { type: ["string", "null"] },
          },
          required: ["name", "tags", "size", "created", "machine"],
        },
      },
      failed: failedSchema,
    },
    required: ["images", "failed"],
  },
  handler: async (_args, env: Env<"DEVICES" | "NETWORK">, ctx) => {
    const { images: found, failed } = await images(env, ctx.subject);
    // `cloudflare`'s one image, whose date nothing says.
    return { images: [...found.map(({ name, tags, size, created, machine }) => ({ name, tags, size, created, machine })), { name: SANDBOX, tags: [], size: null, created: 0, machine: CLOUDFLARE }], failed };
  },
});

const randomId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 8);

export const create = mutation({
  taskSupport: "optional",
  description:
    "Create a Linux container, from a Docker image or `desktop`, and start it. It gets no files or network of its machine's, and no privileges: only its own, with the limits of its size, and the ports asked for. It says each stage: pulling an image not on the machine, waiting for `desktop` to be built there where it isn't yet (each machine builds it as Containers starts there, in about a minute, and again each week in the background; `machines` says how far it is), then starting. Gives the container as `list` does.",
  args: {
    type: "object",
    required: ["image", "name", "description"],
    properties: {
      image: {
        type: "string",
        description: 'the image: "desktop" for a Linux desktop with Google Chrome on a display you can screenshot, one you made with `commit`, or any from a registry, like "docker.io/library/ubuntu:24.04"',
      },
      name: { ...nameOf, description: "its name, unique among yours" },
      description: { type: "string", description: "what it's for, in a few words, for whoever sees it later" },
      size: { type: "string", enum: ["small", "medium", "large"], description: "small is 1 CPU and 1 GB of memory (the default), medium 2 and 4 GB, large 4 and 8 GB" },
      restart: {
        type: "string",
        enum: ["no", "on-failure", "always"],
        description:
          "whether it starts again, as Docker's --restart: no (the default) leaves it stopped once its command ends; on-failure starts it again when its command fails; always starts it again whenever its command ends, and after the machine reboots. One stopped by hand, or for going unused, stays stopped until the machine reboots",
      },
      keep: {
        type: "boolean",
        description: "keep this container even after it has been exited and unused for remove_after_days; default false (containers created by a person from the app, or with restart: always, are always kept)",
      },
      machine: { type: "string", description: "the machine to run it on, as `machines` names it; default the first of yours that's on, else `cloudflare`, which runs only the image `sandbox`: shell commands and files, no desktop, restart, ports, mounts or command" },
      ports: { type: "array", items: { type: "integer", minimum: 1, maximum: 65535 }, description: "ports of the container to reach with `request`" },
      command: { type: "array", items: { type: "string" }, description: "the command to run in place of the image's own, as its words; a shell stays running" },
      env: { type: "object", additionalProperties: { type: "string" }, description: "environment variables" },
      mounts: {
        type: "array",
        description: "folders of the machine itself to put in the container. They're the files of the machine's owner, which the container can then change: only when asked for",
        items: {
          type: "object",
          required: ["source", "target"],
          properties: {
            source: { type: "string", description: "the folder on the machine, an absolute path" },
            target: { type: "string", description: "where it is in the container" },
            read_only: { type: "boolean" },
          },
        },
      },
    },
  },
  returns: listed,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "EDGE">, ctx) => {
    const whose = ctx.subject ?? "network";
    // A name on a machine that doesn't answer is caught below, where it's taken.
    const { shown, m } = await mine(env, whose);
    if (shown.some((c) => c.name === args.name) || onCloudflare(env, whose, args.name)) throw new RefusedError(`You have a container called ${args.name} already`);
    // `cloudflare` where it's asked for, and where none of theirs is on.
    if (args.machine?.toLowerCase() === CLOUDFLARE || (args.machine === undefined && m.ready.length === 0)) {
      if (args.image !== SANDBOX) throw new RefusedError(`${CLOUDFLARE} runs only its own image, \`${SANDBOX}\`${args.image === "desktop" ? ": it has no desktop" : ""}. ${m.ready.length === 0 ? none(m) : `A machine of yours that runs containers runs ${args.image}: ${m.ready.map((x) => x.name).join(", ")}.`}`);
      for (const [what, given] of [["ports", args.ports], ["mounts", args.mounts], ["command", args.command], ["env", args.env]] as const) if (given !== undefined) throw cloudCant(what);
      if (args.restart !== undefined && args.restart !== "no") throw cloudCant("restart policy");
      const made = { id: `${whose}/${args.name}`, name: args.name, description: args.description, size: args.size ?? "small", created: Date.now() };
      env.DB.sql.exec("insert or replace into names (whose, name, machine, description, size, created) values (?, ?, ?, ?, ?, ?)", whose, args.name, CLOUDFLARE, made.description, made.size, made.created);
      ctx.progress(`Starting ${args.name} on ${CLOUDFLARE}`);
      try {
        await sandbox(env, made, "start", { size: made.size });
      } catch (e) {
        env.DB.sql.exec("delete from names where whose = ? and name = ?", whose, args.name);
        throw e;
      }
      // Asked for, not up yet: `exec` waits for it.
      return { ...(await shownOnCloudflare(env, made)), state: "starting" };
    }
    if (m.ready.length === 0) throw new RefusedError(none(m));
    const wanted = args.machine === undefined ? undefined : m.ready.find((x) => x.name.toLowerCase() === args.machine!.toLowerCase());
    if (args.machine !== undefined && !wanted) throw new RefusedError(`None of your machines that run containers is called ${args.machine}: they're ${m.ready.map((x) => x.name).join(", ")}, or ${CLOUDFLARE}.`);
    const made = await madeBy(env);
    // The image to create from, and the machine it's on: one of the caller's own made with `commit`, by its name or
    // Podman's, or any other, which Podman pulls, but never another's made with `commit`, nor another network's.
    const { images: all } = await images(env, whose, "all");
    const named = (i: (typeof all)[number]) => args.image === i.name || i.tags.includes(args.image) || (/^(sha256:)?[0-9a-f]{3,}$/.test(args.image) && i.id.includes(args.image));
    const mineImage = all.find((i) => i.whose !== null && i.ours && i.whose === whose && named(i));
    let image = args.image;
    let machine: Mach & { sealingKey: string } = wanted ?? m.ready[0]!;
    if (mineImage) {
      if (wanted && wanted.id !== mineImage.machineId) throw new RefusedError(`The image ${args.image} is on ${mineImage.machine}: create it there`);
      image = mineImage.id;
      machine = m.ready.find((x) => x.id === mineImage.machineId) ?? machine;
    } else if (all.some((i) => i.whose !== null && named(i))) throw new RefusedError(`You have no image called ${args.image}`);

    const id = randomId();
    // Takes the name for a container of whoever the call is for, on this machine: refused while one of theirs on a
    // machine that's off has it. A name whose machine is on, where `create` found no container of theirs called that,
    // was left by one that went some other way (removed by hand, or never made), and is taken again.
    const taken = env.DB.sql.exec<{ machine: string }>("select machine from names where whose = ? and name = ?", whose, args.name).toArray()[0];
    if (taken) {
      const off = m.off.find((o) => o.id === taken.machine);
      if (off) throw new RefusedError(`You have a container called ${args.name} on ${off.name}, which is off`);
    }
    env.DB.sql.exec("insert or replace into names (whose, name, machine) values (?, ?, ?)", whose, args.name, machine.id);

    const have = await ask<{ image: string | null }>(env, machine, image === "desktop" ? "newestDesktop" : "hasImage", image === "desktop" ? { made } : { image });
    let created = have.image;
    if (!created) {
      if (image === "desktop") {
        ctx.progress(`Building the desktop image on ${machine.name}, which takes about a minute: \`machines\` says how far it is`);
        created = await buildDesktop(env, ctx, machine, made);
      } else {
        ctx.progress(`Pulling ${image} on ${machine.name}`);
        created = (await ask<{ image: string }>(env, machine, "pull", { image })).image;
      }
    }

    const restart = args.restart ?? "no";
    const size = args.size ?? "small";
    const keep = args.keep === true || restart === "always";
    const label = (key: string, value: string | undefined | null) => (value === undefined || value === null ? {} : { [`one.${key}`]: value });
    const spec = {
      id: `${args.name}-${id}`,
      image: created,
      size,
      restart,
      ...(args.ports ? { ports: args.ports } : {}),
      ...(args.command ? { command: args.command } : {}),
      ...(args.env ? { env: args.env } : {}),
      ...(args.mounts ? { mounts: args.mounts } : {}),
      labels: {
        "one.made": made,
        ...label("whose", whose),
        ...label("name", args.name),
        ...label("description", args.description),
        ...label("size", size),
        ...label("restart", restart),
        ...label("keep", keep ? "true" : undefined),
        ...label("by", ctx.caller.kind === "person" ? ctx.caller.user : whose),
      },
    } as unknown as JsonObject;
    ctx.progress(`Starting ${args.name} on ${machine.name}`);
    await ask(env, machine, "createContainer", { spec });
    return present((await container(env, whose, args.name)).c);
  },
});

/** The desktop image, built on `machine` (one is built at a time, so whoever asks while it runs waits for that one). */
async function buildDesktop(env: Env<"DEVICES">, ctx: { progress(message: string): void }, machine: Mach, made: string): Promise<string> {
  let said_: string | null = null;
  // The build runs on the machine on its own, and the outside world doesn't say when it ends: it's asked every two seconds.
  for (let first = true; ; first = false) {
    const built = await ask<{ image: string | null; progress: string | null; error: string | null }>(env, machine, "desktop", { made, start: first, ...(machine.folder && { folder: machine.folder }) });
    if (built.image) return built.image;
    if (built.error) throw new Error(built.error);
    if (built.progress && built.progress !== said_) ctx.progress(`Building the desktop image on ${machine.name}: ${(said_ = built.progress)}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2000));
  }
}

export const start_ = mutation({
  name: "start",
  description: "Start a stopped container, or let a paused one carry on. One on `cloudflare` starts with no files: they went as it stopped.",
  args: { type: "object", required: ["container"], properties: { container: containerArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "EDGE">, ctx) => {
    const cloud = onCloudflare(env, ctx.subject, args.container);
    if (cloud) {
      await sandbox(env, cloud, "start", { size: cloud.size });
      return { container: args.container };
    }
    const { c, machine } = await container(env, ctx.subject, args.container);
    await ask(env, machine, "startContainer", { id: c.id });
    return { container: args.container };
  },
});

export const stop_ = mutation({
  name: "stop",
  description: "Stop a container. Its files stay, and `start` starts it again; on `cloudflare` they go.",
  args: { type: "object", required: ["container"], properties: { container: containerArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "EDGE">, ctx) => {
    const cloud = onCloudflare(env, ctx.subject, args.container);
    if (cloud) {
      await sandbox(env, cloud, "stop");
      return { container: args.container };
    }
    const { c, machine } = await container(env, ctx.subject, args.container);
    await ask(env, machine, "stopContainer", { id: c.id });
    return { container: args.container };
  },
});

export const remove = mutation({
  description: "Remove a container and its files, for good.",
  args: { type: "object", required: ["container"], properties: { container: containerArg } },
  returns: named,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "EDGE">, ctx) => {
    const cloud = onCloudflare(env, ctx.subject, args.container);
    if (cloud) {
      await sandbox(env, cloud, "remove");
      env.DB.sql.exec("delete from names where whose = ? and name = ?", ctx.subject ?? "", cloud.name);
      return { container: cloud.name };
    }
    const { c, machine } = await container(env, ctx.subject, args.container);
    await ask(env, machine, "removeContainer", { id: c.id });
    env.DB.sql.exec("delete from names where whose = ? and name = ?", c.whose, c.name);
    return { container: c.name };
  },
});

export const exec = mutation({
  description:
    "Run a command in a running container with sh -c, as its user (root, in most images), and wait for it. Gives { exit, stdout, stderr }, the last 64 KB of each. Once its timeout passes it's stopped waiting for and exit is -1, but what it started may carry on in the container.",
  args: {
    type: "object",
    required: ["container", "command"],
    properties: {
      container: containerArg,
      command: { type: "string", description: 'the command line, like "apt-get install -y git"; it reads no input' },
      dir: { type: "string", description: "the folder to run it in; default the image's" },
      timeout: { type: "integer", minimum: 1, maximum: 3600, description: "seconds to wait, 1 to 3600; default 60" },
      secrets: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          'variables it\'s given, each the secret of a handle from vault_handle, by name, like {"AZURE_CLIENT_SECRET": "<handle>"}: the command sees them, you don\'t, and what it prints of them is <concealed>',
      },
    },
  },
  returns: ran,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "APPS" | "EDGE">, ctx) => {
    if (args.command.trim() === "") throw new RefusedError("Give a command");
    const cloud = onCloudflare(env, ctx.subject, args.container);
    if (cloud) {
      if (Object.keys(args.secrets ?? {}).length > 0) throw cloudCant("device of its own to seal a secret to");
      // It answers within ten seconds, a command not yet ended with the one to ask for it again by.
      const until = Date.now() + (args.timeout ?? 60) * 1000;
      if (!(await up(env, cloud, until))) return { exit: -1, stdout: "", stderr: "It's still starting" };
      let ran = await sandbox<{ exit: number | null; stdout: string; stderr: string; run?: string }>(env, cloud, "exec", { command: args.command, ...(args.dir === undefined ? {} : { dir: args.dir }) });
      while (ran.exit === null && ran.run && Date.now() < until) ran = await sandbox(env, cloud, "wait", { run: ran.run });
      return { exit: ran.exit ?? -1, stdout: ran.stdout, stderr: ran.stderr };
    }
    const { c, machine } = await container(env, ctx.subject, args.container);
    running(c);
    // Each secret, by the variable it's given in, sealed by the Vault to the machine that runs the command, which alone opens it.
    const sealed: Record<string, { sealed: string; handle: string }> = {};
    const key = (await machines(env)).ready.find((x) => x.id === machine.id)!.sealingKey;
    for (const [name, handle] of Object.entries((args.secrets ?? {}) as Record<string, string>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new RefusedError("A variable's name is letters, digits and _, like AZURE_CLIENT_SECRET.");
      const redeemed = await env.APPS.call<{ sealed: string }>("vault", "redeem", { handle, to: { device: machine.id, x_wing: key } });
      sealed[name] = { sealed: redeemed.sealed, handle };
    }
    return ask(env, machine, "execIn", { id: c.id, command: args.command, ...(args.dir === undefined ? {} : { dir: args.dir }), timeout: args.timeout ?? 60, secrets: sealed });
  },
});

export const logs = query({
  description: "What the container's own command printed: its last lines.",
  args: { type: "object", required: ["container"], properties: { container: containerArg, tail: { type: "integer", minimum: 1, description: "how many lines; default 200" } } },
  returns: ran,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    if (onCloudflare(env, ctx.subject, args.container)) throw cloudCant("command of its own to print: it only waits for yours, and `exec` gives what they print");
    const { c, machine } = await container(env, ctx.subject, args.container);
    return ask(env, machine, "logsOf", { id: c.id, tail: args.tail ?? 200 });
  },
});

export const read_file = query({
  description: "Read a file of a container, running or stopped: text as text, anything else as the file (a picture is seen). Up to 16 MB.",
  args: { type: "object", required: ["container", "path"], properties: { container: containerArg, path: { type: "string", description: "its absolute path in the container" } } },
  returns: {
    type: "object",
    description: "Text as text, or anything else as the file, which an agent sees where it's a picture",
    properties: {
      path: { type: "string" },
      text: { type: "string" },
      mimeType: { type: "string", description: "The file's kind, where it isn't text" },
      size: { type: "integer" },
    },
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "BLOBS" | "EDGE">, ctx) => {
    const cloud = onCloudflare(env, ctx.subject, args.container);
    if (cloud) {
      await up(env, cloud);
      return shaped(args.path, Uint8Array.from(atob((await sandbox<{ data: string }>(env, cloud, "read", { path: args.path, limit: LARGEST })).data), (ch) => ch.charCodeAt(0)));
    }
    const { c, machine } = await container(env, ctx.subject, args.container);
    const key = `files/${crypto.randomUUID()}`;
    try {
      const got = await ask<{ refused?: string; size?: number }>(env, machine, "readFile", { id: c.id, path: args.path, key, limit: 16 * 1024 * 1024, ...(machine.folder && { folder: machine.folder }) });
      if (got.refused) throw new RefusedError(got.refused);
      const stored = await env.BLOBS.get(key);
      if (!stored) throw new Error("The file didn't arrive.");
      return shaped(args.path, new Uint8Array(await stored.arrayBuffer()));
    } finally {
      await env.BLOBS.delete(key);
    }
  },
});

/** A file as `read_file` gives it: text as text, anything else as the file. */
function shaped(path: string, data: Uint8Array) {
  try {
    if (data.includes(0)) throw new Error("binary");
    return { path, text: new TextDecoder("utf-8", { fatal: true }).decode(data) };
  } catch {
    return new Response(data, { headers: { "content-type": mimeOf(path) } });
  }
}

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", pdf: "application/pdf",
  zip: "application/zip", gz: "application/gzip", tar: "application/x-tar", json: "application/json", mp4: "video/mp4", mp3: "audio/mpeg",
};
const mimeOf = (path: string) => MIME[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

export const write_file = mutation({
  description: "Write a file into a container, replacing it if it's there. Its folder must be there already.",
  args: {
    type: "object",
    required: ["container", "path"],
    properties: {
      container: containerArg,
      path: { type: "string", description: "its absolute path in the container" },
      text: { type: "string", description: "what's in it, as text" },
      data: { type: "string", contentEncoding: "base64", description: "or what's in it, as base64" },
    },
  },
  returns: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "BLOBS" | "EDGE">, ctx) => {
    if (args.text === undefined && args.data === undefined) throw new RefusedError("Give its text, or its data as base64");
    const cloud = onCloudflare(env, ctx.subject, args.container);
    if (cloud) {
      await up(env, cloud);
      await sandbox(env, cloud, "write", { path: args.path, data: args.data ?? base64(new TextEncoder().encode(args.text)) });
      return { path: args.path };
    }
    const { c, machine } = await container(env, ctx.subject, args.container);
    const key = `files/${crypto.randomUUID()}`;
    try {
      await env.BLOBS.put(key, args.text !== undefined ? args.text : Uint8Array.from(atob(args.data!), (ch) => ch.charCodeAt(0)));
      await ask(env, machine, "writeFile", { id: c.id, path: args.path, key, ...(machine.folder && { folder: machine.folder }) });
      return { path: args.path };
    } finally {
      await env.BLOBS.delete(key);
    }
  },
});

// For an app's code: a file moves between a container and a blob of this app's artifact, which the app reaches with
// `env.BLOBS.open`: a file of any size, never through a tool's result.
const transfer = {
  type: "object",
  required: ["container", "path", "key"],
  properties: {
    container: containerArg,
    path: { type: "string", description: "its absolute path in the container" },
    key: { type: "string", description: "the blob of this app's artifact" },
  },
} as const;
const transferred = { type: "object", properties: { path: { type: "string" }, size: { type: "integer", description: "Its size in bytes" } }, required: ["path", "size"] } as const;

export const upload = mutation({
  internal: true,
  description: "For an app's code: put a file of a container, running or stopped, in the blob `key` of this app's artifact. `download` brings it back.",
  args: transfer,
  returns: transferred,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    if (onCloudflare(env, ctx.subject, args.container)) throw cloudCant("way to move a file of any size: `read_file` and `write_file` move up to 16 MB");
    const { c, machine } = await container(env, ctx.subject, args.container);
    const got = await ask<{ refused?: string; size?: number }>(env, machine, "readFile", { id: c.id, path: args.path, key: args.key, limit: Number.MAX_SAFE_INTEGER, ...(machine.folder && { folder: machine.folder }) });
    if (got.refused) throw new RefusedError(got.refused);
    return { path: args.path, size: got.size! };
  },
});

export const download = mutation({
  internal: true,
  description: "For an app's code: write a file into a container from the blob `key` of this app's artifact. Its folder must be there already.",
  args: transfer,
  returns: transferred,
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    if (onCloudflare(env, ctx.subject, args.container)) throw cloudCant("way to move a file of any size: `read_file` and `write_file` move up to 16 MB");
    const { c, machine } = await container(env, ctx.subject, args.container);
    const wrote = await ask<{ size: number }>(env, machine, "writeFile", { id: c.id, path: args.path, key: args.key, ...(machine.folder && { folder: machine.folder }) });
    return { path: args.path, size: wrote.size };
  },
});

export const commit = mutation({
  description: "Make an image of a container as it is now: its files, not what's running. `create` makes throwaway copies from it, on the same machine.",
  args: { type: "object", required: ["container", "name"], properties: { container: containerArg, name: { ...nameOf, description: "the image's name" } } },
  returns: { type: "object", properties: { image: { type: "string", description: "What create's image takes" } }, required: ["image"] },
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    const whose = ctx.subject ?? "network";
    if (onCloudflare(env, whose, args.container)) throw cloudCant("image to commit to");
    const { images: all } = await images(env, whose, "all");
    if (all.some((i) => i.whose === whose && i.ours && i.name === args.name)) throw new RefusedError(`You have an image called ${args.name} already`);
    const { c, machine } = await container(env, whose, args.container);
    await ask(env, machine, "commitContainer", {
      id: c.id,
      image: `localhost/${args.name}-${randomId()}`,
      labels: { "one.made": await madeBy(env), "one.whose": whose, "one.name": args.name },
    });
    return { image: args.name };
  },
});

export const remove_image = mutation({
  description: "Remove an image you made with `commit`, once no container uses it.",
  args: { type: "object", required: ["name"], properties: { name: { type: "string", description: "the image's name" } } },
  returns: { type: "object", properties: { image: { type: "string" } }, required: ["image"] },
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    const whose = ctx.subject ?? "network";
    const { images: all, failed } = await images(env, whose);
    const image = all.find((i) => i.whose === whose && i.ours && i.name === args.name);
    if (!image) throw new RefusedError(`You have no image called ${args.name}${unanswered(failed)}`);
    await ask(env, { id: image.machineId, name: image.machine }, "removeImageById", { image: image.id });
    return { image: args.name };
  },
});

export const request = mutation({
  description: "Make an HTTP request to a port the container was created with, from its machine, and give the response: { status, headers, body }, the body as text, up to 16 MB.",
  args: {
    type: "object",
    required: ["container", "port"],
    properties: {
      container: containerArg,
      port: { type: "integer", description: "the container's port" },
      path: { type: "string", description: 'the path and query, like "/api/health"; default "/"' },
      method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], description: "default GET" },
      headers: { type: "object", additionalProperties: { type: "string" } },
      body: { type: "string" },
    },
  },
  returns: {
    type: "object",
    properties: {
      status: { type: "integer" },
      headers: { type: "object", additionalProperties: { type: "string" } },
      body: { type: "string", description: "As text, up to 16 MB" },
    },
    required: ["status", "headers", "body"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    if (onCloudflare(env, ctx.subject, args.container)) throw cloudCant("ports");
    const { c, machine } = await container(env, ctx.subject, args.container);
    running(c);
    const published = [...new Set(c.ports.map((p) => p.port))];
    if (!published.includes(args.port))
      throw new RefusedError(
        `${c.name} has no port ${args.port}. ${published.length === 0 ? "It has no ports" : `Its ports are ${published.join(", ")}`}: a container's ports are the ones it was created with.\n\n\`create\` with \`ports: [${args.port}]\` makes one with it.`,
      );
    const answer = await ask<{ closed?: true; status: number; headers: Record<string, string>; body: string }>(env, machine, "requestPort", {
      id: c.id,
      port: args.port,
      method: args.method ?? "GET",
      path: args.path ?? "/",
      headers: args.headers ?? {},
      body: args.body ?? "",
    });
    if (answer.closed)
      throw new RefusedError(
        `Nothing is listening on port ${args.port} in ${c.name}. Start a server on 0.0.0.0:${args.port} in ${c.name} with \`exec\` first (a server bound only to 127.0.0.1 inside the container isn't reachable by \`request\`; use \`exec\` with curl).`,
      );
    return answer;
  },
});

// Computer Use's actions, as xdotool's words.
const BUTTONS = { left: "1", middle: "2", right: "3" } as const;
const WHEEL = { up: "4", down: "5", left: "6", right: "7" } as const;

type Inputs = { x?: number; y?: number; button?: "left" | "right" | "middle"; path?: readonly { x: number; y: number }[]; direction?: "up" | "down" | "left" | "right"; amount?: number; text?: string; keys?: string };

function xdotoolWords(action: string, a: Inputs): string[] {
  const more = () => new RefusedError(`${action} needs more: Computer Use's tools say what each action takes`);
  const at = () => {
    if (a.x === undefined || a.y === undefined) throw more();
    return [`${a.x}`, `${a.y}`];
  };
  switch (action) {
    case "click":
      return ["mousemove", ...at(), "click", BUTTONS[a.button ?? "left"]];
    case "double_click":
      return ["mousemove", ...at(), "click", "--repeat", "2", "--delay", "80", "1"];
    case "move":
      return ["mousemove", ...at()];
    case "drag": {
      const [first, ...rest] = a.path ?? [];
      if (!first) throw more();
      return ["mousemove", `${first.x}`, `${first.y}`, "mousedown", "1", ...rest.flatMap((p) => ["mousemove", `${p.x}`, `${p.y}`]), "mouseup", "1"];
    }
    case "scroll":
      if (a.direction === undefined) throw more();
      return ["mousemove", ...at(), "click", "--repeat", `${a.amount ?? 5}`, "--delay", "30", WHEEL[a.direction]];
    case "type":
      if (a.text === undefined) throw more();
      return ["type", "--delay", "8", "--", a.text];
    case "key":
      if (a.keys === undefined) throw more();
      return ["key", "--delay", "50", "--", ...a.keys.split(/\s+/).filter(Boolean)];
    default:
      throw more();
  }
}

function did(action: string, a: Inputs): string {
  switch (action) {
    case "click":
      return `Clicked ${a.button ?? "left"} at ${a.x}, ${a.y}`;
    case "double_click":
      return `Double-clicked at ${a.x}, ${a.y}`;
    case "move":
      return `Moved to ${a.x}, ${a.y}`;
    case "drag":
      return `Dragged through ${a.path?.length} points`;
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
    "Look at or act on a container's screen, for Computer Use, whose tools are how agents use a screen: they say what each action takes. `resize` makes the display width × height, and a maximised window follows it. `stream` is for a person's app to show it as live video over WebRTC (the image desktop's, or any with an X display): with no `offer`, the ICE servers to connect with; with the app's whole SDP `offer`, {answer}, the screen's.",
  args: {
    type: "object",
    required: ["container", "action"],
    properties: {
      container: containerArg,
      action: { type: "string", enum: ["screenshot", "click", "double_click", "move", "drag", "scroll", "type", "key", "resize", "stream"] },
      offer: { type: "string", description: "for stream: the app's SDP offer, with its candidates" },
      x: { type: "integer", minimum: 0 },
      y: { type: "integer", minimum: 0 },
      button: { type: "string", enum: ["left", "right", "middle"] },
      path: { type: "array", minItems: 2, items: { type: "object", required: ["x", "y"], properties: { x: { type: "integer" }, y: { type: "integer" } } } },
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      amount: { type: "integer", minimum: 1, maximum: 50 },
      text: { type: "string" },
      keys: { type: "string" },
      width: { type: "integer", minimum: 320, maximum: 7680 },
      height: { type: "integer", minimum: 240, maximum: 4320 },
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
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "BLOBS" | "APPS">, ctx) => {
    // An action that doesn't say enough is refused before its container is looked for.
    if (args.action === "resize" && (args.width === undefined || args.height === undefined)) throw new RefusedError("resize needs more: Computer Use's tools say what each action takes");
    const words = ["screenshot", "resize", "stream"].includes(args.action) ? [] : xdotoolWords(args.action, args);
    if (onCloudflare(env, ctx.subject, args.container)) throw cloudCant("screen");
    const { c, machine } = await container(env, ctx.subject, args.container);
    switch (args.action) {
      case "screenshot":
        return picture(env, c.id, machine);
      case "resize": {
        await ask(env, machine, "resizeDisplay", { id: c.id, width: args.width, height: args.height });
        return { done: `Resized to ${args.width}×${args.height}` };
      }
      case "stream": {
        // Both are given only to whoever reaches the container, as everything here is.
        const ice = await env.APPS.call<{ iceServers: JsonObject[] }>("webrtc", "ice_servers", {});
        if (args.offer === undefined) return ice;
        const sender = await env.APPS.call("webrtc", "sender", {});
        return ask(env, machine, "streamOf", { id: c.id, request: { ...ice, offer: args.offer, sender } as JsonObject });
      }
      default:
        await ask(env, machine, "xdotool", { id: c.id, args: words });
        return { done: did(args.action, args) };
    }
  },
});

async function picture(env: Env<"DEVICES" | "BLOBS">, id: string, machine: Parameters<typeof ask>[1]) {
  const key = `shots/${crypto.randomUUID()}`;
  try {
    await ask(env, machine, "screenshotOf", { id, key, ...(machine.folder && { folder: machine.folder }) });
    const png = await env.BLOBS.get(key);
    if (!png) throw new Error("The screenshot didn't arrive.");
    return new Response(await png.arrayBuffer(), { headers: { "content-type": "image/png" } });
  } finally {
    await env.BLOBS.delete(key);
  }
}

/** A screenshot of the container's display, as `screen` takes one, for Computer Use's looks, which only read. */
export const look = query({
  internal: true,
  args: { type: "object", required: ["container"], properties: { container: containerArg } },
  handler: async (args, env: Env<"DB" | "DEVICES" | "NETWORK" | "BLOBS">, ctx) => {
    if (onCloudflare(env, ctx.subject, args.container)) throw cloudCant("screen");
    const { c, machine } = await container(env, ctx.subject, args.container);
    return picture(env, c.id, machine);
  },
});

/** Stops running containers unused for two hours, removes exited non-kept ones unused for three days, and prunes older desktop and dangling images, on each machine. */
async function stopIdle(env: Env<"DB" | "DEVICES" | "NETWORK">) {
  const m = await machines(env);
  const made = await madeBy(env);
  const failed: Record<string, string> = { ...m.failed };
  const stopped: { machine: string; name: string }[] = [];
  const removed: { machine: string; name: string }[] = [];
  const pruned_images: { machine: string; image: string }[] = [];
  await Promise.all(
    m.ready.map(async (machine) => {
      try {
        const did = await ask<{ stopped: string[]; removed: { whose: string; name: string; by: string | null }[]; pruned_images: string[] }>(env, machine, "clean", { made, idle: IDLE_MS, removeAfter: REMOVE_AFTER_MS });
        for (const name of did.stopped) stopped.push({ machine: machine.name, name });
        for (const r of did.removed) {
          env.DB.sql.exec("delete from names where whose = ? and name = ?", r.whose, r.name);
          removed.push({ machine: machine.name, name: r.name });
        }
        for (const image of did.pruned_images) pruned_images.push({ machine: machine.name, image });
      } catch (e) {
        failed[machine.name] = said(e).replace(`${machine.name}: `, "");
      }
    }),
  );
  return { stopped, removed, pruned_images, failed };
}

export const stop_idle = mutation({
  description:
    "Stop running containers unused for 2 hours, remove exited non-kept containers unused for 3 days, and prune older desktop and dangling images on each machine. It's called every quarter of an hour, and it gives what it did.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      stopped: { type: "array", items: { type: "object", properties: { machine: { type: ["string", "null"] }, name: { type: "string" } }, required: ["machine", "name"] } },
      removed: { type: "array", items: { type: "object", properties: { machine: { type: ["string", "null"] }, name: { type: "string" } }, required: ["machine", "name"] } },
      pruned_images: { type: "array", items: { type: "object", properties: { machine: { type: ["string", "null"] }, image: { type: "string" } }, required: ["machine", "image"] } },
      failed: failedSchema,
    },
    required: ["stopped", "removed", "pruned_images", "failed"],
  },
  handler: (_args, env: Env<"DB" | "DEVICES" | "NETWORK">) => stopIdle(env),
});

// What leaves a container running is a person's forgetting, so the idle ones are stopped, and the exited ones nobody
// uses removed, every quarter hour; and each machine has this week's desktop image built ahead of anyone asking for
// one, new each week for Chrome's security fixes and once its files change.
export const housekeeping = schedule({
  cron: "*/15 * * * *",
  description: "Stops and removes the containers nobody uses, and builds the desktop image ahead of anyone asking",
  handler: async (env: Env<"DB" | "DEVICES" | "NETWORK">) => {
    await stopIdle(env);
    const made = await madeBy(env);
    const built = await Promise.allSettled((await machines(env)).ready.map((machine) => ask(env, machine, "desktop", { made, start: true, folder: machine.folder })));
    const failed = built.flatMap((b) => (b.status === "rejected" ? [said(b.reason)] : []));
    if (failed.length > 0) throw new Error(`The desktop image couldn't be built ahead: ${failed.join("; ")}`);
  },
});

// Computer Use asks for the caller's screens: each running container of theirs with a display is one, called what the container is, and acted on with `screen`.
export const screens = onHook({
  hook: "computer-use.screens",
  handler: async (_about, env: Env<"DB" | "DEVICES" | "NETWORK">, ctx) => {
    const m = await machines(env);
    const made = await madeBy(env);
    const failed: Record<string, string> = { ...m.failed };
    const out: JsonObject[] = [];
    await Promise.all(
      m.ready.map(async (machine) => {
        try {
          for (const s of await ask<(Listed & { width: number; height: number })[]>(env, machine, "screensHere", { made }))
            if (s.whose === ctx.subject)
              out.push({ name: s.name, description: `${s.description}, a container on ${machine.name}`, width: s.width, height: s.height, tool: "screen", look: "look", inputs: { container: s.name } });
        } catch (e) {
          failed[machine.name] = said(e).replace(`${machine.name}: `, "");
        }
      }),
    );
    return { screens: out, failed };
  },
});
