// One repo on this server: a bare git repo in the app's folder, kept the same as the repo in the bucket, so git itself
// reads it, packs what a fetch wants and checks what a push brings.
//
// A repo in the bucket is `repo.json` and its packs. `repo.json` holds its refs, which branch is its `head`, the names of
// the packs that hold its objects, the pull requests, and the packs merged away lately, which are removed an hour after.
// Each pack is `packs/<name>.pack` and its index `packs/<name>.idx`, written once and never changed. So a push writes its
// own pack and replaces `repo.json`, and nothing else: a small commit to a large repo writes a small pack.
//
// A change is a new `repo.json` replacing the one it was decided from, only if that's still the one there (`etag`). Another
// push, on this server or another, that got there first makes it read `repo.json` again and decide again: a ref that moved
// meanwhile is refused, so nothing a push answered is lost. Packs are written before `repo.json` names them, so one a server
// stopped before naming is only unused.
//
// Each repo on each server does its changes and brings the mirror up to date one at a time (`exclusively`), so the mirror's
// packs are never removed from under a change. Reading runs beside it, once it's up to date.
import { RefusedError, type Artifact, type Program } from "one";
import { inTurn, type Locks } from "./locks.ts";

export type Git = Program;

/** What a mirror's work needs: git's program, and the lock of the repo's turn (`locks.ts`). */
export interface Mirrors {
  readonly run: Git;
  readonly locks: Locks;
}

export const ZERO = "0".repeat(40);
/** How long git is given: a clone's or a push's pack over a slow link takes minutes, and one that stops answering is ended. */
const TIMEOUT = 600_000;
/** How many packs a repo keeps before the newest are merged, as git's geometric repack merges them. */
const PACKS = 8;
/** How long a pack merged away is kept, for a server that read `repo.json` before the merge and is fetching it. */
const RETENTION = 60 * 60_000;
/** How many times a change is decided again after another got there first. */
const TRIES = 8;

export interface PullRequest {
  by: string;
  into: string;
  title: string;
  at: number;
  state: "open" | "merged" | "closed";
  commit?: string | null;
  from?: string | null;
  by_then?: string;
  then?: number;
}

export interface State {
  head: string;
  refs: Record<string, string>;
  packs: string[];
  retired: { pack: string; at: number }[];
  pull_requests: Record<string, PullRequest>;
  made: number;
  by: string;
}

