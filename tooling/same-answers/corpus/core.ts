// One Core's own tools: what they answer to the people of a network, and what they refuse (`rw core tools`). Not made
// from schemas: each is a call to one of the tools of `core/runtime/src/serve/tools.json`.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { from, type Builder } from "../lib/generate.ts";

export function generate(b: Builder) {
  for (const as of ["owner", "alice"]) {
    b.add(as, "apps");
    b.add(as, "apps", { name: "gmail" });
    b.add(as, "apps", { name: "nothing-by-this-name" });
    b.add(as, "skills");
    b.add(as, "skills", { app: "gmail" });
    b.add(as, "skills", { name: "building-apps" });
    b.add(as, "skills", { name: "adding-apps" });
    b.add(as, "skills", { name: "solid-2.0" });
    b.add(as, "skills", { name: "solid-2.0", file: "CHEATSHEET.md" });
    b.add(as, "skills", { name: "solid-2.0", file: "nothing.md" });
    b.add(as, "skills", { name: "nothing" });
    b.add(as, "skills", { app: "nothing" });
    b.add(as, "skills", { file: "x.md" });
    b.add(as, "skills", { name: "gmail", app: "gmail" });
    b.add(as, "search", { query: "gmail.search" });
    b.add(as, "search", { query: "tools.gmail.search" });
    b.add(as, "search", { query: "unread email", limit: 2 });
    b.add(as, "search", { query: "zzzzqx" });
    b.add(as, "search", { query: "privacy sections" });
    b.add(as, "search", { limit: 1 });
    b.add(as, "call", { calls: { path: "tools.privacy.sections" } });
    b.add(as, "call", { calls: [{ path: "privacy.sections" }, { path: "tools.nothing.here" }, { path: "tools.apps", input: { name: "gmail" } }] });
    b.add(as, "call", { calls: { path: "tools.nothing.here" } });
    b.add(as, "call", { calls: [] });
    b.add(as, "execute", { code: "return 1 + 1" });
    b.add(as, "execute", { code: 'return await tools.apps({ name: "gmail" })' });
    b.add(as, "execute", { code: 'const a = await tools.privacy.sections({}); console.log("n", a.sections.length); return a.sections.length' });
    b.add(as, "execute", { code: 'return await Promise.all([tools.apps({}), tools.privacy.sections({}), tools.skills({})])' });
    b.add(as, "execute", { code: 'return await tools.nothing.here({})' });
    b.add(as, "execute", { code: 'return await tools.apps({ name: 1 })' });
    b.add(as, "execute", { code: 'try { await tools.apps({ name: 1 }) } catch (e) { return "caught " + e.message }' });
    b.add(as, "execute", { code: "throw new Error('boom')" });
    b.add(as, "execute", { code: "return (" });
    b.add(as, "execute", { code: "console.log('a'); console.log({ b: 1 }); return null" });
    b.add(as, "execute", { code: 'return (await search({ query: "privacy sections" }))' });
    b.add(as, "execute", { code: 'return "x".repeat(70000)' });
    b.add(as, "execute", { code: "return undefined" });
    b.add(as, "execute", { code: "" });
    b.add(as, "open", { name: "privacy" });
    b.add(as, "open", { name: "gmail" });
    b.add(as, "open", { name: "google-docs", denied: ["google-account"] });
    b.add(as, "open", { name: "google-docs" });
    b.add(as, "open", { name: "nothing-by-this-name" });
    b.add(as, "services");
    b.add(as, "install_service", { app: "gmail", service: "Gmail.Anything" });
    b.add(as, "uninstall_service", { app: "gmail", service: "Gmail.Anything" });
    b.add(as, "install_service", { app: "nothing-by-this-name", service: "X" });
    b.add(as, "add_server", { key: "not-a-key" });
    b.add(as, "remove_server", { key: "a".repeat(64) });
    b.add(as, "upload", { app: "gmail" });
    b.add(as, "upload", { app: "nothing" });
    b.add(as, "download", { target: "linux-x86_64" });
    b.add(as, "download", { target: "nothing" });
  }
  // Only an owner updates the network; an owner's Update Now waits on the network, so it's no corpus call.
  b.add("alice", "update");
  b.add("owner", "apps", { name: 1 });
  b.add("owner", "execute", { code: 1 });
  b.add("owner", "execute", {});
  events(b);
  tasks(b);
  deploys(b);
  return b.corpus();
}

