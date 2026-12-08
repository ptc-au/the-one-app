// Git operations over Cloudflare Artifacts: uses the Artifacts Workers binding (`env.GIT`) for repos, tokens, commits,
// trees, blobs and files, and Artifacts' Git Smart HTTP endpoint for ref listing and atomic ref/pack updates, with pure-JS
// diffing, 3-way tree/line merging and Git v2 packfile construction — no sandbox or container anywhere.
import { createTwoFilesPatch, diffArrays } from "diff";
import { RefusedError, type Artifact, type Env, type GitCommitMetadata, type GitRepo, type GitTreeEntry } from "one";
import { concat, pkt, pktLines } from "./wire.ts";

export const ZERO = "0".repeat(40);
/** Maximum file or diff size shown inline (1 MiB). */
export const SHOWN = 1_048_576;

const enc = new TextEncoder();
const dec = new TextDecoder();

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
  artifact: string;
  remote: string;
  head: string;
  pull_requests: Record<string, PullRequest>;
  made: number;
  by: string;
}

export interface RefList {
  readonly head: string | null;
  readonly headBranch: string | null;
  readonly refs: Readonly<Record<string, string>>;
}

export function absent(repo: Artifact): never {
  throw new RefusedError(
    `There's no repo ${repo.name}.\n\n\`repos list\` lists the ones you may read, and its owner brings back one removed in the last 30 days from Recently Deleted.`,
  );
}

/** Reads `repo.json` and its etag from the repo's artifact, or `null` if missing. */
export async function readState(repo: Artifact): Promise<{ state: State; etag: string } | null> {
  const blob = await repo.get("repo.json");
  return blob ? { state: await blob.json<State>(), etag: blob.etag } : null;
}

export async function requireState(repo: Artifact): Promise<{ state: State; etag: string }> {
  return (await readState(repo)) ?? absent(repo);
}

/** Atomically updates `repo.json` using optimistic concurrency (`etagMatches`). */
export async function updateState(repo: Artifact, change: (was: State) => State | null): Promise<State> {
  for (let tries = 0; tries < 8; tries++) {
    const { state, etag } = await requireState(repo);
    const next = change(state);
    if (!next) return state;
    if (await repo.put("repo.json", JSON.stringify(next), { onlyIf: { etagMatches: etag } })) return next;
  }
  throw new RefusedError(`${repo.name} is being changed by too many at once. Try again.`);
}

/** Generates a valid, unique Cloudflare Artifacts repo name (`^[a-z0-9][a-z0-9._-]{0,62}$`) for a One App repo path. */
export function artifactName(fullRepoName: string): string {
  const parts = fullRepoName.split("/made/git-repos/");
  const owner = (parts[0] ?? "repo").replace(/^(users|groups)\//, "");
  const name = parts[1] ?? fullRepoName;
  const slug = `${owner}-${name}`
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 50)
    .replace(/[-._]+$/, "");
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  return `${slug || "repo"}-${suffix}`;
}

// ---- Smart HTTP against Cloudflare Artifacts ----

/** Parses a Git smart-HTTP `info/refs` advertisement into `HEAD`, its symref branch, and all refs. */
export function parseAdvertisement(data: Uint8Array): RefList {
  const refs: Record<string, string> = {};
  let head: string | null = null;
  let headBranch: string | null = null;
  for (const line of pktLines(data)) {
    const text = dec.decode(line).replace(/\n$/, "");
    if (text.startsWith("# service=")) continue;
    const [headPart, capsPart = ""] = text.split("\0", 2) as [string, string?];
    const space = headPart.indexOf(" ");
    if (space !== 40) continue;
    const sha = headPart.slice(0, 40);
    const ref = headPart.slice(41);
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    if (capsPart) {
      const sym = /(?:^| )symref=HEAD:refs\/heads\/([^ ]+)/.exec(capsPart);
      if (sym?.[1]) headBranch = sym[1];
    }
    if (sha === ZERO) continue;
    if (ref === "HEAD") head = sha;
    else refs[ref] = sha;
  }
  return { head, headBranch, refs };
}

