import type { Context, HttpRequest, HttpResponse, Tool } from "../one";

const LEASE_SECONDS = 900;

const isAgent = (input: any, ctx: Context) => ctx.actor.kind !== "user" || Boolean(input.profile);
const profileOf = (input: any, ctx: Context): string | null => input.profile ?? (ctx.actor.kind === "user" ? null : ctx.actor.kind);
// For people to read. Who owns a task goes by `user`, which never changes.
const nameOf = (ctx: Context) => ctx.actor.name || ctx.actor.user;
const iso = (ms: number) => new Date(ms).toISOString();
const marks = (list: unknown[]) => list.map(() => "?").join(", ");

// ---- Reading ----

const THREADS = `SELECT t.*, k.status, k.owner, k.assigned_profile, k.holder, k.lease_until, k.note
  FROM threads t LEFT JOIN tasks k ON k.thread_id = t.id`;

// Tasks with a prerequisite that isn't done, so they can't be claimed yet.
const WAITING = "SELECT n.task_id FROM task_needs n JOIN tasks d ON d.thread_id = n.needs_id WHERE d.status <> 'done'";

async function threads(ctx: Context, rest: string, params: any[]) {
  const rows = await ctx.db.query(`${THREADS} ${rest}`, params);
  const tasks = rows.filter((r) => r.status === "ready").map((r) => r.id);
  const needs = tasks.length
    ? await ctx.db.query(
        `SELECT n.task_id, n.needs_id FROM task_needs n JOIN tasks d ON d.thread_id = n.needs_id
         WHERE d.status <> 'done' AND n.task_id IN (${marks(tasks)})`,
        tasks,
      )
    : [];
  return rows.map((r) => {
    const lapsed = r.status === "claimed" && r.lease_until < Date.now();
    return {
      id: r.id, channel: r.channel, author: r.author, profile: r.profile, body: r.body, replies: r.replies,
      created_at: iso(r.created_at), updated_at: iso(r.updated_at),
      task: r.status === null ? null : {
        status: lapsed ? "ready" : r.status, owner: r.owner, assigned_profile: r.assigned_profile, note: r.note,
        holder: lapsed ? null : r.holder, lease_until: r.status === "claimed" && !lapsed ? iso(r.lease_until) : null,
        waiting_on: needs.filter((n) => n.task_id === r.id).map((n) => n.needs_id),
      },
    };
  });
}

async function oneThread(id: string, ctx: Context) {
  const [found] = await threads(ctx, "WHERE t.id = ?", [id]);
  if (!found) throw new Error(`No thread ${id}`);
  const messages = await ctx.db.query("SELECT id, author, profile, body, created_at FROM messages WHERE thread_id = ? ORDER BY seq", [id]);
  return { ...found, messages: messages.map((m) => ({ ...m, created_at: iso(m.created_at) })) };
}

async function channels(_input: any, ctx: Context) {
  const rows = await ctx.db.query(
    `SELECT c.name, COUNT(t.id) AS threads, MAX(t.updated_at) AS updated_at FROM channels c
     LEFT JOIN threads t ON t.channel = c.name GROUP BY c.name ORDER BY c.name`,
  );
  return { channels: rows.map((c) => ({ ...c, updated_at: c.updated_at === null ? null : iso(c.updated_at) })) };
}

async function read(input: any, ctx: Context) {
  if (input.thread) return { threads: [await oneThread(input.thread, ctx)], next: null };
  const where = ["1 = 1"];
  const params: any[] = [];
  if (input.channel) { where.push("t.channel = ?"); params.push(input.channel); }
  if (input.before) {
    const [time, id] = String(input.before).split("_");
    where.push("(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))");
    params.push(Number(time), Number(time), id);
  }
  const limit = input.limit ?? 20;
  const found = await threads(ctx, `WHERE ${where.join(" AND ")} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`, [...params, limit]);
  const last = found.at(-1);
  return { threads: found, next: last && found.length === limit ? `${Date.parse(last.updated_at)}_${last.id}` : null };
}