// MCP's Events (`events/list`, `events/poll`, `events/subscribe`, `events/unsubscribe`) and `events_read`, over Agent Board's.
function events(b: Builder) {
  const secret = "whsec_" + Buffer.alloc(32, 7).toString("base64");
  const hook = { mode: "webhook", url: "https://example.com/hooks/agent-board", secret };
  const name = "agent-board.message_posted";
  b.add("owner", "events/list", {});
  b.add("owner", "events/list", { cursor: "agent-board.labels_changed" });
  b.add("owner", "events/list", { cursor: 5 });
  const begun = b.add("owner", "events/poll", { name });
  const cursor = from(begun, "structuredContent.cursor");
  b.add("owner", "agent-board_post", { channel: "events", body: "first thing that happened", profile: "claude", labels: {} });
  const polled = b.add("owner", "events/poll", { name, cursor });
  b.add("owner", "agent-board_post", { channel: "events", body: "second thing that happened", profile: "claude", labels: {} });
  b.add("owner", "events/poll", { name, cursor, maxEvents: 1 });
  b.add("owner", "events/poll", { name, cursor, arguments: { channel: "nowhere" } });
  b.add("owner", "events/poll", { name, cursor: "ev_9999" });
  const id = from(polled, "structuredContent.events.0.eventId");
  b.add("owner", "events_read", { id });
  b.add("owner", "events_read", { id: "nonsense" });
  b.add("owner", "events_read", { id: "evt_agent-board_network_AAAAAAAAAAAAAAAA" });
  b.add("alice", "events_read", { id });
  b.add("owner", "events/poll", {});
  b.add("owner", "events/poll", { name: "agent-board.nothing" });
  b.add("owner", "events/poll", { name, cursor: "twelve" });
  b.add("owner", "events/poll", { name, cursor: 12 });
  b.add("owner", "events/poll", { name, cursor: "ev_1", maxEvents: 0 });
  b.add("owner", "events/poll", { name, cursor: "ev_1", maxAgeMs: -1 });
  b.add("owner", "events/poll", { name, cursor: "ev_1", arguments: [] });
  b.add("owner", "events/subscribe", { name, delivery: hook });
  b.add("owner", "events/subscribe", { name, delivery: hook });
  b.add("owner", "events/subscribe", { name, delivery: { ...hook, secret: "whsec_" + Buffer.alloc(32, 8).toString("base64") }, ttlMs: null });
  b.add("owner", "events/subscribe", { name, delivery: hook, ttlMs: 60_000, arguments: { channel: "events" }, cursor: "ev_1" });
  b.add("owner", "events/subscribe", { name, delivery: { mode: "poll" } });
  b.add("owner", "events/subscribe", { name, delivery: { ...hook, url: "http://example.com/hook" } });
  b.add("owner", "events/subscribe", { name, delivery: { ...hook, secret: "whsec_c2hvcnQ=" } });
  b.add("owner", "events/subscribe", { name, delivery: { mode: "webhook" } });
  b.add("owner", "events/subscribe", { name, delivery: hook, ttlMs: 0 });
  b.add("owner", "events/subscribe", { name, delivery: hook, ttlMs: 172_800_000 });
  b.add("owner", "events/subscribe", { name: "agent-board.nothing", delivery: hook });
  b.add("owner", "events/unsubscribe", { name, delivery: hook });
  b.add("owner", "events/unsubscribe", { name, delivery: hook });
  b.add("owner", "events/unsubscribe", { name, delivery: {} });
}

// MCP's Tasks, over Backups' `check`, which says it can run as one.
function tasks(b: Builder) {
  const _meta = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } };
  const started = b.add("owner", "tools/call", { name: "backups_check", arguments: {}, _meta });
  const taskId = from(started, "structuredContent.taskId");
  b.add("owner", "tasks/get", { taskId, _meta }, undefined, { path: "structuredContent.status", isNot: "working" });
  b.add("owner", "tasks/get", { taskId });
  b.add("owner", "tasks/get", { taskId, _meta });
  b.add("alice", "tasks/get", { taskId, _meta });
  b.add("owner", "tasks/cancel", { taskId, _meta });
  b.add("owner", "tasks/update", { taskId, inputResponses: {}, _meta });
  b.add("owner", "tasks/get", { _meta });
  b.add("owner", "tasks/get", { taskId: "network/tasks/1-nothing", _meta });
  b.add("owner", "tasks/get", { taskId: "elsewhere", _meta });
  b.add("owner", "backups_check", {});
}

// An app at a git repo outside the network (a folder here, which both servers read as a trusted source), deployed for the
// network, updated when the repo has a newer commit, and what's refused. The repo is made as the corpus is generated.
function deploys(b: Builder) {
  const repo = join(process.env.SAME_ANSWERS_REPO ?? join(homedir(), ".cache", "same-answers"), "outside-repo");
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  const root = join(import.meta.dirname, "../../..");
  // Privacy, which both servers run, as an app of its own: its folder is the repo, as an app's repo of its own is.
  cpSync(join(root, "apps/privacy"), repo, { recursive: true, filter: (path) => !path.includes("node_modules") && !path.endsWith("/edge") && !path.includes("/edge/") });
  writeFileSync(join(repo, "SKILL.md"), readFileSync(join(repo, "SKILL.md"), "utf8").replace(/^name: privacy$/m, "name: outsider"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=a", "-c", "user.email=a@a", ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } }).trim();
  git("init", "--quiet", "-b", "main");
  git("add", "-A");
  git("commit", "--quiet", "-m", "first");
  const first = git("rev-parse", "HEAD");
  const from = { source: repo };
  b.add("owner", "deploy", { name: "Bad Name", from }, "network");
  b.add("owner", "deploy", { name: "outsider" }, "network");
  b.add("owner", "deploy", { name: "outsider", from: { source: repo, ref: "nothing" } }, "network");
  b.add("owner", "deploy", { name: "outsider", from: { source: join(repo, "nowhere") } }, "network");
  b.add("alice", "deploy", { name: "outsider", from }, "network");
  b.add("owner", "apps_update", { name: "outsider" }, "network");
  b.add("owner", "deploy", { name: "outsider", from }, "network");
  b.add("owner", "apps", { name: "outsider" }, "network");
  b.add("owner", "outsider_sections", {}, "network");
  b.add("owner", "deploy", { name: "outsider", from: { source: repo, commit: first } }, "network");
  b.add("owner", "apps_update", { name: "outsider" }, "network");
  b.add("owner", "apps_update", { name: "outsider" }, "network", undefined, { repo });
  b.add("owner", "apps", { name: "outsider" }, "network");
  b.add("owner", "deploy", { name: "gmail", from }, "users/owner");
  b.add("owner", "apps_update", { name: "nothing-by-this-name" }, "network");
  b.add("owner", "apps_update", { name: "gmail" }, "network");
  b.add("alice", "apps_update", { name: "gmail" }, "network");
  b.add("owner", "deploy", { name: "outsider", from: { source: repo, dirty: true } });
  b.add("owner", "deploy", { name: "outsider", files: {} }, "network");
}
