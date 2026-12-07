// GitHub, as its GitHub App reaches it: its REST API with an installation's token, and git's smart HTTP protocol with the
// same token — pure Workers `fetch`, with no sandbox or local git binary.
//
// - Network to GitHub: pushes go straight to GitHub's `git-receive-pack` with the pack git sent the network.
// - GitHub to Network: `uploadPack` fetches only the missing objects from GitHub's `git-upload-pack` (using Artifacts'
//   existing ref SHAs as `have`s) and hands the resulting packfile straight to Artifacts' `git-receive-pack`.
import { RefusedError, type Env } from "one";

const API = "https://api.github.com";
export const ZERO = "0".repeat(40);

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
  while (at + 4 <= data.length) {
    const size = reading.decode(data.subarray(at, at + 4));
    at += 4;
    if (size === "0000" || size === "0001" || size === "0002") continue;
    const length = Number.parseInt(size, 16) - 4;
    if (!Number.isInteger(length) || length < 0 || at + length > data.length) break;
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

export function claims(appId: number) {
  const now = Math.floor(Date.now() / 1000);
  return { iat: now - 60, exp: now + 540, iss: appId };
}

/** A token for the app's installation on `org`, by its JSON Web Token `jwt`, and when GitHub says it expires. */
export async function token(env: Net, jwt: string, org: string) {
  const { id } = await request<{ id: number }>(env, "GET", `/orgs/${org}/installation`, null, { bearer: jwt });
  const { token, expires_at } = await request<{ token: string; expires_at: string }>(env, "POST", `/app/installations/${id}/access_tokens`, null, { bearer: jwt });
  return { token, until: Date.parse(expires_at) };
}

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

/** Whether GitHub's refs of `full` changed since `etag` (`If-None-Match`). */
export async function moved(env: Net, tok: string, full: string, etag: string | null): Promise<"unchanged" | { etag: string | null }> {
  const path = `/repos/${full}/git/matching-refs/`;
  const response = await env.FETCH(API + path, { headers: { ...headers({ token: tok }), ...(etag ? { "if-none-match": etag } : {}) } });
  if (response.status === 304) return "unchanged";
  if (response.status === 200) return { etag: response.headers.get("etag") };
  if (response.status === 409) return { etag: null };
  return refused("GET", path, response.status, await response.text());
}

const gitHeaders = (tok: string) => ({ authorization: `Basic ${btoa(`x-access-token:${tok}`)}`, "user-agent": "git/one-github-sync" });
const url = (full: string) => `https://github.com/${full}.git`;

/** Parses a smart-HTTP `info/refs` advertisement into `ref -> sha` (skipping `HEAD` and peeled `^{}`). */
export function advertisement(told: Uint8Array): Record<string, string> {
  const refs: Record<string, string> = {};
  for (const line of pktLines(told)) {
    const [sha, ref] = reading.decode(line).replace(/\n$/, "").split("\0")[0]!.split(/ (.*)/s);
    if (sha && ref && /^[0-9a-f]{40}$/.test(sha) && sha !== ZERO && !ref.endsWith("^{}")) refs[ref] = sha;
  }
  return refs;
}

/** GitHub's advertised refs of `full` (`git-upload-pack` or `git-receive-pack`). */
export async function advertised(env: Net, tok: string, full: string, service: "git-receive-pack" | "git-upload-pack" = "git-receive-pack") {
  const response = await env.FETCH(`${url(full)}/info/refs?service=${service}`, { headers: gitHeaders(tok) });
  if (response.status !== 200) throw new Error(`${trouble(response.status)}\n\nGitHub answered ${response.status} for ${full}'s refs`);
  return advertisement(new Uint8Array(await response.arrayBuffer()));
}

/**
 * Fetches a Git packfile from GitHub's `git-upload-pack` (protocol v1) containing objects reachable from `wants`
 * and excluding `haves`, directly in a Worker without a sandbox or git binary.
 */
export async function uploadPack(env: Net, tok: string, full: string, wants: readonly string[], haves: readonly string[]): Promise<Uint8Array> {
  if (wants.length === 0) return new Uint8Array();
  const caps = "ofs-delta side-band-64k no-progress agent=one-github-sync";
  const body = concat([
    ...wants.map((sha, i) => pkt(`want ${sha}${i === 0 ? ` ${caps}` : ""}\n`)),
    text.encode("0000"),
    ...haves.map((sha) => pkt(`have ${sha}\n`)),
    pkt("done\n"),
  ]);
  const response = await env.FETCH(`${url(full)}/git-upload-pack`, {
    method: "POST",
    headers: {
      ...gitHeaders(tok),
      "content-type": "application/x-git-upload-pack-request",
      accept: "application/x-git-upload-pack-result",
    },
    body,
  });
  const answer = new Uint8Array(await response.arrayBuffer());
  if (response.status !== 200) {
    throw new Error(`${trouble(response.status)}\n\nGitHub git-upload-pack answered ${response.status} for ${full}: ${reading.decode(answer).slice(0, 300)}`);
  }
  const packParts: Uint8Array[] = [];
  const errors: string[] = [];
  for (const line of pktLines(answer)) {
    const band = line[0];
    if (band === 1) packParts.push(line.subarray(1));
    else if (band === 3) errors.push(reading.decode(line.subarray(1)).trim());
  }
  if (errors.length > 0) throw new Error(`GitHub upload-pack failed for ${full}: ${errors.join("; ")}`);
  return concat(packParts);
}

export interface Command {
  readonly old: string;
  readonly new: string;
  readonly ref: string;
}

/** Pushes each command to GitHub with `pack` via `git-receive-pack`. */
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
  const bands: Record<number, Uint8Array[]> = {};
  for (const line of pktLines(answer)) (bands[line[0]!] ??= []).push(line.subarray(1));
  const report = pktLines(concat(bands[1] ?? [])).map((l) => reading.decode(l).replace(/\n$/, ""));
  const said = reading.decode(concat([...(bands[2] ?? []), ...(bands[3] ?? [])])).split(/[\x00\r\n]+/).filter(Boolean);
  const no = report.filter((l) => l.startsWith("ng ")).map((l) => l.slice(3));
  if (report.includes("unpack ok") && no.length === 0 && !bands[3]) return "ok";
  return { no: [...new Set([...said.map((s) => s.trim()), ...no])].join(" ") };
}

