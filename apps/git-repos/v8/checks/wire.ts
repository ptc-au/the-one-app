// The app's wire against real `git`: `bun apps/git-repos/v8/checks/wire.ts`. Real git clones, pushes, fetches, shallow-clones
// and deletes a branch through a local HTTP bridge, each of its requests one call of the tool `git` (`gitRequest`) on the
// app's real code, over a bucket kept in memory, with `git` run as the host's `PROGRAM` runs it. Prints `ok`, or throws.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

class RefusedError extends Error {
  override name = "RefusedError" as const;
}
class Actor {}
Bun.plugin({
  name: "one",
  setup(build) {
    build.module("one", () => ({
      loader: "object",
      exports: { RefusedError, Actor, defineApp: (m: unknown) => m, query: (d: unknown) => d, mutation: (d: unknown) => d, onHook: (d: unknown) => d, schedule: (d: unknown) => d, webhook: (d: unknown) => d },
    }));
  },
});
const { gitRequest, create } = (await import("../server/index.ts")) as unknown as Record<"gitRequest" | "create", { handler: (args: any, env: any, ctx: any) => Promise<any> }>;
const { Repos } = await import("../server/locks.ts");

const root = mkdtempSync(join(tmpdir(), "git-repos-wire-"));

/** The host's `PROGRAM`: runs a command to its end, as the host does. */
const PROGRAM = {
  folder: join(root, "app"),
  async output(command: string, o: { args?: string[]; cwd?: string; env?: Record<string, string>; stdin?: ReadableStream | string } = {}) {
    const proc = Bun.spawn([command, ...(o.args ?? [])], { cwd: o.cwd, env: { PATH: process.env.PATH!, ...o.env }, stdin: o.stdin === undefined ? "ignore" : typeof o.stdin === "string" ? new Blob([o.stdin]) : (o.stdin as never), stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).arrayBuffer(), proc.exited]);
    return { code: proc.exitCode ?? 1, stdout: new Blob([out]).stream(), stderr: new Blob([err]).stream() };
  },
};

/** An artifact in memory, with the bucket's conditional writes. */
let tags = 0;
class Memory {
  kept = new Map<string, { bytes: Uint8Array; etag: string }>();
  constructor(readonly name: string) {}
  async head(key: string) {
    const one = this.kept.get(key);
    return one ? { key, size: one.bytes.length, etag: one.etag } : null;
  }
  async get(key: string) {
    const one = this.kept.get(key);
    if (!one) return null;
    return { key, size: one.bytes.length, etag: one.etag, body: new Blob([one.bytes]).stream(), arrayBuffer: async () => one.bytes.buffer, text: async () => new TextDecoder().decode(one.bytes), json: async () => JSON.parse(new TextDecoder().decode(one.bytes)) };
  }
  async put(key: string, value: ReadableStream | string | Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    const was = this.kept.get(key);
    if (options?.onlyIf?.etagDoesNotMatch === "*" && was) return null;
    if (options?.onlyIf?.etagMatches && was?.etag !== options.onlyIf.etagMatches) return null;
    const bytes = new Uint8Array(await new Response(value as never).arrayBuffer());
    const etag = `e${++tags}`;
    this.kept.set(key, { bytes, etag });
    return { key, size: bytes.length, etag };
  }
  async delete(keys: string | string[]) {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.kept.delete(key);
  }
}
const artifacts = new Map<string, Memory>();
const artifact = (name: string) => artifacts.get(name) ?? (artifacts.set(name, new Memory(name)), artifacts.get(name)!);
const index = artifact("users/sam");
const BLOBS = Object.assign(index, {
  create: async (id: string) => artifact(`users/sam/made/git-repos/${id}`),
  open: async (name: string) => {
    if (!artifacts.has(name)) throw new RefusedError(`No ${name}`);
    return artifact(name);
  },
});
const env = {
  PROGRAM,
  BLOBS,
  DB: new Repos(),
  HOOKS: { validate: async () => ({ ok: true }) },
  APPS: { call: async () => ({ installers: [] }), deployed: async () => [], deploy: async () => ({}) },
};
const background: Promise<unknown>[] = [];
const ctx = { caller: { kind: "person", user: "users/sam" }, subject: "users/sam", waitUntil: (work: Promise<unknown>) => void background.push(work) };

await create.handler({ name: "notes" }, env, ctx);
const NAME = "users/sam/made/git-repos/notes";