export interface Done {
  readonly exit: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

const bytes = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

const stdin = (input: Uint8Array | string) => (typeof input === "string" ? input : new Blob([new Uint8Array(input)]).stream());

/** Runs git in `cwd`, whose answer is its exit code, what it printed and what it said as errors. */
export async function git(
  run: Git,
  cwd: string,
  args: readonly string[],
  options: { readonly input?: Uint8Array | string; readonly env?: Readonly<Record<string, string>> } = {},
): Promise<Done> {
  const out = await run.output("git", {
    args,
    cwd,
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...options.env },
    stdin: options.input === undefined ? "" : stdin(options.input),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const [stdout, stderr] = await Promise.all([bytes(out.stdout), bytes(out.stderr)]);
  return { exit: out.code, stdout, stderr: new TextDecoder().decode(stderr) };
}

const utf8 = (data: Uint8Array) => new TextDecoder().decode(data);

/** Runs git and gives what it printed, or throws with what it said. */
export async function gitText(run: Git, cwd: string, args: readonly string[], options?: Parameters<typeof git>[3]): Promise<string> {
  const done = await git(run, cwd, args, options);
  if (done.exit !== 0) throw new Error(`git ${args[0]} failed: ${(utf8(done.stdout) + done.stderr).trim()}`);
  return utf8(done.stdout);
}

/** Runs a shell line for a file of the mirror, with `args` as `$1…`; its stdin may be a host stream. */
async function sh(run: Git, script: string, args: readonly string[], input?: ReadableStream<Uint8Array>) {
  const out = await run.output("sh", { args: ["-c", script, "sh", ...args], stdin: input });
  const [stdout, stderr] = await Promise.all([bytes(out.stdout), bytes(out.stderr)]);
  if (out.code !== 0) throw new Error(`${script.split(" ")[0]} failed: ${utf8(stderr).trim()}`);
  return stdout;
}

async function sha256(text: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The folder of the mirror of the repo `name` on this server. */
export const folderOf = async (run: Git, name: string) => `${run.folder}/mirrors/${await sha256(name)}.git`;

/** Runs `work` in the repo `name`'s turn, and gives its answer. */
const exclusively = <T>(m: Mirrors, name: string, work: () => Promise<T>) => inTurn(m.locks, name, work);

export function absent(repo: Artifact): never {
  throw new RefusedError(
    `There's no repo ${repo.name}.\n\n\`repos list\` lists the ones you may read, and its owner brings back one removed in the last 30 days from Recently Deleted.`,
  );
}

/** `repo.json` and the etag to replace it with, or `null` where there's no such repo. */
export async function read(repo: Artifact): Promise<{ state: State; etag: string } | null> {
  const blob = await repo.get("repo.json");
  return blob ? { state: await blob.json<State>(), etag: blob.etag } : null;
}

async function readOrAbsent(repo: Artifact) {
  return (await read(repo)) ?? absent(repo);
}

export interface Synced {
  readonly folder: string;
  readonly state: State;
}

/** Brings the mirror up to date with the bucket. Gives its folder and `repo.json` as it is, or `null` where there's no such repo. */
export function found(m: Mirrors, repo: Artifact): Promise<Synced | null> {
  const run = m.run;
  return exclusively(m, repo.name, async () => {
    const current = await read(repo);
    if (!current) return null;
    const folder = await folderOf(run, repo.name);
    await reconcile(run, folder, repo, current.state);
    return { folder, state: current.state };
  });
}

/** `found`, or a refusal where there's no such repo. */
export async function sync(m: Mirrors, repo: Artifact): Promise<Synced> {
  return (await found(m, repo)) ?? absent(repo);
}

export interface Decision<T> {
  /** The new `repo.json`, or `null` to change nothing. */
  readonly state: State | null;
  /** The names of any packs it made in the mirror. */
  readonly packs: readonly string[];
  readonly result: T;
}

/**
 * Changes the repo. `pack`, the bytes of a pack a push brought, or `null`, is indexed into the mirror first.
 * `decide(state, folder)` gives the new `repo.json`, the packs it made in the mirror, and what to answer; it's called again
 * with what's there now if another change got there first. Gives what it answered, and `repo.json` as it is after.
 * `afterwards` is work to do once the answer is given (merging packs).
 */
export function change<T>(
  m: Mirrors,
  repo: Artifact,
  pack: Uint8Array | null,
  decide: (state: State, folder: string) => Promise<Decision<T>>,
  afterwards: (work: Promise<unknown>) => void,
): Promise<{ result: T; state: State; folder: string }> {
  const run = m.run;
  return exclusively(m, repo.name, async () => {
    const folder = await folderOf(run, repo.name);
    let { state, etag } = await readOrAbsent(repo);
    await reconcile(run, folder, repo, state);
    const indexed = pack ? await index(run, folder, pack) : null;
    // The mirror is what the bucket says, whatever was decided: a pack nothing names goes. That's what this wrote, or where it
    // failed, what it reads there.
    try {
      const stored = new Set<string>();
      for (let tries = TRIES; ; tries--) {
        if (tries === 0) throw new RefusedError(`${repo.name} is being changed by too many at once. Try again.`);
        const decision = await decide(state, folder);
        if (!decision.state) return { result: decision.result, state, folder };
        const packs = [indexed, ...decision.packs].filter((p): p is string => p !== null);
        for (const p of packs) if (!stored.has(p)) await store(run, folder, repo, p);
        for (const p of packs) stored.add(p);
        const changed = { ...decision.state, packs: [...new Set([...decision.state.packs, ...packs])] };
        const put = await repo.put("repo.json", JSON.stringify(changed), { onlyIf: { etagMatches: etag } });
        if (put) {
          await reconcile(run, folder, repo, changed);
          if (changed.packs.length > PACKS) afterwards(merge(m, repo));
          return { result: decision.result, state: changed, folder };
        }
        ({ state, etag } = await readOrAbsent(repo));
      }
    } catch (error) {
      const now = await read(repo);
      if (now) await reconcile(run, folder, repo, now.state);
      throw error;
    }
  });
}

// The newest packs are merged into one, as git's geometric repack chooses, which is then the repo's in their place. If another
// change got there first, this waits for the next.
function merge(m: Mirrors, repo: Artifact) {
  const run = m.run;
  return exclusively(m, repo.name, async () => {
    const folder = await folderOf(run, repo.name);
    const current = await read(repo);
    if (!current) return;
    const { state, etag } = current;
    await reconcile(run, folder, repo, state);
    await gitText(run, folder, ["repack", "-d", "-q", "--geometric=2", "--no-write-bitmap-index"]);
    const packs = await localPacks(run, folder);
    const now = Date.now();
    const old = state.retired.filter((r) => now - r.at > RETENTION);
    const retained = state.retired.filter((r) => now - r.at <= RETENTION);
    const merged = state.packs.filter((p) => !packs.includes(p)).map((pack) => ({ pack, at: now }));
    if (merged.length === 0) return;
    for (const p of packs.filter((p) => !state.packs.includes(p))) await store(run, folder, repo, p);
    const next: State = { ...state, packs, retired: [...retained, ...merged] };
    if (await repo.put("repo.json", JSON.stringify(next), { onlyIf: { etagMatches: etag } })) {
      await repo.delete(old.flatMap((r) => [`packs/${r.pack}.pack`, `packs/${r.pack}.idx`]));
    }
  });
}

async function localPacks(run: Git, folder: string) {
  const out = utf8(await sh(run, 'ls "$1/objects/pack" 2>/dev/null || true', [folder]));
  return out.split("\n").filter((f) => /^pack-.*\.pack$/.test(f)).map((f) => f.slice(5, -5));
}

// The mirror's packs become the ones `repo.json` names, and its refs and HEAD what it says.
async function reconcile(run: Git, folder: string, repo: Artifact, state: State) {
  const present = utf8(await sh(run, '[ -f "$1/HEAD" ] && echo yes || true', [folder])).trim() === "yes";
  if (!present) {
    await sh(run, 'mkdir -p "$(dirname "$1")"', [folder]);
    await gitText(run, folder.slice(0, folder.lastIndexOf("/")), ["init", "-q", "--bare", folder]);
    await gitText(run, folder, ["config", "core.logAllRefUpdates", "false"]);
  }
  const have = await localPacks(run, folder);
  for (const pack of state.packs.filter((p) => !have.includes(p))) await fetchPack(run, folder, repo, pack);
  for (const pack of have.filter((p) => !state.packs.includes(p))) {
    await sh(run, 'rm -f "$1"/objects/pack/pack-"$2".*', [folder, pack]);
  }
  const now = new Map<string, string>();
  for (const line of (await gitText(run, folder, ["for-each-ref", "--format=%(objectname) %(refname)"])).split("\n")) {
    if (line) now.set(line.slice(41), line.slice(0, 40));
  }
  const lines = [
    ...Object.entries(state.refs).filter(([ref, sha]) => now.get(ref) !== sha).map(([ref, sha]) => `update ${ref} ${sha}\n`),
    ...[...now.keys()].filter((ref) => !(ref in state.refs)).map((ref) => `delete ${ref}\n`),
  ];
  if (lines.length) await gitText(run, folder, ["update-ref", "--stdin"], { input: lines.join("") });
  await gitText(run, folder, ["symbolic-ref", "HEAD", `refs/heads/${state.head}`]);
}

// Its index last, since git finds a pack by its index. Where `link` gives a presigned URL, the sandbox fetches directly
// from R2 so large packs (like `the-one-app`) never enter the Worker's 128 MiB heap or cross RPC.
async function fetchPack(run: Git, folder: string, repo: Artifact, pack: string) {
  for (const kind of ["pack", "idx"]) {
    const key = `packs/${pack}.${kind}`;
    const file = `${folder}/objects/pack/pack-${pack}.${kind}`;
    if (typeof repo.link === "function") {
      const { url } = await repo.link(key);
      await sh(run, 'curl -fsSL "$2" -o "$1.part" && mv "$1.part" "$1"', [file, url]);
    } else {
      const blob = await repo.get(key);
      if (!blob) throw new Error(`${repo.name} names a pack it hasn't: ${pack}`);
      await sh(run, 'cat > "$1.part" && mv "$1.part" "$1"', [file], blob.body);
    }
  }
}

// A pack and its index at once, as nothing reads either until `repo.json` names them.
async function store(run: Git, folder: string, repo: Artifact, pack: string) {
  for (const kind of ["pack", "idx"]) {
    const out = await run.output("cat", { args: [`${folder}/objects/pack/pack-${pack}.${kind}`] });
    await repo.put(`packs/${pack}.${kind}`, out.stdout, { onlyIf: { etagDoesNotMatch: "*" } });
  }
}

// A pack a push brought, completed with what it's thin against, as a pack of the mirror's. Gives its name, or `null` for one with no objects.
async function index(run: Git, folder: string, pack: Uint8Array): Promise<string | null> {
  if (pack.length >= 12 && pack[8] === 0 && pack[9] === 0 && pack[10] === 0 && pack[11] === 0) return null;
  const out = await gitText(run, folder, ["index-pack", "--stdin", "--fix-thin"], { input: pack });
  return out.split(/\s+/).filter(Boolean).at(-1) ?? null;
}