/** Lists all refs in an Artifacts repo via its Git smart-HTTP `info/refs?service=git-upload-pack` endpoint. */
export async function listRefs(env: Env<"FETCH" | "GIT">, state: State): Promise<RefList> {
  const tok = await env.GIT.get(state.artifact).createToken("read", 120);
  const res = await env.FETCH(`${state.remote}/info/refs?service=git-upload-pack`, {
    headers: { authorization: `Bearer ${tok.plaintext}` },
  });
  if (!res.ok) throw new Error(`Artifacts info/refs failed (${res.status}): ${await res.text()}`);
  return parseAdvertisement(new Uint8Array(await res.arrayBuffer()));
}

/** A valid empty Git v2 packfile (0 objects + 20-byte SHA-1 trailer) for ref-only updates and deletions. */
export async function emptyPack(): Promise<Uint8Array> {
  const header = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
  const trailer = new Uint8Array(await crypto.subtle.digest("SHA-1", header));
  return concat([header, trailer]);
}

export interface RefUpdate {
  readonly old: string;
  readonly new: string;
  readonly ref: string;
}

/** Pushes ref updates + an optional packfile directly to Artifacts' `git-receive-pack` endpoint. */
export async function pushToArtifacts(
  env: Env<"FETCH" | "GIT">,
  state: State,
  updates: readonly RefUpdate[],
  pack?: Uint8Array | null,
): Promise<{ ok: true } | { ok: false; reason: string; results: Record<string, string> }> {
  if (updates.length === 0) return { ok: true };
  const tok = await env.GIT.get(state.artifact).createToken("write", 120);
  const caps = "report-status delete-refs ofs-delta";
  const cmds = updates.map((u, i) => pkt(`${u.old} ${u.new} ${u.ref}${i === 0 ? `\0${caps}` : ""}\n`));
  const hasNewObjects = updates.some((u) => u.new !== ZERO);
  const packBytes = pack && pack.byteLength > 0 ? pack : hasNewObjects ? await emptyPack() : new Uint8Array();
  const body = concat([...cmds, enc.encode("0000"), packBytes]);
  const res = await env.FETCH(`${state.remote}/git-receive-pack`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tok.plaintext}`,
      "content-type": "application/x-git-receive-pack-request",
      accept: "application/x-git-receive-pack-result",
    },
    body,
  });
  const raw = new Uint8Array(await res.arrayBuffer());
  if (!res.ok) return { ok: false, reason: `Artifacts refused push (${res.status}): ${dec.decode(raw).slice(0, 300)}`, results: {} };
  const lines = pktLines(raw).map((l) => dec.decode(l).replace(/\n$/, ""));
  const results: Record<string, string> = {};
  let unpackOk = false;
  const failures: string[] = [];
  for (const line of lines) {
    if (line === "unpack ok") {
      unpackOk = true;
    } else if (line.startsWith("unpack ")) {
      failures.push(line);
    } else if (line.startsWith("ok ")) {
      results[line.slice(3)] = "ok";
    } else if (line.startsWith("ng ")) {
      const rest = line.slice(3);
      const sp = rest.indexOf(" ");
      const ref = sp >= 0 ? rest.slice(0, sp) : rest;
      const msg = sp >= 0 ? rest.slice(sp + 1) : "refused";
      results[ref] = msg;
      failures.push(`${ref}: ${msg}`);
    }
  }
  if (!unpackOk || failures.length > 0) {
    return { ok: false, reason: failures.join("; ") || dec.decode(raw).slice(0, 300), results };
  }
  return { ok: true };
}

// ---- Ref & Object Resolution via Artifacts Binding ----

/** Resolves a branch, tag, full ref, full SHA, or short SHA prefix to a commit SHA and its metadata. */
export async function resolveCommit(
  repo: GitRepo,
  refs: RefList,
  spec: string,
): Promise<{ sha: string; commit: GitCommitMetadata }> {
  const candidates = [
    spec === "HEAD" ? refs.head : undefined,
    refs.refs[spec],
    refs.refs[`refs/heads/${spec}`],
    refs.refs[`refs/tags/${spec}`],
  ].filter((x): x is string => typeof x === "string");
  for (const sha of candidates) {
    const commit = await repo.readCommit(sha);
    if (commit) return { sha, commit };
  }
  if (/^[0-9a-f]{40}$/i.test(spec)) {
    const sha = spec.toLowerCase();
    const commit = await repo.readCommit(sha);
    if (commit) return { sha, commit };
  }
  // Short SHA prefix: scan branch/tag/PR tips via log().
  if (/^[0-9a-f]{4,39}$/i.test(spec)) {
    const prefix = spec.toLowerCase();
    const seen = new Set<string>();
    const tips = [...new Set([refs.head, ...Object.values(refs.refs)].filter((x): x is string => Boolean(x)))];
    for (const tip of tips) {
      if (tip.startsWith(prefix)) {
        const commit = await repo.readCommit(tip);
        if (commit) return { sha: tip, commit };
      }
      if (seen.has(tip)) continue;
      const batch = await repo.log({ ref: tip, limit: 500 });
      for (const c of batch) {
        if (c.hash.startsWith(prefix)) return { sha: c.hash, commit: c };
        seen.add(c.hash);
      }
    }
  }
  throw new RefusedError(`${spec} isn't in this repo`);
}