/** git's HTTP transport, carried as calls of the tool `git`. */
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.slice(`/${NAME}/`.length) + url.search;
    const body = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : undefined;
    try {
      return await gitRequest.handler(
        { repo: NAME, path, body: body && body.length ? Buffer.from(body).toString("base64") : undefined, protocol: request.headers.get("git-protocol") ?? undefined, encoding: request.headers.get("content-encoding") ?? undefined },
        env,
        ctx,
      );
    } catch (error) {
      return new Response(String(error), { status: 500 });
    }
  },
});
const remote = `http://localhost:${server.port}/${NAME}`;

const identity = { GIT_AUTHOR_NAME: "Sam", GIT_AUTHOR_EMAIL: "sam@example.com", GIT_COMMITTER_NAME: "Sam", GIT_COMMITTER_EMAIL: "sam@example.com", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
async function git(cwd: string, ...args: string[]) {
  const proc = Bun.spawn(["git", ...args], { cwd, env: { PATH: process.env.PATH!, ...identity }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code: proc.exitCode, out: out.trim(), err: err.trim() };
}
async function must(cwd: string, ...args: string[]) {
  const done = await git(cwd, ...args);
  if (done.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${done.err || done.out}`);
  return done.out;
}
const expect = (what: string, ok: boolean, detail?: unknown) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};
const folder = (name: string) => join(root, name);

try {
  // Push a first branch from a new clone of the empty repo.
  await must(root, "clone", "-q", remote, "a");
  const a = folder("a");
  await must(a, "checkout", "-q", "-b", "main");
  writeFileSync(join(a, "todo.txt"), "tent\n");
  await must(a, "add", ".");
  await must(a, "commit", "-q", "-m", "First");
  await must(a, "push", "-q", "origin", "main");
  const first = await must(a, "rev-parse", "HEAD");
  expect("the push moved main", (await must(a, "ls-remote", "origin", "refs/heads/main")).startsWith(first));

  // Fetch: another clone gets it, and then what's pushed after.
  await must(root, "clone", "-q", remote, "b");
  const b = folder("b");
  expect("a clone has the commit", (await must(b, "log", "-1", "--format=%s")) === "First");
  writeFileSync(join(a, "todo.txt"), "tent\nstove\n");
  await must(a, "commit", "-q", "-am", "Second");
  await must(a, "push", "-q", "origin", "main");
  await must(b, "fetch", "-q", "origin");
  expect("a fetch brings the newest commit", (await must(b, "log", "-1", "--format=%s", "origin/main")) === "Second");

  // A push from behind is refused, and nothing it said is lost.
  writeFileSync(join(b, "other.txt"), "x\n");
  await must(b, "add", ".");
  await must(b, "commit", "-q", "-m", "From behind");
  const refused = await git(b, "push", "origin", "HEAD:refs/heads/main");
  expect("a push from behind is refused", refused.code !== 0, refused.err);
  expect("main is still the second commit", (await must(a, "ls-remote", "origin", "refs/heads/main")).startsWith(await must(a, "rev-parse", "HEAD")));

  // A second branch, a tag, and a pull request ref.
  await must(b, "push", "-q", "origin", "HEAD:refs/heads/feature");
  await must(a, "tag", "v1");
  await must(a, "push", "-q", "origin", "v1");
  await must(b, "push", "-q", "origin", "HEAD:refs/pull/wording");
  const refs = await must(a, "ls-remote", "origin");
  expect("the remote has the branch, the tag and the pull request", ["refs/heads/feature", "refs/tags/v1", "refs/pull/wording"].every((ref) => refs.includes(ref)), refs);

  // Shallow: a clone of one commit's depth, which can still push on.
  await must(root, "clone", "-q", "--depth", "1", "--branch", "feature", remote, "shallow");
  const shallow = folder("shallow");
  expect("a shallow clone has one commit", (await must(shallow, "rev-list", "--count", "HEAD")) === "1");
  writeFileSync(join(shallow, "more.txt"), "y\n");
  await must(shallow, "add", ".");
  await must(shallow, "commit", "-q", "-m", "From shallow");
  await must(shallow, "push", "-q", "origin", "feature");
  expect("a push from a shallow clone lands", (await must(a, "ls-remote", "origin", "refs/heads/feature")).startsWith(await must(shallow, "rev-parse", "HEAD")));

  // Delete a branch.
  await must(a, "push", "-q", "origin", "--delete", "feature");
  expect("a deleted branch is gone", !(await must(a, "ls-remote", "origin")).includes("refs/heads/feature"));

  // The bucket holds what git sees: a fresh clone of it is the same.
  await must(root, "clone", "-q", remote, "c");
  expect("a fresh clone has main's newest commit", (await must(folder("c"), "log", "-1", "--format=%s")) === "Second");
  await Promise.all(background);
  console.log("ok");
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