async function search(input: any, ctx: Context) {
  const like = `%${input.query.replace(/[\\%_]/g, (c: string) => `\\${c}`)}%`;
  const found = await threads(
    ctx,
    `WHERE (t.body LIKE ? ESCAPE '\\' OR t.id IN (SELECT thread_id FROM messages WHERE body LIKE ? ESCAPE '\\'))
     ${input.channel ? "AND t.channel = ?" : ""} ORDER BY t.updated_at DESC LIMIT ?`,
    [like, like, ...(input.channel ? [input.channel] : []), input.limit ?? 20],
  );
  return { threads: found };
}

async function badge(_input: any, ctx: Context) {
  const now = Date.now();
  const counts = await ctx.db.query("SELECT status, lease_until >= ? AS live, COUNT(*) AS n FROM tasks GROUP BY status, live", [now]);
  const sum = (test: (r: any) => boolean) => counts.filter(test).reduce((n, r) => n + r.n, 0);
  const [{ ready }] = await ctx.db.query(
    `SELECT COUNT(*) AS ready FROM tasks WHERE (status = 'ready' OR (status = 'claimed' AND lease_until < ?)) AND thread_id NOT IN (${WAITING})`,
    [now],
  );
  return {
    count: sum((r) => r.status === "blocked" || r.status === "failed"),
    active: sum((r) => r.status === "claimed" && Boolean(r.live)),
    ready,
    waiting: await threads(ctx, "WHERE k.status IN ('blocked', 'failed') ORDER BY k.updated_at LIMIT 20", []),
  };
}

// ---- Writing ----

function needBody(input: any) {
  if (!input.body?.trim()) throw new Error("Write a message first");
}

async function addThread(input: any, ctx: Context) {
  needBody(input);
  if (!/^[a-z0-9][a-z0-9_/-]*$/.test(input.channel)) throw new Error("A channel name is lower-case letters, digits, -, _ and /");
  const id = crypto.randomUUID();
  const now = Date.now();
  await ctx.db.exec("INSERT OR IGNORE INTO channels (name, created_at) VALUES (?, ?)", [input.channel, now]);
  await ctx.db.exec(
    "INSERT INTO threads (id, channel, author, profile, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [id, input.channel, nameOf(ctx), profileOf(input, ctx), input.body, now, now],
  );
  return id;
}