/** Pushes commands + pack directly to an Artifacts remote URL with a Bearer token. */
export async function pushArtifacts(
  env: Net,
  remote: string,
  bearer: string,
  commands: readonly Command[],
  pack: Uint8Array,
): Promise<void> {
  if (commands.length === 0) return;
  const caps = "report-status delete-refs ofs-delta";
  const hasNew = commands.some((c) => c.new !== ZERO);
  let packBytes = pack;
  if (packBytes.byteLength === 0 && hasNew) {
    const header = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 0]);
    const sha = new Uint8Array(await crypto.subtle.digest("SHA-1", header));
    packBytes = concat([header, sha]);
  }
  const body = concat([
    ...commands.map((c, i) => pkt(`${c.old} ${c.new} ${c.ref}${i === 0 ? `\0${caps}` : ""}\n`)),
    text.encode("0000"),
    packBytes,
  ]);
  const res = await env.FETCH(`${remote}/git-receive-pack`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/x-git-receive-pack-request",
      accept: "application/x-git-receive-pack-result",
    },
    body,
  });
  const raw = new Uint8Array(await res.arrayBuffer());
  if (!res.ok) throw new Error(`Artifacts refused sync (${res.status}): ${reading.decode(raw).slice(0, 300)}`);
  const refused = pktLines(raw).map((l) => reading.decode(l)).filter((l) => l.startsWith("ng ")).map((l) => l.slice(3).trim());
  if (refused.length) throw new Error(`the network refused ${refused.join("; ")}`);
}
