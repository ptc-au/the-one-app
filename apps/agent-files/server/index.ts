// Agent Files: keeps each computer and server's agent-tool instructions (CLAUDE.md, AGENTS.md)
// and skill folders in sync with the network's skills and any visible app's `agent_files` hook.
//
// Runs on each desktop/server device in QuickJS (`placement: "device"`), using the scoped
// `env.FILES.agent` capability (restricted to agent-tool config folders and gated on system app
// approval). The edge pushes a fresh bundle whenever a device connects or the network's files
// change (no polling). The device holds the latest bundle in memory and re-applies it every
// minute so a deleted file or skill folder comes back within 60 seconds.
import { defineApp, fn, query, RefusedError, StatusError, type Env, type JsonObject } from "one";

export const app = defineApp({
  name: "agent-files",
  title: "Agent Files",
  subtitle: "Syncs agent instructions and skills to your devices",
  about: "Keeps agent tool instruction files and skill folders in sync across your computers and servers.",
  category: "Agent tools",
  icon: "icon.svg",
  own: "network",
});

interface SyncedFile {
  readonly path: string;
  readonly content: string;
  readonly revisions?: readonly string[];
  readonly links?: readonly string[];
}

interface SkillSet {
  readonly mark: string;
  readonly marker: string;
  readonly match?: "exact" | "exists";
  readonly takeover?: readonly string[];
  readonly roots?: readonly string[];
  readonly skills?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface Bundle {
  readonly files?: readonly SyncedFile[];
  readonly skillSets?: readonly SkillSet[];
  readonly errors?: readonly string[];
}

interface Problem {
  readonly file: string;
  readonly why: string;
}

interface WriteStats {
  filesWritten: number;
  linksWritten: number;
  skillsWritten: number;
  skillsRemoved: number;
  problems: Problem[];
}

const EVERY_MS = 60_000;
const DESKTOP_OS = new Set(["linux", "macos", "windows"]);

const SKILL_ROOTS: Record<string, { readonly parent: string; readonly root: string }> = {
  claude: { parent: "$CLAUDE_CONFIG_DIR", root: "$CLAUDE_CONFIG_DIR/skills" },
  agents: { parent: ".agents", root: ".agents/skills" },
  gemini: { parent: ".gemini/config", root: ".gemini/config/skills" },
};

// Per-device state kept in QuickJS between `apply` pushes and 60-second ticks.
const state = {
  held: null as Bundle | null,
  timer: null as ReturnType<typeof setInterval> | null,
  chain: Promise.resolve() as Promise<unknown>,
  said: new Set<string>(),
  lastSyncAt: null as number | null,
  lastTickAt: null as number | null,
  ticks: 0,
  lastWritten: null as { files: number; links: number; skills: number; removed: number } | null,
  lastLeftAlone: [] as readonly Problem[],
  lastErrors: [] as readonly string[],
};

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = state.chain.then(work, work);
  state.chain = next.catch(() => {});
  return next;
}