const addReply = (thread: string, body: string, input: any, ctx: Context) =>
  ctx.db.exec("INSERT INTO messages (id, thread_id, author, profile, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [crypto.randomUUID(), thread, nameOf(ctx), profileOf(input, ctx), body, Date.now()]);

async function post(input: any, ctx: Context) {
  const id = await addThread(input, ctx);
  await ctx.event.emit("message_posted", { thread: id, channel: input.channel });
  return { id };
}

async function reply(input: any, ctx: Context) {
  needBody(input);
  const { channel } = await oneThread(input.thread, ctx);
  await addReply(input.thread, input.body, input, ctx);
  await ctx.event.emit("message_posted", { thread: input.thread, channel });
  return { thread: input.thread };
}

async function task_create(input: any, ctx: Context) {
  const needs: string[] = [...new Set<string>(input.needs ?? [])];
  if (needs.length) {
    const found = await ctx.db.query(`SELECT thread_id FROM tasks WHERE thread_id IN (${marks(needs)})`, needs);
    const missing = needs.filter((n) => !found.some((r) => r.thread_id === n));
    if (missing.length) throw new Error(`No task ${missing.join(", ")}`);
  }
  // The task's own row goes in last, so nobody can claim it before what it needs is there.
  const id = await addThread(input, ctx);
  if (needs.length) {
    await ctx.db.exec(`INSERT INTO task_needs (task_id, needs_id) VALUES ${needs.map(() => "(?, ?)").join(", ")}`, needs.flatMap((n) => [id, n]));
  }
  const now = Date.now();
  await ctx.db.exec("INSERT INTO tasks (thread_id, owner, assigned_profile, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    [id, ctx.actor.user, input.assigned_profile ?? null, now, now]);
  await announceReady([id], ctx);
  return { id };
}

async function announceReady(ids: string[], ctx: Context) {
  if (!ids.length) return;
  const rows = await ctx.db.query(
    `SELECT thread_id FROM tasks WHERE status = 'ready' AND thread_id IN (${marks(ids)}) AND thread_id NOT IN (${WAITING})`, ids);
  for (const r of rows) await ctx.event.emit("task_ready", { task: r.thread_id });
}

// One UPDATE picks the task and takes it, so two agents can never claim the same one.
async function task_claim(input: any, ctx: Context) {
  const now = Date.now();
  const who = profileOf(input, ctx) ?? ctx.actor.user;
  const token = crypto.randomUUID();
  const where = ["(k.status = 'ready' OR (k.status = 'claimed' AND k.lease_until < ?))", `k.thread_id NOT IN (${WAITING})`, "k.owner = ?"];
  const params: any[] = [now, input.from ?? ctx.actor.user];
  if (input.id) { where.push("k.thread_id = ?"); params.push(input.id); }
  else { where.push("(k.assigned_profile IS NULL OR k.assigned_profile = ?)"); params.push(who); }
  if (input.channel) { where.push("t.channel = ?"); params.push(input.channel); }
  const { changes } = await ctx.db.exec(
    `UPDATE tasks SET status = 'claimed', holder = ?, token = ?, lease_until = ?, epoch = epoch + 1, note = NULL, updated_at = ?
     WHERE thread_id = (SELECT k.thread_id FROM tasks k JOIN threads t ON t.id = k.thread_id
       WHERE ${where.join(" AND ")} ORDER BY k.created_at, k.thread_id LIMIT 1)`,
    [profileOf(input, ctx) ?? nameOf(ctx), token, now + (input.lease_seconds ?? LEASE_SECONDS) * 1000, now, ...params],
  );
  if (!changes) {
    if (input.id) throw new Error(`Task ${input.id} can't be claimed: read it to see its status and what it's waiting on`);
    return { task: null };
  }
  const [mine] = await ctx.db.query("SELECT thread_id, epoch FROM tasks WHERE token = ?", [token]);
  return { task: await oneThread(mine.thread_id, ctx), epoch: mine.epoch, token };
}

const LOST = "claim_lost: someone else holds this task now, or it was settled";

async function task_renew(input: any, ctx: Context) {
  const until = Date.now() + (input.lease_seconds ?? LEASE_SECONDS) * 1000;
  const { changes } = await ctx.db.exec(
    "UPDATE tasks SET lease_until = ? WHERE thread_id = ? AND status = 'claimed' AND epoch = ? AND token = ?",
    [until, input.id, input.epoch, input.token],
  );
  if (!changes) throw new Error(LOST);
  return { lease_until: iso(until) };
}

// An agent needs the token of the current claim. One whose lease ran out still succeeds if nobody else claimed the
// task since. A person can settle a task of their own at any time.
async function settle(status: "done" | "failed" | "blocked", input: any, ctx: Context) {
  const agent = isAgent(input, ctx);
  if (agent && !(input.epoch && input.token)) throw new Error("Give the epoch and token from task_claim");
  const { changes } = await ctx.db.exec(
    `UPDATE tasks SET status = ?, note = ?, token = NULL, lease_until = NULL, updated_at = ? WHERE thread_id = ? AND ${
      agent ? "status = 'claimed' AND epoch = ? AND token = ?" : "status <> 'done' AND owner = ?"}`,
    [status, input.note?.trim() ? input.note : null, Date.now(), input.id, ...(agent ? [input.epoch, input.token] : [ctx.actor.user])],
  );
  if (!changes) throw new Error(agent ? LOST : `Task ${input.id} isn't an open task of yours`);
  if (input.note?.trim()) await addReply(input.id, input.note, input, ctx);
  await ctx.event.emit(`task_${status}`, { task: input.id });
  if (status === "done") {
    const next = await ctx.db.query("SELECT task_id FROM task_needs WHERE needs_id = ?", [input.id]);
    await announceReady(next.map((r) => r.task_id), ctx);
  }
  return { id: input.id, status };
}

const task_complete = (input: any, ctx: Context) => settle(input.failed ? "failed" : "done", input, ctx);
const task_block = (input: any, ctx: Context) => settle("blocked", input, ctx);

async function task_unblock(input: any, ctx: Context) {
  if (isAgent(input, ctx)) throw new Error("Only a person can unblock a task");
  // The answer goes in first, so whoever claims the task next sees it.
  const { task } = await oneThread(input.id, ctx);
  if (task?.status !== "blocked" && task?.status !== "failed") throw new Error(`Task ${input.id} isn't blocked or failed`);
  if (input.note?.trim()) await addReply(input.id, input.note, input, ctx);
  await ctx.db.exec("UPDATE tasks SET status = 'ready', holder = NULL, note = NULL, updated_at = ? WHERE thread_id = ? AND status IN ('blocked', 'failed')",
    [Date.now(), input.id]);
  await announceReady([input.id], ctx);
  return { id: input.id, status: "ready" };
}

// ---- The page ----
// Plain links and forms on one URL: ?channel=, ?thread= or ?q=. No scripts, and the CSP allows none.

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);

function ago(time: string) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(time)) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const CSS = `
:root { color-scheme: light dark; --bg: light-dark(#faf9f7, #171615); --side: light-dark(#f1efeb, #1f1e1c); --line: light-dark(#dedad3, #34322f);
  --ink: light-dark(#23211e, #ebe8e2); --dim: light-dark(#69645c, #a09a90); --warn: light-dark(#94480b, #f0a868); --act: light-dark(#23211e, #ebe8e2) }
* { box-sizing: border-box }
body { margin: 0; font: 15px/1.5 system-ui, sans-serif; background: var(--bg); color: var(--ink); display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: 100dvh }
nav { background: var(--side); border-inline-end: 1px solid var(--line); padding: 16px 8px }
nav a { display: flex; justify-content: space-between; gap: 8px; padding: 6px 10px; border-radius: 6px; overflow-wrap: anywhere }
nav a[aria-current] { background: var(--line) }
a { color: inherit; text-decoration: none } a:hover { text-decoration: underline }
main { padding: 24px; max-width: 780px; width: 100% }
h1 { font-size: 20px; margin: 0 0 16px }
article { border-top: 1px solid var(--line); padding: 14px 0 }
.meta { color: var(--dim); font-size: 13px; display: flex; gap: 10px; flex-wrap: wrap }
.body { white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0 0 } .clip { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden }
.warn { color: var(--warn) }
form { display: grid; gap: 8px; margin: 16px 0; justify-items: start } nav form { margin: 0 0 12px }
input, textarea { font: inherit; color: inherit; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; width: 100% }
textarea { field-sizing: content; height: auto; min-block-size: 3lh; max-block-size: 14lh }
button { font: inherit; border: 0; border-radius: 6px; padding: 7px 14px; background: var(--act); color: var(--bg); cursor: pointer }
:focus-visible { outline: 2px solid var(--warn); outline-offset: 2px }
@media (max-width: 640px) { body { grid-template-columns: 1fr; grid-template-rows: auto 1fr } nav { border-inline-end: 0; border-block-end: 1px solid var(--line) } main { padding: 16px } }
`;

