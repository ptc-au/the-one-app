// GitHub, as its GitHub App reaches it: its REST API with an installation's token, and git's smart HTTP protocol with the
// same token, as `actions/checkout` sends it (an `Authorization` header, never in a command line or a URL).
//
// A push goes straight to GitHub's `git-receive-pack` with the pack git sent the network, as a proxy passes it on: thin
// against what the network has, which GitHub has too, since everything the network has of a synced repo came from GitHub or
// went there first. A sync fetches GitHub into a bare mirror of it on the server that runs it, in the app's folder: a cache,
// fetched each time it's used.
import { RefusedError, type Env } from "one";

const API = "https://api.github.com";
export const ZERO = "0".repeat(40);
/** How long git is given: a first fetch of a large repo takes minutes. */
const TIMEOUT = 600_000;

type Net = Env<"FETCH">;
type Auth = { bearer: string } | { token: string } | null;

const text = new TextEncoder();
const reading = new TextDecoder();

export const concat = (parts: readonly Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** A pkt-line of `line`. */
export const pkt = (line: string | Uint8Array) => {
  const bytes = typeof line === "string" ? text.encode(line) : line;
  return concat([text.encode((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
};

/** Git's pkt-lines, each line's data; flushes are left out. */
export function pktLines(data: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at < data.length) {
    const size = reading.decode(data.subarray(at, at + 4));
    at += 4;
    if (size === "0000") continue;
    const length = Number.parseInt(size, 16) - 4;
    out.push(data.subarray(at, at + length));
    at += length;
  }
  return out;
}

const headers = (auth: Auth) => ({
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "one-github-sync",
  ...(auth && "bearer" in auth ? { authorization: `Bearer ${auth.bearer}` } : auth ? { authorization: `token ${auth.token}` } : {}),
});

// What a person reads where GitHub answered no, before the HTTP line, which is for agents.
const trouble = (status: number) =>
  status === 401 || status === 403
    ? "GitHub refused the network's GitHub App."
    : status === 404
      ? "GitHub can't find it, or the network's GitHub App isn't installed there."
      : "GitHub couldn't answer.";

async function refused(method: string, path: string, status: number, answer: string): Promise<never> {
  let message = answer;
  try {
    message = (JSON.parse(answer) as { message?: string }).message ?? answer;
  } catch {
    // Not JSON: what it said is the message.
  }
  throw new Error(`${trouble(status)}\n\nGitHub answered ${method} ${path.replace(/\?.*/, "")} with ${status}: ${message}`);
}

async function request<T>(env: Net, method: string, path: string, body: object | null, auth: Auth): Promise<T> {
  const response = await env.FETCH(API + path, {
    method,
    headers: { ...headers(auth), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const answer = await response.text();
  if (response.status < 200 || response.status > 299) return refused(method, path, response.status, answer);
  return (answer === "" ? null : JSON.parse(answer)) as T;
}

/** Makes a GitHub App from the manifest flow's `code`, as GitHub's docs say: its id, slug, owner and private key. */
export function convert(env: Net, code: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) throw new RefusedError("That isn't a code GitHub gives.");
  return request<{ id: number; slug: string; pem: string; owner: { login: string } }>(env, "POST", `/app-manifests/${code}/conversions`, null, null);
}

// What the app's JSON Web Token says, as GitHub asks for it, signed with its key (RS256): issued a minute ago, for clocks
// that differ, and good for nine more.
export function claims(appId: number) {
  const now = Math.floor(Date.now() / 1000);
  return { iat: now - 60, exp: now + 540, iss: appId };
}

/** A token for the app's installation on `org`, good for an hour, by its JSON Web Token `jwt`. */
export async function token(env: Net, jwt: string, org: string) {
  const { id } = await request<{ id: number }>(env, "GET", `/orgs/${org}/installation`, null, { bearer: jwt });
  return (await request<{ token: string }>(env, "POST", `/app/installations/${id}/access_tokens`, null, { bearer: jwt })).token;
}

/** Points the app's webhook at `url`, as JSON, active (GitHub's "Update a webhook configuration for an app", as the app). */
export const hook = (env: Net, jwt: string, url: string) =>
  request(env, "PATCH", "/app/hook/config", { url, content_type: "json" }, { bearer: jwt });

/** The repos the app's installation reaches, by their full names: owner/name. */
export async function repos(env: Net, tok: string): Promise<string[]> {
  const found: string[] = [];
  for (let page = 1; ; page++) {
    const { repositories } = await request<{ repositories: { full_name: string }[] }>(env, "GET", `/installation/repositories?per_page=100&page=${page}`, null, { token: tok });
    found.push(...repositories.map((r) => r.full_name));
    if (repositories.length < 100) return found;
  }
}

/** Makes the repo `name` on `org` as the app (GitHub's "Create an organization repository", with Administration: write). Gives its full name. */
export async function create(env: Net, tok: string, org: string, name: string, priv: boolean) {
  return (await request<{ full_name: string }>(env, "POST", `/orgs/${org}/repos`, { name, private: priv }, { token: tok })).full_name;
}

/** The pull request from `branch` that's open on `full`, or one opened from it, with `title` and `body`. */
export async function pullRequest(env: Net, tok: string, full: string, branch: string, title: string, body: string) {
  const [owner] = full.split("/");
  const open = await request<object[]>(env, "GET", `/repos/${full}/pulls?state=open&head=${owner}:${encodeURIComponent(branch)}`, null, { token: tok });
  if (open[0]) return open[0];
  const { default_branch } = await request<{ default_branch: string }>(env, "GET", `/repos/${full}`, null, { token: tok });
  return request(env, "POST", `/repos/${full}/pulls`, { title, head: branch, base: default_branch, body }, { token: tok });
}

/** A commit's subject, its first line, as GitHub has it. */
export async function subject(env: Net, tok: string, full: string, sha: string) {
  const { commit } = await request<{ commit: { message: string } }>(env, "GET", `/repos/${full}/commits/${sha}`, null, { token: tok });
  return commit.message.split("\n")[0]!;
}

/**
 * Whether GitHub's refs of `full` are other than they were when `etag` was given, as a conditional request asks
 * (`If-None-Match`, which GitHub answers 304 without counting it against the app's rate limit): `"unchanged"`, or the
 * etag to ask with next. Without an `etag`, they've moved.
 */
export async function moved(env: Net, tok: string, full: string, etag: string | null): Promise<"unchanged" | { etag: string | null }> {
  const path = `/repos/${full}/git/matching-refs/`;
  const response = await env.FETCH(API + path, { headers: { ...headers({ token: tok }), ...(etag ? { "if-none-match": etag } : {}) } });
  if (response.status === 304) return "unchanged";
  if (response.status === 200) return { etag: response.headers.get("etag") };
  // An empty repo has no refs to list, and has nothing to say it hasn't moved.
  if (response.status === 409) return { etag: null };
  return refused("GET", path, response.status, await response.text());
}

const gitHeaders = (tok: string) => ({ authorization: `Basic ${btoa(`x-access-token:${tok}`)}`, "user-agent": "git/one-github-sync" });
const url = (full: string) => `https://github.com/${full}.git`;

/** The refs a push is told first, each sha by its name, from what was told. */
export function advertisement(told: Uint8Array): Record<string, string> {
  const refs: Record<string, string> = {};
  for (const line of pktLines(told)) {
    const [sha, ref] = reading.decode(line).replace(/\n$/, "").split("\0")[0]!.split(/ (.*)/s);
    if (sha && ref && /^[0-9a-f]{40}$/.test(sha) && sha !== ZERO) refs[ref] = sha;
  }
  return refs;
}

/** GitHub's refs of `full`, each sha by its name, as a push is told them first (git's smart HTTP protocol). */
export async function advertised(env: Net, tok: string, full: string) {
  const response = await env.FETCH(`${url(full)}/info/refs?service=git-receive-pack`, { headers: gitHeaders(tok) });
  if (response.status !== 200) throw new Error(`${trouble(response.status)}\n\nGitHub answered ${response.status} for ${full}'s refs`);
  return advertisement(new Uint8Array(await response.arrayBuffer()));
}

export interface Command {
  readonly old: string;
  readonly new: string;
  readonly ref: string;
}

/**
 * Pushes each command to GitHub with `pack`, the objects the push brought (thin, against what GitHub has already), every
 * one or none, each only from `old`: what git sends a push as, straight to GitHub's `git-receive-pack`. Gives `ok`, or
 * what GitHub said.
 */
export async function receivePack(env: Net, tok: string, full: string, commands: readonly Command[], pack: Uint8Array | null): Promise<"ok" | { no: string }> {
  const caps = "report-status side-band-64k atomic delete-refs ofs-delta agent=one-github-sync";
  const lines = commands.map((c, i) => pkt(`${c.old} ${c.new} ${c.ref}${i === 0 ? `\0${caps}` : ""}\n`));
  const body = concat([...lines, text.encode("0000"), pack ?? new Uint8Array()]);
  const response = await env.FETCH(`${url(full)}/git-receive-pack`, {
    method: "POST",
    headers: { ...gitHeaders(tok), "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result" },
    body,
  });
  const answer = new Uint8Array(await response.arrayBuffer());
  if (response.status !== 200) return { no: `${response.status} ${reading.decode(answer).slice(0, 300)}` };
  // What it says comes in bands: 1 its report, 2 what its hooks said (GitHub's words), 3 why it failed.
  const bands: Record<number, Uint8Array[]> = {};
  for (const line of pktLines(answer)) (bands[line[0]!] ??= []).push(line.subarray(1));
  const report = pktLines(concat(bands[1] ?? [])).map((l) => reading.decode(l).replace(/\n$/, ""));
  // GitHub starts its band 2 with a NUL, which git would read a refusal as ending at.
  const said = reading.decode(concat([...(bands[2] ?? []), ...(bands[3] ?? [])])).split(/[\x00\r\n]+/).filter(Boolean);
  const no = report.filter((l) => l.startsWith("ng ")).map((l) => l.slice(3));
  if (report.includes("unpack ok") && no.length === 0 && !bands[3]) return "ok";
  return { no: [...new Set([...said.map((s) => s.trim()), ...no])].join(" ") };
}

// ---- git, on the server

type Program = Env<"PROGRAM">["PROGRAM"];
const bytes = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

/** Runs git in `folder`, with the token as an HTTP header for github.com where it's given. Gives its exit code and what it printed. */
export async function git(run: Program, folder: string, args: readonly string[], options: { token?: string; input?: string } = {}) {
  const auth: Record<string, string> = options.token
    ? { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${options.token}`)}` }
    : {};
  const out = await run.output("git", {
    args,
    cwd: folder,
    env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", ...auth },
    stdin: options.input ?? "",
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const [stdout, stderr] = await Promise.all([bytes(out.stdout), bytes(out.stderr)]);
  return { exit: out.code, stdout, stderr: reading.decode(stderr) };
}

async function gitText(run: Program, folder: string, args: readonly string[], options?: { token?: string; input?: string }) {
  const done = await git(run, folder, args, options);
  if (done.exit !== 0) throw new Error(`git ${args[0]} failed: ${(reading.decode(done.stdout) + done.stderr).trim()}`);
  return reading.decode(done.stdout);
}

/** The mirror of `full` on this server, fetched from GitHub first: its folder. Its branches and tags are GitHub's. */
export async function mirror(run: Program, full: string, tok: string) {
  const folder = `${run.folder}/mirrors/${full.replace("/", "--")}.git`;
  const there = await run.output("sh", { args: ["-c", 'mkdir -p "$(dirname "$1")" && [ -f "$1/HEAD" ] || git init -q --bare "$1"', "sh", folder] });
  if (there.code !== 0) throw new Error(`The mirror of ${full} couldn't be made: ${reading.decode(await bytes(there.stderr)).trim()}`);
  await gitText(run, folder, ["fetch", "-q", "--prune", url(full), "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], { token: tok });
  return folder;
}

/** The mirror's branches and tags, each ref's sha by its name. */
export async function refs(run: Program, folder: string) {
  const out: Record<string, string> = {};
  for (const line of (await gitText(run, folder, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags"])).split("\n")) {
    if (line) out[line.slice(41)] = line.slice(0, 40);
  }
  return out;
}

/** A pack of what `wants` reach that `haves` don't, those of them the mirror has, which isn't thin. */
export async function pack(run: Program, folder: string, wants: readonly string[], haves: readonly string[]) {
  const known = haves.length
    ? (await gitText(run, folder, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: haves.map((s) => `${s}\n`).join("") }))
        .split("\n")
        .filter((l) => l && !l.endsWith("missing") && l.split(" ").length === 2)
        .map((l) => l.split(" ")[0]!)
    : [];
  const done = await git(run, folder, ["pack-objects", "--stdout", "--revs", "-q"], {
    input: [...wants.map((w) => `${w}\n`), ...known.map((h) => `^${h}\n`)].join(""),
  });
  if (done.exit !== 0) throw new Error(`git pack-objects failed: ${done.stderr.trim()}`);
  return done.stdout;
}