function stopTimer() {
  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

/** Strips an optional leading HTML comment (`<!-- ... -->`) and trims surrounding whitespace. */
function underComment(text: string): string {
  if (text.startsWith("<!--")) {
    const end = text.indexOf("-->", 4);
    if (end >= 0) return text.slice(end + 3).trim();
  }
  return text.trim();
}

function singleName(name: string): boolean {
  return name.length > 0 && !name.includes("/") && !name.includes("\\") && name !== "." && name !== "..";
}

function outside(path: string): boolean {
  return path.length === 0 || path.startsWith("/") || path.includes("\\") || path.split("/").some((p) => p === "" || p === "." || p === "..");
}

function parentOf(path: string): string | null {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? path.slice(0, slash) : null;
}

function isFatalAccessError(error: unknown): boolean {
  if (error instanceof StatusError && error.reason === "ELSEWHERE") return true;
  if (error instanceof RefusedError && error.message.includes("requires system app approval")) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("ELSEWHERE") || msg.includes("requires system app approval") || msg.includes("has no files.agent");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reports a problem once per unique (name, file, why) so the 60s tick never spams telemetry. */
async function say(env: Env<"TELEMETRY">, name: string, file: string | null, why: string, isError: boolean) {
  const attributes: Record<string, string> = { why };
  if (file !== null) attributes.file = file;
  const key = `${name} ${file ?? ""} ${why}`;
  if (state.said.has(key)) return;
  state.said.add(key);
  try {
    await env.TELEMETRY.record([{ name, attributes, ...(isError ? { error: why } : {}) }]);
  } catch {
    // Telemetry is best-effort on device.
  }
}

async function keepFile(env: Env<"FILES" | "DEVICE">, file: SyncedFile, stats: WriteStats) {
  const agent = env.FILES.agent;
  let canonicalStat;
  try {
    canonicalStat = await agent.stat(file.path);
  } catch (error) {
    if (isFatalAccessError(error)) throw error;
    stats.problems.push({ file: file.path, why: "it isn't a path inside the home folder" });
    return;
  }

  const written = new Set<string>([underComment(file.content)]);
  for (const rev of file.revisions ?? []) written.add(underComment(rev));

  const now = await agent.readText(file.path);
  if (now == null) {
    await agent.writeText(file.path, file.content);
    stats.filesWritten += 1;
  } else if (now === file.content) {
    // Already up to date.
  } else if (written.has(underComment(now))) {
    await agent.writeText(file.path, file.content);
    stats.filesWritten += 1;
  } else {
    stats.problems.push({ file: canonicalStat.path, why: "it was edited on this device" });
  }

  for (const raw of file.links ?? []) {
    const parent = parentOf(raw);
    if (!parent) {
      stats.problems.push({ file: raw, why: "it isn't a path inside the home folder" });
      continue;
    }
    let parentStat;
    try {
      parentStat = await agent.stat(parent);
    } catch (error) {
      if (isFatalAccessError(error)) throw error;
      stats.problems.push({ file: raw, why: "it isn't a path inside the home folder" });
      continue;
    }
    if (parentStat.kind === "dir") {
      await linkTo(env, raw, file.path, canonicalStat.path, file.content, written, stats);
    }
  }
}

async function linkTo(
  env: Env<"FILES" | "DEVICE">,
  link: string,
  target: string,
  targetAbs: string,
  content: string,
  written: ReadonlySet<string>,
  stats: WriteStats,
) {
  const agent = env.FILES.agent;
  let st;
  try {
    st = await agent.stat(link);
  } catch (error) {
    if (isFatalAccessError(error)) throw error;
    stats.problems.push({ file: link, why: errorMessage(error) });
    return;
  }

  if (st.kind === "symlink") {
    if (st.target === targetAbs) return;
    stats.problems.push({ file: st.path, why: "it links somewhere else" });
    return;
  }

  if (st.kind === "missing") {
    await agent.symlink(target, link);
    stats.linksWritten += 1;
    return;
  }

  if (st.kind === "file") {
    let now: string | null;
    try {
      now = await agent.readText(link);
    } catch (error) {
      if (isFatalAccessError(error)) throw error;
      stats.problems.push({ file: st.path, why: "it couldn't be read" });
      return;
    }
    if (now == null) {
      await agent.symlink(target, link);
      stats.linksWritten += 1;
      return;
    }
    // On unprivileged Windows, symlink falls back to a regular file copy; skip rewriting if identical.
    if (env.DEVICE.os === "windows" && now === content) return;
    if (written.has(underComment(now))) {
      await agent.symlink(target, link);
      stats.linksWritten += 1;
    } else {
      stats.problems.push({ file: st.path, why: "it was edited on this device" });
    }
    return;
  }

  stats.problems.push({ file: st.path, why: "it couldn't be read" });
}

function setWroteTree(set: SkillSet, tree: Readonly<Record<string, string | null>>): boolean {
  const markVal = tree[set.mark];
  if (typeof markVal !== "string") return false;
  return set.match === "exists" ? true : markVal === set.marker;
}

function setBeforeTree(set: SkillSet, tree: Readonly<Record<string, string | null>>): boolean {
  return (set.takeover ?? []).some((m) => singleName(m) && typeof tree[m] === "string");
}

function sameTree(
  tree: Readonly<Record<string, string | null>>,
  files: Readonly<Record<string, string>>,
  mark: string,
): boolean {
  const entries = Object.entries(files);
  const expectedCount = entries.length + (Object.hasOwn(files, mark) ? 0 : 1);
  if (Object.keys(tree).length !== expectedCount) return false;
  if (typeof tree[mark] !== "string") return false;
  return entries.every(([rel, text]) => tree[rel] === text);
}

async function keepSkill(
  env: Env<"FILES">,
  folder: string,
  files: Readonly<Record<string, string>>,
  set: SkillSet,
  stats: WriteStats,
) {
  const agent = env.FILES.agent;
  const tree = await agent.readTree(folder);
  let ours = false;
  if (tree == null) {
    const st = await agent.stat(folder);
    if (st.kind !== "missing") {
      stats.problems.push({ file: st.path, why: "it isn't a skill that's kept the same on every device" });
      return;
    }
  } else {
    ours = setWroteTree(set, tree);
    if (!ours && !setBeforeTree(set, tree)) {
      const st = await agent.stat(folder);
      stats.problems.push({ file: st.path, why: "it isn't a skill that's kept the same on every device" });
      return;
    }
  }

  for (const rel of Object.keys(files)) {
    if (outside(rel)) {
      const st = await agent.stat(folder);
      stats.problems.push({ file: st.path, why: `${rel} isn't a path inside the skill` });
      return;
    }
  }

  if (ours && tree != null && sameTree(tree, files, set.mark)) {
    return;
  }

  await agent.replaceTree(folder, { ...files, [set.mark]: set.marker });
  stats.skillsWritten += 1;
}

async function keepSkills(env: Env<"FILES">, set: SkillSet, stats: WriteStats) {
  if (!singleName(set.mark)) return;
  const agent = env.FILES.agent;
  const roots = (set.roots ?? ["claude", "agents"])
    .map((r) => SKILL_ROOTS[r])
    .filter((r): r is { readonly parent: string; readonly root: string } => r !== undefined);
  const skills = set.skills ?? {};

  for (const { parent, root } of roots) {
    const parentStat = await agent.stat(parent);
    if (parentStat.kind !== "dir") continue;

    for (const [name, files] of Object.entries(skills)) {
      if (!singleName(name)) {
        stats.problems.push({ file: `${root}/${name}`, why: "it isn't a valid skill folder name" });
        continue;
      }
      await keepSkill(env, `${root}/${name}`, files, set, stats);
    }

    const entries = await agent.listDir(root);
    for (const entry of entries) {
      if (entry.kind !== "dir" || Object.hasOwn(skills, entry.name)) continue;
      const folder = `${root}/${entry.name}`;
      const markText = await agent.readText(`${folder}/${set.mark}`).catch(() => null);
      const owned =
        markText != null && (set.match === "exists" ? true : markText === set.marker);
      if (owned) {
        await agent.removeDir(folder);
        stats.skillsRemoved += 1;
      }
    }
  }
}

async function writeBundle(env: Env<"FILES" | "DEVICE" | "TELEMETRY">, bundle: Bundle): Promise<WriteStats> {
  const stats: WriteStats = { filesWritten: 0, linksWritten: 0, skillsWritten: 0, skillsRemoved: 0, problems: [] };
  for (const file of bundle.files ?? []) {
    await keepFile(env, file, stats);
  }
  for (const set of bundle.skillSets ?? []) {
    await keepSkills(env, set, stats);
  }
  for (const problem of stats.problems) {
    await say(env, "one.agent_files.left_alone", problem.file, problem.why, false);
  }
  state.lastWritten = {
    files: stats.filesWritten,
    links: stats.linksWritten,
    skills: stats.skillsWritten,
    removed: stats.skillsRemoved,
  };
  state.lastLeftAlone = stats.problems;
  return stats;
}

async function tick(env: Env<"FILES" | "DEVICE" | "TELEMETRY">) {
  if (!state.held) {
    stopTimer();
    return;
  }
  await enqueue(async () => {
    if (!state.held) return;
    try {
      await writeBundle(env, state.held);
      state.lastTickAt = Date.now();
      state.ticks += 1;
    } catch (error) {
      if (isFatalAccessError(error)) {
        stopTimer();
        state.held = null;
        return;
      }
      await say(env, "one.agent_files.writing", null, errorMessage(error), true);
    }
  });
}

const bundleSchema = {
  type: "object",
  properties: {
    files: { type: "array", items: { type: "object" } },
    skillSets: { type: "array", items: { type: "object" } },
    errors: { type: "array", items: { type: "string" } },
  },
} as const;

/** Applies an `agent_files` bundle on this device, keeps it in memory, and re-applies every 60 seconds. */
export const apply = fn({
  internal: true,
  placement: "device",
  args: bundleSchema,
  run: async (args, env: Env<"FILES" | "DEVICE" | "TELEMETRY">) => {
    const os = env.DEVICE.os;
    if (!DESKTOP_OS.has(os)) {
      return { active: false, os, skipped: "unsupported-os" };
    }
    const bundle = args as unknown as Bundle;
    return enqueue(async () => {
      const bundleErrors = bundle.errors ?? [];
      state.lastErrors = bundleErrors;
      for (const why of bundleErrors) {
        await say(env, "one.agent_files.asking", null, why, true);
      }
      try {
        state.held = bundle;
        const stats = await writeBundle(env, bundle);
        state.lastSyncAt = Date.now();
        if (state.timer === null) {
          state.timer = setInterval(() => {
            void tick(env);
          }, EVERY_MS);
        }
        return {
          active: true,
          os,
          filesWritten: stats.filesWritten,
          linksWritten: stats.linksWritten,
          skillsWritten: stats.skillsWritten,
          skillsRemoved: stats.skillsRemoved,
          leftAlone: stats.problems,
          errors: bundleErrors,
        };
      } catch (error) {
        if (isFatalAccessError(error)) {
          stopTimer();
          state.held = null;
          return { active: false, os, skipped: errorMessage(error) };
        }
        await say(env, "one.agent_files.writing", null, errorMessage(error), true);
        throw error;
      }
    });
  },
});

/** Reports this device's in-memory Agent Files sync status. */
export const deviceStatus = fn({
  internal: true,
  readOnly: true,
  placement: "device",
  args: { type: "object" },
  run: (_args, env: Env<"DEVICE">) => ({
    device: env.DEVICE.name,
    os: env.DEVICE.os,
    active: state.timer !== null,
    hasBundle: state.held !== null,
    files: state.held?.files?.length ?? 0,
    skillSets: state.held?.skillSets?.length ?? 0,
    lastSyncAt: state.lastSyncAt,
    lastTickAt: state.lastTickAt,
    ticks: state.ticks,
    lastWritten: state.lastWritten,
    leftAlone: state.lastLeftAlone,
    errors: state.lastErrors,
  }),
});

/** Shows Agent Files sync status across connected computers and servers. */
export const status = query({
  description: "Shows Agent Files sync status on connected computers and servers.",
  args: {
    type: "object",
    properties: {
      device: { type: "string", description: "Optional device id or name to check" },
    },
  },
  returns: {
    type: "object",
    required: ["devices"],
    properties: {
      devices: {
        type: "array",
        items: { type: "object" },
      },
    },
  },
  handler: async (args, env: Env<"DEVICES">) => {
    const online = (await env.DEVICES.list()).filter((d) => DESKTOP_OS.has(d.os));
    const filter = typeof args.device === "string" && args.device.length > 0 ? args.device.toLowerCase() : null;
    const targets = filter
      ? online.filter((d) => d.id.toLowerCase() === filter || (d.name ?? "").toLowerCase() === filter)
      : online;
    const results = await Promise.all(
      targets.map(async (d) => {
        try {
          const state = await env.DEVICES.call<JsonObject>(d.id, "deviceStatus", {});
          return { id: d.id, name: d.name, os: d.os, ...state };
        } catch (error) {
          return { id: d.id, name: d.name, os: d.os, active: false, error: errorMessage(error) };
        }
      }),
    );
    return { devices: results };
  },
});