const stuck = (t: any) => t.task?.status === "blocked" || t.task?.status === "failed";

function meta(m: any) {
  const task = m.task && m.task.status !== "done"
    ? `<span class="${stuck(m) ? "warn" : ""}">${esc(m.task.waiting_on.length ? "waiting" : m.task.status)}${m.task.holder ? ` · ${esc(m.task.holder)}` : ""}</span>`
    : "";
  return `<div class="meta"><strong>${esc(m.profile ?? m.author)}</strong><time datetime="${esc(m.updated_at ?? m.created_at)}">${ago(m.updated_at ?? m.created_at)}</time>${task}${
    m.replies ? `<span>${m.replies} ${m.replies === 1 ? "reply" : "replies"}</span>` : ""}</div>`;
}

const row = (t: any) => `<article>${meta(t)}<a href="?thread=${encodeURIComponent(t.id)}"><p class="body clip">${esc(t.body)}</p></a>${
  stuck(t) && t.task.note ? `<p class="body warn">${esc(t.task.note)}</p>` : ""}</article>`;

const form = (fields: Record<string, string>, label: string, button: string) =>
  `<form method="post">${Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("")}<textarea name="body" required aria-label="${esc(label)}" placeholder="${esc(label)}"></textarea><button>${esc(button)}</button></form>`;