export type TreeCache = Map<string, readonly GitTreeEntry[]>;

export async function cachedTree(repo: GitRepo, treeHash: string, cache: TreeCache): Promise<readonly GitTreeEntry[]> {
  let entries = cache.get(treeHash);
  if (!entries) {
    entries = (await repo.readTree(treeHash)) ?? [];
    cache.set(treeHash, entries);
  }
  return entries;
}

/** Walks `path` from a root tree SHA; returns the tree entries at `path` (directory) or throws RefusedError. */
export async function treeAtPath(
  repo: GitRepo,
  rootTreeHash: string,
  path: string,
  cache: TreeCache = new Map(),
): Promise<{ hash: string; entries: readonly GitTreeEntry[] }> {
  const segments = path.split("/").filter(Boolean);
  let hash = rootTreeHash;
  let entries = await cachedTree(repo, hash, cache);
  for (const seg of segments) {
    const found = entries.find((e) => e.name === seg);
    if (!found || found.type !== "tree") throw new RefusedError(`${path} isn't a folder in this repo`);
    hash = found.hash;
    entries = await cachedTree(repo, hash, cache);
  }
  return { hash, entries };
}

/** Returns the object SHA at `path` (file or folder) within `rootTreeHash`, or `null` if absent. */
export async function hashAtPath(
  repo: GitRepo,
  rootTreeHash: string | null | undefined,
  path: string | null | undefined,
  cache: TreeCache = new Map(),
): Promise<string | null> {
  if (!rootTreeHash) return null;
  const segments = (path ?? "").split("/").filter(Boolean);
  if (segments.length === 0) return rootTreeHash;
  let hash = rootTreeHash;
  for (let i = 0; i < segments.length; i++) {
    const entries = await cachedTree(repo, hash, cache);
    const found = entries.find((e) => e.name === segments[i]);
    if (!found) return null;
    if (i === segments.length - 1) return found.hash;
    if (found.type !== "tree") return null;
    hash = found.hash;
  }
  return hash;
}

/** Returns `count` commits along first-parent of `sha`, optionally filtered to those touching `path`, skipping `skip`. */
export async function commitsLog(
  repo: GitRepo,
  sha: string,
  path: string,
  skip: number,
  count: number,
): Promise<GitCommitMetadata[]> {
  if (path === "") {
    return [...(await repo.log({ ref: sha, limit: count, offset: skip }))];
  }
  const cache: TreeCache = new Map();
  const matched: GitCommitMetadata[] = [];
  const want = skip + count;
  let offset = 0;
  const BATCH = 100;
  const MAX_SCAN = 1000;
  while (matched.length < want && offset < MAX_SCAN) {
    const batch = await repo.log({ ref: sha, limit: BATCH, offset });
    if (batch.length === 0) break;
    for (let i = 0; i < batch.length; i++) {
      const c = batch[i]!;
      const curHash = await hashAtPath(repo, c.treeHash, path, cache);
      let parentTree: string | null = null;
      if (c.parents.length > 0) {
        const next = batch[i + 1];
        if (next && next.hash === c.parents[0]) {
          parentTree = next.treeHash;
        } else {
          parentTree = (await repo.readCommit(c.parents[0]!))?.treeHash ?? null;
        }
      }
      const prevHash = await hashAtPath(repo, parentTree, path, cache);
      if (curHash !== prevHash) {
        matched.push(c);
        if (matched.length >= want) break;
      }
    }
    if (batch.length < BATCH) break;
    offset += batch.length;
  }
  return matched.slice(skip, skip + count);
}