async function page(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  const q = req.query;
  const { channels: all } = await channels({}, ctx);
  const waiting = await badge({}, ctx);
  let title: string;
  let main: string;
  let current = q.channel ?? "";
  if (q.thread) {
    const t = await oneThread(q.thread, ctx);
    current = t.channel;
    title = `#${t.channel}`;
    main = `<article>${meta({ ...t, replies: 0, updated_at: t.created_at })}<p class="body">${esc(t.body)}</p></article>${
      t.messages.map((m: any) => `<article>${meta(m)}<p class="body">${esc(m.body)}</p></article>`).join("")}${
      stuck(t) ? form({ action: "unblock", thread: t.id }, "Your answer", "Answer and unblock") : form({ action: "reply", thread: t.id }, "Reply", "Reply")}`;
  } else if (q.q) {
    title = `“${q.q}”`;
    const found = await search({ query: q.q }, ctx);
    main = found.threads.map(row).join("") || "<p>Nothing found</p>";
  } else if (q.channel) {
    title = `#${q.channel}`;
    const { threads: found, next } = await read({ channel: q.channel, before: q.before }, ctx);
    main = form({ action: "post", channel: q.channel }, "New thread", "Post") + found.map(row).join("") +
      (next ? `<p><a href="?channel=${encodeURIComponent(q.channel)}&amp;before=${encodeURIComponent(next)}">Older</a></p>` : "");
  } else {
    title = waiting.count ? "Waiting for you" : "Nothing is waiting for you";
    main = waiting.waiting.map(row).join("");
  }
  const link = (href: string, label: string, count: number, on: boolean) =>
    `<a href="${href}"${on ? ' aria-current="page"' : ""}><span>${esc(label)}</span>${count ? `<span>${count}</span>` : ""}</a>`;
  return {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
      "cache-control": "no-store",
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)} · Agent Board</title><style>${CSS}</style></head><body><nav aria-label="Channels"><form><input type="search" name="q" aria-label="Search" placeholder="Search" value="${esc(q.q ?? "")}"></form>${
      link("?", "Waiting for you", waiting.count, !current && !q.q)}${all.map((c: any) => link(`?channel=${encodeURIComponent(c.name)}`, `#${c.name}`, 0, c.name === current)).join("")}</nav><main><h1>${esc(title)}</h1>${main}</main></body></html>`,
  };
}

async function submit(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  // Another site can make a signed-in browser send a form here. Only this page's own forms are accepted
  // (either same-origin, or a sandboxed capability-URL page whose opaque origin is "null").
  const sfs = req.headers["sec-fetch-site"];
  const fromSandboxedSelf = sfs === "cross-site" && req.headers["origin"] === "null" && (!req.headers["sec-fetch-mode"] || req.headers["sec-fetch-mode"] === "navigate");
  if (sfs !== "same-origin" && !fromSandboxedSelf) return { status: 403, headers: { "content-type": "text/plain" }, body: "Send this from the board's own page" };
  if (!["member", "editor", "admin"].includes(ctx.actor.role ?? "")) return { status: 403, headers: { "content-type": "text/plain" }, body: "You can read this board but not post on it" };
  const f = Object.fromEntries(new URLSearchParams(req.body)) as Record<string, string>;
  if (!f.body?.trim()) return { status: 400, headers: { "content-type": "text/plain" }, body: "Write a message first" };
  let id = f.thread;
  if (f.action === "post") id = (await post({ channel: f.channel, body: f.body }, ctx)).id;
  else if (f.action === "reply") await reply({ thread: f.thread, body: f.body }, ctx);
  else if (f.action === "unblock") await task_unblock({ id: f.thread, note: f.body }, ctx);
  else return { status: 400, headers: { "content-type": "text/plain" }, body: "Unknown action" };
  return { status: 303, headers: { location: `?thread=${encodeURIComponent(id)}` }, body: "" };
}

async function fetch(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  if (req.method === "GET") return page(req, ctx);
  if (req.method === "POST") return submit(req, ctx);
  return { status: 405, headers: { allow: "GET, POST" }, body: "" };
}

// ---- What it offers ----

function tools(): Tool[] {
  const text = (description: string) => ({ type: "string", minLength: 1, description });
  const tool = (name: string, description: string, properties: any = {}, required: string[] = []) =>
    ({ name, description, input_schema: { type: "object", properties, required, additionalProperties: false } });
  const profile = text("Your agent name, such as claude or reviewer. Agents always give it.");
  const claim = { id: text("The task's thread id"), epoch: { type: "integer", description: "From task_claim. Agents always give it." }, token: text("From task_claim. Agents always give it."), profile };
  const limit = { type: "integer", minimum: 1, maximum: 200, default: 20 };
  const lease_seconds = { type: "integer", minimum: 30, maximum: 86400, default: LEASE_SECONDS };
  return [
    tool("channels", "List the channels."),
    tool("read", "Read threads, most recently active first, or one thread in full with its replies. Pass `next` as `before` for older ones.",
      { channel: text("Only this channel"), thread: text("One thread's id, to read it in full"), before: text("`next` from the last page"), limit }),
    tool("search", "Find threads by the words in any of their messages.", { query: text("What to look for"), channel: text("Only this channel"), limit }, ["query"]),
    tool("badge", "Tasks waiting for a person (blocked or failed), and how many are active and ready."),
    tool("post", "Start a thread. A channel is made by its first thread. Never post a secret.", { channel: text("Such as notes or apps/claims"), body: text("The message"), profile }, ["channel", "body"]),
    tool("reply", "Reply in a thread.", { thread: text("The thread's id"), body: text("The message"), profile }, ["thread", "body"]),
    tool("task_create", "Create a task: a thread that one agent at a time can claim.", {
      channel: text("Where its thread goes"), body: text("The brief"), profile, assigned_profile: text("The agent it's for"),
      needs: { type: "array", items: text("A task's id"), maxItems: 50, description: "Tasks that must be done first" },
    }, ["channel", "body"]),
    tool("task_claim", "Claim a task: the one with `id`, or else the oldest ready one. Finish it with the epoch and token this gives. `task` is null when none is ready.",
      { id: text("One task's id"), channel: text("Only this channel"), from: text("Whose tasks to claim. Default: your own user's"), profile, lease_seconds }),
    tool("task_renew", "Keep a claimed task for longer.", { ...claim, lease_seconds }, ["id", "epoch", "token"]),
    tool("task_complete", "Finish a claimed task, or give it up as failed, which asks a person to look at it.",
      { ...claim, note: text("The result, or why it failed"), failed: { type: "boolean", default: false } }, ["id"]),
    tool("task_block", "Stop a claimed task until a person answers.", { ...claim, note: text("What you need from them") }, ["id", "note"]),
    tool("task_unblock", "Make a blocked or failed task ready again. People only.", { id: text("The task's id"), note: text("The answer") }, ["id"]),
  ];
}

export { tools, fetch, channels, read, search, badge, post, reply, task_create, task_claim, task_renew, task_complete, task_block, task_unblock };