/** Counts commits along first-parent of `sha` using paged `repo.log` calls. */
export async function countCommits(repo: GitRepo, sha: string): Promise<number> {
  let total = 0;
  for (let offset = 0; ; offset += 1000) {
    const page = await repo.log({ ref: sha, limit: 1000, offset });
    total += page.length;
    if (page.length < 1000) return total;
  }
}

/** Reads the first prose line of a repo's README at `headSha`, or `null`. */
export async function describeReadme(repo: GitRepo, headSha: string): Promise<string | null> {
  const commit = await repo.readCommit(headSha);
  if (!commit) return null;
  const entries = (await repo.readTree(commit.treeHash)) ?? [];
  for (const e of entries) {
    if ((e.type === "blob" || e.type === "exec") && /^readme(\.(md|markdown|txt))?$/i.test(e.name)) {
      const blob = await repo.readBlob(e.hash);
      if (!blob || blob.size >= SHOWN) continue;
      const all = (await blob.text()).split("\n").map((l) => l.trim()).filter(Boolean);
      const prose = all.find((l) => !["#", "![", "[!", "<", "```", "---", "|", "==="].some((p) => l.startsWith(p)));
      const line = prose ?? all[0];
      return line ? line.replace(/<[^>]*>/g, "").replace(/^#+/, "").trim().slice(0, 160) : null;
    }
  }
  return null;
}

// ---- Commit Diff (pure JS over Merkle trees + jsdiff) ----

interface FileDiff {
  path: string;
  oldHash: string | null;
  newHash: string | null;
  oldMode: string | null;
  newMode: string | null;
}

/** What differs between two trees, in path order. Folders are read at once, not one after another. */
async function diffTrees(repo: GitRepo, oldTree: string | null, newTree: string | null, prefix: string, cache: TreeCache): Promise<FileDiff[]> {
  if (oldTree === newTree) return [];
  const [oldEntries, newEntries] = await Promise.all([
    oldTree ? cachedTree(repo, oldTree, cache) : [],
    newTree ? cachedTree(repo, newTree, cache) : [],
  ]);
  const oldMap = new Map(oldEntries.map((e) => [e.name, e]));
  const newMap = new Map(newEntries.map((e) => [e.name, e]));
  const names = [...new Set([...oldMap.keys(), ...newMap.keys()])].sort();
  const changes = await Promise.all(
    names.map(async (name): Promise<FileDiff[]> => {
      const o = oldMap.get(name);
      const n = newMap.get(name);
      if (o && n && o.hash === n.hash && o.mode === n.mode) return [];
      const p = prefix ? `${prefix}/${name}` : name;
      const file = (): FileDiff[] => [{ path: p, oldHash: o?.hash ?? null, newHash: n?.hash ?? null, oldMode: o?.mode ?? null, newMode: n?.mode ?? null }];
      if (o?.type === "tree" && n?.type === "tree") return diffTrees(repo, o.hash, n.hash, p, cache);
      if (o?.type === "tree") {
        const inside = await diffTrees(repo, o.hash, null, p, cache);
        return n ? [...inside, { path: p, oldHash: null, newHash: n.hash, oldMode: null, newMode: n.mode }] : inside;
      }
      if (n?.type === "tree") {
        const inside = await diffTrees(repo, null, n.hash, p, cache);
        return o ? [{ path: p, oldHash: o.hash, newHash: null, oldMode: o.mode, newMode: null }, ...inside] : inside;
      }
      return file();
    }),
  );
  return changes.flat();
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** How many files of a commit are read at once. */
const AT_ONCE = 16;

/** One changed file's line of the stat, its patch, and how many lines it added and removed. */
async function fileDiff(repo: GitRepo, ch: FileDiff): Promise<{ stat: string; patch: string; ins: number; del: number }> {
  const [oldBlob, newBlob] = await Promise.all([ch.oldHash ? repo.readBlob(ch.oldHash) : null, ch.newHash ? repo.readBlob(ch.newHash) : null]);
  const tooBig = (oldBlob?.size ?? 0) > SHOWN || (newBlob?.size ?? 0) > SHOWN;
  const [oldBytes, newBytes] = await Promise.all([!tooBig && oldBlob ? oldBlob.bytes() : null, !tooBig && newBlob ? newBlob.bytes() : null]);
  const oldText = oldBytes ? decodeText(oldBytes) : ch.oldHash ? null : "";
  const newText = newBytes ? decodeText(newBytes) : ch.newHash ? null : "";
  if (tooBig || oldText === null || newText === null) {
    const patch = `diff --git a/${ch.path} b/${ch.path}\nBinary files ${ch.oldHash ? `a/${ch.path}` : "/dev/null"} and ${ch.newHash ? `b/${ch.path}` : "/dev/null"} differ\n`;
    return { stat: ` ${ch.path} | Bin ${oldBlob?.size ?? 0} -> ${newBlob?.size ?? 0} bytes`, patch, ins: 0, del: 0 };
  }
  const body = createTwoFilesPatch(ch.oldHash ? `a/${ch.path}` : "/dev/null", ch.newHash ? `b/${ch.path}` : "/dev/null", oldText, newText, "", "", { context: 3 }).replace(/^===+\n/, "");
  let ins = 0;
  let del = 0;
  for (const line of body.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++ ")) ins++;
    else if (line.startsWith("-") && !line.startsWith("--- ")) del++;
  }
  const total = ins + del;
  const bar = total > 0 ? `${"+".repeat(Math.min(ins, 40))}${"-".repeat(Math.min(del, 40))}` : "";
  return { stat: ` ${ch.path} | ${total} ${bar}`.trimEnd(), patch: `diff --git a/${ch.path} b/${ch.path}\n${body}`, ins, del };
}

/** Builds a `git show --stat --patch`-style diff between a commit and its first parent. */
export async function formatCommitDiff(repo: GitRepo, commit: GitCommitMetadata): Promise<string> {
  const parentTree = commit.parents[0] ? ((await repo.readCommit(commit.parents[0]))?.treeHash ?? null) : null;
  const changes = await diffTrees(repo, parentTree, commit.treeHash, "", new Map());
  if (changes.length === 0) return "";
  const statLines: string[] = [];
  const patchParts: string[] = [];
  let totalIns = 0;
  let totalDel = 0;
  let bytesUsed = 0;
  // The files are read a few at once, which is what takes the time (each is a call), and put together in order.
  for (let from = 0; from < changes.length; from += AT_ONCE) {
    const done = await Promise.all(changes.slice(from, from + AT_ONCE).map((ch) => fileDiff(repo, ch)));
    for (const { stat, patch, ins, del } of done) {
      statLines.push(stat);
      totalIns += ins;
      totalDel += del;
      if (bytesUsed < SHOWN) {
        patchParts.push(patch);
        bytesUsed += patch.length;
      }
    }
  }
  const summary = ` ${changes.length} file${changes.length === 1 ? "" : "s"} changed${totalIns ? `, ${totalIns} insertion${totalIns === 1 ? "" : "s"}(+)` : ""}${totalDel ? `, ${totalDel} deletion${totalDel === 1 ? "" : "s"}(-)` : ""}`;
  const full = `${statLines.join("\n")}\n${summary}\n\n${patchParts.join("\n")}`;
  return enc.encode(full).length > SHOWN ? `${full.slice(0, SHOWN)}\n…` : full.trim();
}

// ---- Ancestry, Merge-Base, 3-Way Merge, and Git v2 Pack Builder ----

/** Returns commits reachable from `tip` and not from `base` (up to `limit`). */
export async function commitsBetween(repo: GitRepo, base: string | null | undefined, tip: string, limit = 200): Promise<GitCommitMetadata[]> {
  const stop = new Set<string>();
  if (base) {
    stop.add(base);
    for (const c of await repo.log({ ref: base, limit: 500 })) stop.add(c.hash);
  }
  const out: GitCommitMetadata[] = [];
  const seen = new Set<string>();
  const queue = [tip];
  while (queue.length > 0 && out.length < limit) {
    const sha = queue.shift()!;
    if (seen.has(sha) || stop.has(sha)) continue;
    seen.add(sha);
    const commit = await repo.readCommit(sha);
    if (!commit) continue;
    out.push(commit);
    for (const p of commit.parents) if (!seen.has(p) && !stop.has(p)) queue.push(p);
  }
  return out;
}

/** Checks if `ancestor` is reachable from `descendant`. */
export async function isAncestor(repo: GitRepo, ancestor: string, descendant: string): Promise<boolean> {
  if (ancestor === descendant) return true;
  // Fast path: first-parent chain via repo.log().
  for (const c of await repo.log({ ref: descendant, limit: 1000 })) {
    if (c.hash === ancestor) return true;
  }
  // Full parent graph BFS (bounded to 4000 commits).
  const seen = new Set<string>([descendant]);
  const queue = [descendant];
  while (queue.length > 0 && seen.size < 4000) {
    const sha = queue.shift()!;
    const c = await repo.readCommit(sha);
    if (!c) continue;
    for (const p of c.parents) {
      if (p === ancestor) return true;
      if (!seen.has(p)) {
        seen.add(p);
        queue.push(p);
      }
    }
  }
  return false;
}

/** Finds a lowest common ancestor (merge-base) of `a` and `b`, or `null` if unrelated histories. */
export async function mergeBase(repo: GitRepo, a: string, b: string): Promise<string | null> {
  if (a === b) return a;
  const ancA = new Set<string>([a]);
  const qA = [a];
  while (qA.length > 0 && ancA.size < 4000) {
    const cur = qA.shift()!;
    const c = await repo.readCommit(cur);
    if (!c) continue;
    for (const p of c.parents) {
      if (!ancA.has(p)) {
        ancA.add(p);
        qA.push(p);
      }
    }
  }
  const seenB = new Set<string>([b]);
  const qB = [b];
  while (qB.length > 0 && seenB.size < 4000) {
    const cur = qB.shift()!;
    if (ancA.has(cur)) return cur;
    const c = await repo.readCommit(cur);
    if (!c) continue;
    for (const p of c.parents) {
      if (!seenB.has(p)) {
        seenB.add(p);
        qB.push(p);
      }
    }
  }
  return null;
}

interface PackObject {
  readonly type: 1 | 2 | 3; // 1=commit, 2=tree, 3=blob
  readonly data: Uint8Array;
  readonly sha: string;
}

async function gitHash(type: "commit" | "tree" | "blob", data: Uint8Array): Promise<string> {
  const header = enc.encode(`${type} ${data.byteLength}\0`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", concat([header, data])));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Serializes a Git tree in canonical Git sort order (directories compare with a virtual trailing '/'). */
function serializeTree(entries: readonly GitTreeEntry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => {
    const ka = enc.encode(a.type === "tree" ? `${a.name}/` : a.name);
    const kb = enc.encode(b.type === "tree" ? `${b.name}/` : b.name);
    const n = Math.min(ka.length, kb.length);
    for (let i = 0; i < n; i++) if (ka[i] !== kb[i]) return ka[i]! - kb[i]!;
    return ka.length - kb.length;
  });
  const parts: Uint8Array[] = [];
  for (const e of sorted) {
    const mode = e.mode.replace(/^0+/, "") || (e.type === "tree" ? "40000" : "100644");
    parts.push(enc.encode(`${mode} ${e.name}\0`), hexToBytes(e.hash));
  }
  return concat(parts);
}

/** 3-way line merge on UTF-8 text; returns merged string or `null` on conflict. */
function mergeText3Way(baseText: string, oursText: string, theirsText: string): string | null {
  const splitLines = (s: string) => (s === "" ? [] : s.match(/[^\n]*\n|[^\n]+$/g) ?? []);
  const base = splitLines(baseText);
  const ours = splitLines(oursText);
  const theirs = splitLines(theirsText);

  type Hunk = { start: number; end: number; lines: string[] };
  const hunksOf = (target: string[]): Hunk[] => {
    const hunks: Hunk[] = [];
    let pos = 0;
    let cur: Hunk | null = null;
    for (const part of diffArrays(base, target)) {
      if (!part.added && !part.removed) {
        if (cur) {
          hunks.push(cur);
          cur = null;
        }
        pos += part.value.length;
      } else {
        if (!cur) cur = { start: pos, end: pos, lines: [] };
        if (part.removed) {
          cur.end += part.value.length;
          pos += part.value.length;
        } else if (part.added) {
          cur.lines.push(...part.value);
        }
      }
    }
    if (cur) hunks.push(cur);
    return hunks;
  };

  const hOurs = hunksOf(ours);
  const hTheirs = hunksOf(theirs);
  const out: string[] = [];
  let basePos = 0;
  let i = 0;
  let j = 0;
  while (i < hOurs.length || j < hTheirs.length) {
    const a = hOurs[i];
    const b = hTheirs[j];
    if (a && (!b || a.end < b.start || (a.end === b.start && a.start < a.end && b.start < b.end))) {
      out.push(...base.slice(basePos, a.start), ...a.lines);
      basePos = a.end;
      i++;
    } else if (b && (!a || b.end < a.start || (b.end === a.start && a.start < a.end && b.start < b.end))) {
      out.push(...base.slice(basePos, b.start), ...b.lines);
      basePos = b.end;
      j++;
    } else if (a && b) {
      // Overlapping or same-position edits: accept only if identical.
      if (a.start === b.start && a.end === b.end && a.lines.length === b.lines.length && a.lines.every((l, k) => l === b.lines[k])) {
        out.push(...base.slice(basePos, a.start), ...a.lines);
        basePos = a.end;
        i++;
        j++;
      } else {
        return null;
      }
    }
  }
  out.push(...base.slice(basePos));
  return out.join("");
}

/** Compresses `data` as a zlib (RFC 1950) stream using Web `CompressionStream("deflate")`. */
async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const written = writer.write(new Uint8Array(data)).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await written;
  return concat(chunks);
}

/** Packs `objects` into a Git v2 packfile with SHA-1 trailer. */
async function buildPack(objects: readonly PackObject[]): Promise<Uint8Array> {
  const unique = [...new Map(objects.map((o) => [o.sha, o])).values()];
  const header = new Uint8Array(12);
  header.set([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2]);
  new DataView(header.buffer).setUint32(8, unique.length, false);
  const parts: Uint8Array[] = [header];
  for (const obj of unique) {
    let size = obj.data.byteLength;
    const hdr: number[] = [];
    let first = ((obj.type & 0x7) << 4) | (size & 0x0f);
    size = Math.floor(size / 16);
    if (size > 0) first |= 0x80;
    hdr.push(first);
    while (size > 0) {
      let byte = size & 0x7f;
      size = Math.floor(size / 128);
      if (size > 0) byte |= 0x80;
      hdr.push(byte);
    }
    parts.push(new Uint8Array(hdr), await zlibDeflate(obj.data));
  }
  const body = concat(parts);
  const trailer = new Uint8Array(await crypto.subtle.digest("SHA-1", body));
  return concat([body, trailer]);
}

/** Performs a worktree-free 3-way merge of `tipSha` into `baseSha` using the Artifacts binding and returns `{ merged, pack }`. */
export async function createMergeCommit(
  repo: GitRepo,
  baseSha: string,
  tipSha: string,
  message: string,
  person: { called?: string; email?: string },
  who: string,
): Promise<{ merged: string; pack: Uint8Array }> {
  const [baseCommit, tipCommit, lcaSha] = await Promise.all([
    repo.readCommit(baseSha),
    repo.readCommit(tipSha),
    mergeBase(repo, baseSha, tipSha),
  ]);
  if (!baseCommit || !tipCommit) throw new Error("Couldn't read commits for merge");
  const lcaTree = lcaSha ? ((await repo.readCommit(lcaSha))?.treeHash ?? null) : null;
  const cache: TreeCache = new Map();
  const created: PackObject[] = [];
  const conflicts: string[] = [];

  async function mergeTree(lcaHash: string | null, oursHash: string | null, theirsHash: string | null, prefix: string): Promise<string> {
    if (oursHash === theirsHash && oursHash) return oursHash;
    if (oursHash === lcaHash && theirsHash) return theirsHash;
    if (theirsHash === lcaHash && oursHash) return oursHash;
    const [lcaEntries, oursEntries, theirsEntries] = await Promise.all([
      lcaHash ? cachedTree(repo, lcaHash, cache) : Promise.resolve([]),
      oursHash ? cachedTree(repo, oursHash, cache) : Promise.resolve([]),
      theirsHash ? cachedTree(repo, theirsHash, cache) : Promise.resolve([]),
    ]);
    const lMap = new Map(lcaEntries.map((e) => [e.name, e]));
    const oMap = new Map(oursEntries.map((e) => [e.name, e]));
    const tMap = new Map(theirsEntries.map((e) => [e.name, e]));
    const names = [...new Set([...lMap.keys(), ...oMap.keys(), ...tMap.keys()])];
    const result: GitTreeEntry[] = [];

    for (const name of names) {
      const l = lMap.get(name);
      const o = oMap.get(name);
      const t = tMap.get(name);
      const p = prefix ? `${prefix}/${name}` : name;
      // Same on both sides (including both deleted).
      if (o?.hash === t?.hash && o?.mode === t?.mode) {
        if (o) result.push(o);
        continue;
      }
      // Unchanged on ours -> take theirs.
      if (o?.hash === l?.hash && o?.mode === l?.mode) {
        if (t) result.push(t);
        continue;
      }
      // Unchanged on theirs -> take ours.
      if (t?.hash === l?.hash && t?.mode === l?.mode) {
        if (o) result.push(o);
        continue;
      }
      // Both sides are directories -> recurse.
      if (o?.type === "tree" && t?.type === "tree") {
        const mergedSub = await mergeTree(l?.type === "tree" ? l.hash : null, o.hash, t.hash, p);
        result.push({ name, mode: "40000", hash: mergedSub, type: "tree" });
        continue;
      }
      // Both sides are regular/exec files with matching mode -> 3-way text merge.
      if (o && t && (o.type === "blob" || o.type === "exec") && (t.type === "blob" || t.type === "exec") && o.mode === t.mode) {
        const [lb, ob, tb] = await Promise.all([
          l && (l.type === "blob" || l.type === "exec") ? repo.readBlob(l.hash) : Promise.resolve(null),
          repo.readBlob(o.hash),
          repo.readBlob(t.hash),
        ]);
        const [lText, oText, tText] = await Promise.all([
          lb ? lb.bytes().then(decodeText) : Promise.resolve(""),
          ob ? ob.bytes().then(decodeText) : Promise.resolve(null),
          tb ? tb.bytes().then(decodeText) : Promise.resolve(null),
        ]);
        if (lText !== null && oText !== null && tText !== null) {
          const merged = mergeText3Way(lText, oText, tText);
          if (merged !== null) {
            const bytes = enc.encode(merged);
            const sha = await gitHash("blob", bytes);
            created.push({ type: 3, data: bytes, sha });
            result.push({ name, mode: o.mode, hash: sha, type: o.type });
            continue;
          }
        }
      }
      conflicts.push(p);
    }

    const data = serializeTree(result);
    const sha = await gitHash("tree", data);
    created.push({ type: 2, data, sha });
    return sha;
  }

  const rootTree = await mergeTree(lcaTree, baseCommit.treeHash, tipCommit.treeHash, "");
  if (conflicts.length > 0) {
    throw new RefusedError(
      `It doesn't merge cleanly: ${conflicts.sort().join(", ")} changed on both sides. Its author fetches, merges the branch it's for and pushes the pull_request again.`,
    );
  }
  const n = (person.called ?? who).replace(/[<>\n]/g, "").trim() || who;
  const e = (person.email ?? who).replace(/[<>\n]/g, "").trim() || who;
  const ts = Math.floor(Date.now() / 1000);
  const commitText = `tree ${rootTree}\nparent ${baseSha}\nparent ${tipSha}\nauthor ${n} <${e}> ${ts} +0000\ncommitter ${n} <${e}> ${ts} +0000\n\n${message}\n`;
  const commitBytes = enc.encode(commitText);
  const merged = await gitHash("commit", commitBytes);
  created.push({ type: 1, data: commitBytes, sha: merged });
  return { merged, pack: await buildPack(created) };
}
