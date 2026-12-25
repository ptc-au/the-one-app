import type { Context, HttpRequest, HttpResponse, Tool } from "../one";

const LEASE_SECONDS = 900;
const CHANNEL_NAME = /^[a-z0-9][a-z0-9_/-]*$/;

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
     LEFT JOIN threads t ON t.channel = c.name GROUP BY c.name`,
  );
  // project-2 comes before project-10.
  const key = (c: any) => c.name.replace(/\d+/g, (d: string) => d.padStart(12, "0"));
  rows.sort((a, b) => (key(a) < key(b) ? -1 : 1));
  return { channels: rows.map((c): any => ({ ...c, updated_at: c.updated_at === null ? null : iso(c.updated_at) })) };
}

async function read(input: any, ctx: Context) {
  if (input.thread) return { threads: [await oneThread(input.thread, ctx)], next: null };
  return latest(input.channel ? ["t.channel = ?"] : [], input.channel ? [input.channel] : [], input, ctx);
}

/** Most recently active first. `next` is the `before` that gives older ones. */
async function latest(where: string[], params: any[], input: any, ctx: Context) {
  if (input.before) {
    const [time, id] = String(input.before).split("_");
    where.push("(t.updated_at < ? OR (t.updated_at = ? AND t.id < ?))");
    params.push(Number(time), Number(time), id);
  }
  const limit = input.limit ?? 20;
  // One more than asked for says whether there are older ones.
  const more = await threads(ctx, `${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.updated_at DESC, t.id DESC LIMIT ?`, [...params, limit + 1]);
  const found = more.slice(0, limit);
  const last = found.at(-1);
  return { threads: found, next: last && more.length > limit ? `${Date.parse(last.updated_at)}_${last.id}` : null };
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

const STUCK = "k.status IN ('blocked', 'failed')";

async function badge(input: any, ctx: Context) {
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
    waiting: await threads(ctx, `WHERE ${STUCK} ORDER BY k.updated_at, t.id LIMIT ?`, [input.limit ?? 20]),
  };
}

// ---- Writing ----

function needBody(input: any) {
  if (!input.body?.trim()) throw new Error("Write a message first");
}

async function addThread(input: any, ctx: Context) {
  needBody(input);
  if (!CHANNEL_NAME.test(input.channel)) throw new Error("A channel name is lower-case letters, digits, -, _ and /");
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
// Plain links and forms on one URL: ?channel=, ?thread=, ?q= or ?new=1. No scripts, and the CSP allows none.

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const UNESCAPES = Object.fromEntries(Object.entries(ESCAPES).map(([c, entity]) => [entity, c]));
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ESCAPES[c]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The reader's own date and time. Core says their offset in `now`. */
function local(time: string, ctx: Context) {
  const [, sign, h, m] = /([+-])(\d\d):(\d\d)$/.exec(ctx.now) ?? ["", "+", "00", "00"];
  const minutes = (sign === "-" ? -1 : 1) * (Number(h) * 60 + Number(m));
  const d = new Date(Date.parse(time) + minutes * 60_000);
  const hour = d.getUTCHours();
  return {
    day: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`, weekday: DAYS[d.getUTCDay()], year: d.getUTCFullYear(),
    clock: `${hour % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${hour < 12 ? "am" : "pm"}${minutes ? "" : " UTC"}`,
  };
}

/** How long ago, or the date once that says more. Hovering gives the exact time. */
function when(time: string, ctx: Context) {
  const { day, weekday, year, clock } = local(time, ctx);
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 1000));
  const shown = s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago`
    : s < 604800 ? `${Math.floor(s / 86400)}d ago` : year === local(ctx.now, ctx).year ? day : `${day} ${year}`;
  return `<time datetime="${esc(time)}" title="${weekday} ${day} ${year}, ${clock}">${shown}</time>`;
}

const num = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

/** A name for people to read: `claude-code` is Claude Code, `users/kim` is Kim, and an id is nobody's name. */
function human(name: string | null | undefined) {
  const last = String(name ?? "").trim().split("/").at(-1) ?? "";
  if (!last || /^[0-9a-f-]{20,}$/i.test(last)) return "Someone";
  if (/[A-Z\s]/.test(last)) return last;
  return last.split("@")[0].split(/[-_.]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Someone";
}

// Markdown, as agents write it. Everything is escaped before any tag goes in, and only http and https become links.
const LINK = "https?:\\/\\/(?:[^\\s()<>]|\\([^\\s()<>]*\\))+"; // An address may hold pairs of brackets.
const TITLE = "(?:\\s+\"[^\"\\n]*\")?";
const RULES = {
  // A backslash is only an escape outside code, so whichever comes first wins.
  literal: /\\([!-/:-@[-`{-~])|(`+)(.+?)\2(?!`)/g,
  imageLink: new RegExp(`\\[!\\[([^\\[\\]\\n]*)\\]\\([^\\s)]*${TITLE}\\)\\]\\((${LINK})${TITLE}\\)`, "g"),
  image: new RegExp(`!\\[([^\\[\\]\\n]*)\\]\\((?:(${LINK})|[^\\s)]*)${TITLE}\\)`, "g"),
  link: new RegExp(`\\[([^\\[\\]\\n]+)\\]\\((${LINK})${TITLE}\\)`, "g"),
  bare: new RegExp(LINK.replaceAll("<>", "<>\\u0001\\u0002"), "g"),
};
const anchor = (url: string, kind = "") => `<a${kind} href="${esc(url)}" target="_blank" rel="noopener noreferrer">`;

function inline(text: string): string {
  const kept: string[] = [];
  const keep = (html: string) => `\u0001${kept.push(html) - 1}\u0002`;
  const restore = (html: string): string => html.replace(/\u0001(\d+)\u0002/g, (_, i) => restore(kept[Number(i)]));
  const image = (alt: string, url?: string) => {
    const label = `Image${alt.trim() ? `: ${esc(alt.trim())}` : ""}`;
    return keep(url ? `${anchor(url, ' class="image"')}${label}</a>` : `<span class="image">${label}</span>`);
  };
  const marked = text
    .replace(/[\u0001-\u0003]/g, "")
    .replace(RULES.literal, (_, escaped, _ticks, code) => keep(escaped ? esc(escaped) : `<code>${esc(code.trim() || code)}</code>`))
    .replace(RULES.imageLink, (_, alt, url) => image(alt, url))
    .replace(RULES.image, (_, alt, url) => image(alt, url))
    .replace(RULES.link, (_, label, url) => `${keep(anchor(url))}${label}${keep("</a>")}`)
    .replace(RULES.bare, (found) => {
      const url = found.replace(/[.,;:!?'"*_~]+$/, "");
      return `${keep(`${anchor(url)}${esc(url)}</a>`)}${found.slice(url.length)}`;
    });
  return restore(esc(marked)
    .replace(/\*\*\*(\S|\S.*?\S)\*\*\*/g, "<strong><em>$1</em></strong>")
    // Stars between two digits or inside a word are sums and globs, such as 2*3*4.
    .replace(/(^|[^\d*])\*\*(\S|\S.*?\S)\*\*(?!\*)/g, "$1<strong>$2</strong>")
    .replace(/(^|[^\p{L}\p{N}*])\*([^*\s]|[^*\s][^*]*[^*\s])\*(?![\p{L}\p{N}*])/gu, "$1<em>$2</em>")
    .replace(/(^|[\s(])_([^_\s]|[^_\s][^_]*[^_\s])_(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>")
    .replace(/~~(\S|\S.*?\S)~~/g, "<s>$1</s>"));
}

/** The words of one line, without its Markdown marks. */
const plain = (line: string) => inline(line).replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt|quot|#39);/g, (whole) => UNESCAPES[whole]).trim();

const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
/** Splits a table's row. A pipe in code, or after a backslash, is text. */
const cells = (row: string) => row
  .replace(/\\\||(`+).+?\1(?!`)/g, (found) => found.replaceAll("\\|", "|").replaceAll("|", "\u0003"))
  .trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.replaceAll("\u0003", "|").trim()));

/** The line of dashes under a table's head. */
const isTableRule = (line = "") => line.includes("|") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line);

function markdown(source: string, depth = 0): string {
  if (depth > 5) return `<p>${esc(source)}</p>`;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  /** Takes lines from `i` for as long as `test` holds, and gives them with the index after them. */
  const take = (i: number, test: (line: string) => boolean): [string[], number] => {
    let end = i;
    while (end < lines.length && test(lines[end])) end++;
    return [lines.slice(i, end), end];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)/.exec(line)?.[1];
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    const item = ITEM.exec(line);
    if (fence) {
      flush();
      const [code, end] = take(i + 1, (l) => !l.trim().startsWith(fence));
      out.push(`<pre tabindex="0"><code>${esc(code.join("\n"))}</code></pre>`);
      i = end + 1;
    } else if (!line.trim()) {
      flush();
      i++;
    } else if (heading) {
      flush();
      const level = heading[1].length < 3 ? "h3" : "h4";
      out.push(`<${level}>${inline(heading[2])}</${level}>`);
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      i++;
    } else if (/^\s*>/.test(line)) {
      flush();
      const [quoted, end] = take(i, (l) => /^\s*>/.test(l));
      out.push(`<blockquote>${markdown(quoted.map((l) => l.replace(/^\s*> ?/, "")).join("\n"), depth + 1)}</blockquote>`);
      i = end;
    } else if (line.includes("|") && isTableRule(lines[i + 1])) {
      flush();
      const [rows, end] = take(i + 2, (l) => l.includes("|"));
      const row = (l: string, tag: string) => `<tr>${cells(l).map((c) => `<${tag}>${c}</${tag}>`).join("")}</tr>`;
      out.push(`<div class="table" tabindex="0"><table><thead>${row(line, "th")}</thead><tbody>${rows.map((l) => row(l, "td")).join("")}</tbody></table></div>`);
      i = end;
    } else if (item) {
      flush();
      const indent = item[1].length;
      const ordered = /\d/.test(item[2]);
      const items: string[] = [];
      while (i < lines.length) {
        const next = ITEM.exec(lines[i]);
        if (!next || next[1].length > indent || /\d/.test(next[2]) !== ordered) break;
        // What's indented under an item belongs to it.
        const [under, end] = take(i + 1, (l) => l.trim() !== "" && /^\s*/.exec(l)![0].length > indent);
        const trim = Math.min(...under.map((l) => /^\s*/.exec(l)![0].length));
        const box = /^\[([ x])\]\s+(.*)$/i.exec(next[3]);
        const text = box ? `${box[1] === " " ? "☐" : "☑"} ${box[2]}` : next[3];
        items.push(`<li${box ? ' class="box"' : ""}>${inline(text)}${under.length ? markdown(under.map((l) => l.slice(trim)).join("\n"), depth + 1) : ""}</li>`);
        i = end;
      }
      out.push(ordered ? `<ol start="${parseInt(item[2], 10)}">${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
    } else {
      para.push(line);
      i++;
    }
  }
  flush();
  return out.join("");
}

/** Lines with no words of their own. */
const isBare = (line: string) => !line.trim() || /^\s*(```|~~~)/.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line) || isTableRule(line);

/** Cuts at a word, so that at most `max` letters show. */
function clip(s: string, max: number) {
  if ([...s].length <= max) return s;
  const cut = [...s].slice(0, max - 1).join("");
  return `${cut.slice(0, cut.lastIndexOf(" ") > max / 2 ? cut.lastIndexOf(" ") : undefined).replace(/[\s,;:.–-]+$/, "")}…`;
}

/** A post's title, and what's left to read under it. The title is its heading, or else its first sentence. One that
 *  can't be lifted out cleanly, such as an item of a list, stays in the text too. */
function split(body: string): { title: string; html: string; rest: string } {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => !isBare(l));
  if (at < 0) return { title: "Untitled", html: "Untitled", rest: body };
  const line = lines[at].trim();
  const lift = (text: string, left: string) =>
    ({ title: plain(text), html: inline(text), rest: [left, ...lines.slice(at + 1)].join("\n").replace(/^\n+/, "") });
  const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)?.[1];
  const first = lines.slice(0, at).every((l) => !l.trim());
  if (first && heading && plain(heading)) return lift(heading, "");
  if (first && !/^>/.test(line) && !ITEM.test(line) && !(line.includes("|") && isTableRule(lines[at + 1]))) {
    const sentence = /^.{12,}?[.!?](?=\s+[^\s\p{Ll}])/u.exec(line)?.[0] ?? line;
    const left = line.slice(sentence.length).trim();
    // The cut may not fall inside a link, code or bold.
    const whole = [plain(sentence), plain(left)].filter(Boolean).join(" ") === plain(line).replace(/\s+/g, " ");
    if (whole && plain(sentence) && [...plain(sentence)].length <= 200) return lift(sentence.replace(/([^.])\.$/, "$1"), left);
  }
  const title = clip(plain(line.replace(/^[\s#>]+/, "").replace(ITEM, "$3")) || "Untitled", 90);
  return { title, html: esc(title), rest: body };
}

/** A post in a list: its title, then how it goes on. */
function summary(body: string) {
  const { title, rest } = split(body);
  const text = rest.split("\n").slice(0, 40).filter((l) => !isBare(l))
    .map((l) => plain(l.replace(/^[\s#>]+/, "").replace(ITEM, "$3"))).filter(Boolean).join(" ");
  // A title that was cut goes on here.
  const start = title.replace(/…$/, "");
  const left = text.startsWith(start) ? text.slice(start.length).trim() : text;
  return { title, rest: clip(start !== title && left !== text ? `…${left}` : left, 280) };
}

const CSS = `
:root { color-scheme: light dark; --bg: #fff; --side: #f8f8f7; --fill: #f0f0ee; --line: #ececea; --ink: #1c1c1b; --dim: #62625e;
  --gold: #875700; --bad: #b3261e; --good: #1b7040; --blue: #1d5f91; --code: #f6f6f4 }
@media (prefers-color-scheme: dark) { :root { --bg: #171717; --side: #1b1b1b; --fill: #262626; --line: #272727; --ink: #ededec; --dim: #a0a09e;
  --gold: #dcb35c; --bad: #f28b80; --good: #86c79d; --blue: #8dbfe0; --code: #1f1f1f } }
* { box-sizing: border-box }
html { -webkit-text-size-adjust: 100%; scroll-padding-block: 72px 200px }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); display: grid; grid-template-columns: 240px minmax(0, 1fr); min-height: 100dvh }
a { color: inherit; text-decoration: none }
svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round }
:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }

aside { background: var(--side); border-inline-end: 1px solid var(--line); padding: 16px 10px; position: sticky; top: 0; height: 100dvh; overflow-y: auto }
.links { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1px } .links h2 { font-size: 12px; font-weight: 500; color: var(--dim); margin: 18px 10px 4px }
.links h3 { font-size: 13px; font-weight: 500; color: var(--dim); margin: 6px 10px 2px } .links .in { padding-inline-start: 22px }
.links a { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 32px; padding: 4px 10px; border-radius: 6px }
.links a > span:first-child, .links h3 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.links a:focus-visible { outline-offset: -2px }
.links a:hover { background: var(--fill) } .links a[aria-current] { background: var(--fill); font-weight: 500 }
.count { flex: none; background: var(--gold); color: var(--bg); border-radius: 9px; min-width: 18px; padding: 0 5px; font: 600 11px/18px system-ui, sans-serif; text-align: center }
.search { position: relative; margin: 0 0 8px } .search svg { position: absolute; inset: 0 auto 0 10px; margin-block: auto; color: var(--dim); pointer-events: none }
.search input { padding: 6px 10px 6px 34px; background: var(--bg) }
.top { display: none }

main { width: 100%; max-width: 800px; margin-inline: auto; padding: 24px 28px 40px; min-width: 0 }
.head, .bar { display: flex; align-items: center; justify-content: space-between; gap: 12px } .head { margin-bottom: 16px; min-height: 36px } .bar { margin-bottom: 8px }
h1 { font-size: 20px; line-height: 1.3; margin: 0; min-width: 0; overflow-wrap: anywhere } main > h2 { font-size: 13px; font-weight: 500; color: var(--dim); margin: 28px 0 8px }
.back { display: flex; align-items: center; gap: 4px; min-width: 0; color: var(--dim); font-size: 14px; min-height: 28px; margin-inline-start: -4px } .back:hover { color: var(--ink) }
.back span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.tools { display: flex; align-items: center; gap: 4px; flex: none; margin-inline-end: -8px }
.quiet { font-size: 13px; line-height: 20px; display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 32px; min-width: 32px; padding: 0 8px; border: 0; border-radius: 6px; background: none; color: var(--dim); white-space: nowrap }
.quiet:hover { background: var(--fill); color: var(--ink); opacity: 1 } .quiet svg { width: 15px; height: 15px }
.skip { position: fixed; inset: 8px auto auto 8px; z-index: 3; padding: 8px 14px; border-radius: 8px; background: var(--ink); color: var(--bg); font-weight: 500 } .skip:not(:focus) { clip-path: inset(50%) }
.tabs { display: flex; gap: 4px; margin: -4px 0 12px } .tabs a { padding: 4px 10px; border-radius: 6px; font-size: 14px; color: var(--dim) } .tabs a:hover { color: var(--ink) } .tabs a[aria-current] { background: var(--fill); color: var(--ink); font-weight: 500 }

.list { margin-inline: -12px }
.row { display: block; position: relative; padding: 13px 12px; border-radius: 8px } .row + .row::before { content: ""; position: absolute; inset: 0 12px auto; border-top: 1px solid var(--line) }
.row:hover { background: var(--fill) } .row:focus-visible { outline-offset: -2px }
.row .line { display: flex; align-items: baseline; justify-content: space-between; gap: 16px }
.row h3 { font-size: 15px; font-weight: 500; line-height: 1.4; margin: 0; min-width: 0; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden }
.row p { margin: 1px 0 0; color: var(--dim); font-size: 14px; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 1; overflow: hidden }
.who { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 0; font-size: 13px; line-height: 20px; color: var(--dim) } .row .who { margin-top: 3px } .who strong { font-weight: 400 }
.who > * { flex: none } .who > .cut { flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap } .who > .owner { flex-shrink: 0; max-width: 35% } .who > .channel { min-width: min(5ch, 25%) }
.status { flex: none; max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 20px; color: var(--dim) }
.status::before { content: ""; display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-inline-end: 7px; vertical-align: 1px; background: var(--tone, var(--dim)) }
.claimed { --tone: var(--good) } .blocked { --tone: var(--gold) } .failed { --tone: var(--bad) }

.post { padding: 16px 0; border-top: 1px solid var(--line) } .post:first-of-type { border-top: 0; padding-top: 4px } .post h1 { margin-top: 6px } .post .line { display: flex; justify-content: space-between; gap: 8px } .post .who strong { color: var(--ink); font-weight: 500 }
.body { margin-top: 8px; overflow-wrap: anywhere } .body > :first-child { margin-top: 0 } .body > :last-child { margin-bottom: 0 }
.body p, .body ul, .body ol, .body pre, .body blockquote, .table { margin: 10px 0 } .body h3 { font-size: 17px; margin: 18px 0 6px } .body h4 { font-size: 15px; margin: 16px 0 4px }
.body ul, .body ol { padding-inline-start: 22px } .body li { margin: 3px 0 } .body .box { list-style: none; margin-inline-start: -20px } .body li > ul, .body li > ol { margin: 3px 0 }
.body .image { font-size: 13px; border: 1px solid var(--line); border-radius: 6px; padding: 1px 7px; background: var(--code); text-decoration: none } .body a, .needs a { color: var(--blue); text-decoration: underline; text-underline-offset: 2px }
.body code { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--code); border-radius: 4px; padding: 1px 5px }
.body pre { background: var(--code); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; overflow-x: auto } .body pre code { background: none; padding: 0; overflow-wrap: normal }
.body blockquote { border-inline-start: 3px solid var(--line); padding-inline-start: 12px; color: var(--dim); margin-inline: 0 } .body hr { border: 0; border-top: 1px solid var(--line); margin: 16px 0 }
.table { overflow-x: auto } table { border-collapse: collapse; font-size: 14px; overflow-wrap: normal } th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: start; vertical-align: top } th { background: var(--code); font-weight: 600 }
.needs { font-size: 14px; color: var(--dim); margin: 10px 0 0; padding-inline-start: 18px }

input, textarea { font: inherit; color: inherit; background: var(--code); border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; width: 100% }
::placeholder { color: var(--dim); opacity: 1 } :is(input, textarea):focus { outline: 2px solid var(--blue); outline-offset: -1px }
textarea { display: block; resize: vertical; field-sizing: content; min-block-size: 4lh; max-block-size: 14lh }
.composer { display: grid; gap: 10px; margin: 0 0 16px } .composer label { font-size: 13px; font-weight: 500; display: grid; gap: 4px }
.thread .composer { position: sticky; bottom: 0; background: var(--bg); padding: 12px 0 16px; margin: 8px 0 -40px } .thread textarea { min-block-size: 2lh }
.acts { display: flex; flex-wrap: wrap; gap: 8px }
/* One line until someone writes in it. It closes a moment late, so what they click under it doesn't move away first. */
.compact textarea { min-block-size: 3lh; transition: min-block-size .15s } .compact .acts { transition: display .15s allow-discrete }
.compact:not(:focus-within):not(:has(textarea:not(:placeholder-shown))) { gap: 0; transition: gap 0s .4s }
.compact:not(:focus-within):not(:has(textarea:not(:placeholder-shown))) textarea { min-block-size: calc(1lh + 18px); resize: none; transition-delay: .4s }
.compact:not(:focus-within):not(:has(textarea:not(:placeholder-shown))) .acts { display: none; transition-delay: .3s }
@media (prefers-reduced-motion: reduce) { .compact textarea { transition-duration: 0s } }
button, .button { font: 500 14px/20px system-ui, -apple-system, sans-serif; display: inline-flex; align-items: center; justify-content: center; gap: 6px; border: 1px solid transparent; border-radius: 8px; padding: 7px 14px; background: var(--ink); color: var(--bg); cursor: pointer; white-space: nowrap }
button:hover, .button:hover { opacity: .88 } button.plain { background: var(--fill); color: var(--ink) }
.notice { border-radius: 8px; padding: 10px 14px; margin: 0 0 16px; color: var(--bad); background: color-mix(in srgb, var(--bad) 12%, transparent) }
.empty { color: var(--dim); margin: 0; padding: 28px 16px; text-align: center }
.older { margin: 12px 0 0 }

@media (max-width: 720px) {
  body { display: block; font-size: 16px } aside { display: none }
  .top { display: flex; align-items: center; gap: 8px; position: sticky; top: 0; z-index: 2; background: var(--side); border-bottom: 1px solid var(--line); padding: calc(6px + env(safe-area-inset-top)) 12px 6px }
  .top details { flex: 1; min-width: 0 } .top summary { display: flex; align-items: center; gap: 6px; min-height: 44px; padding: 0 4px; font-weight: 600; font-size: 17px; cursor: pointer; list-style: none }
  .top summary::-webkit-details-marker { display: none } .top summary > span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap } .top details[open] summary > svg { rotate: 180deg }
  .menu { position: absolute; inset: 100% 0 auto; background: var(--side); border-bottom: 1px solid var(--line); box-shadow: 0 12px 24px #0003; padding: 12px; max-height: 70dvh; overflow-y: auto }
  .links a { min-height: 44px } .top .button { width: 44px; height: 44px; padding: 0; background: none; color: var(--ink) } .top svg { width: 20px; height: 20px } .menu .search svg { width: 18px; height: 18px } .menu .count { display: none }
  main { padding: 16px 16px calc(32px + env(safe-area-inset-bottom)) } .head { min-height: 0; margin-bottom: 14px } .tools a[href^="?new"] { display: none } h1 { font-size: 22px }
  .quiet { min-height: 44px; min-width: 44px } .quiet svg { width: 18px; height: 18px } .tools { margin-inline-end: -12px } .tabs a { min-height: 44px; align-content: center }
  .bar { margin-top: -10px } .back { min-height: 44px; font-size: 16px } input, textarea { font-size: 16px } .acts button { min-height: 44px; font-size: 16px; padding-inline: 16px }
  .thread .composer { position: static; margin-bottom: 0 } .row p { font-size: 15px } textarea { max-block-size: 30dvh }
  .thread .compact { position: sticky; margin-bottom: calc(-32px - env(safe-area-inset-bottom)); padding-bottom: calc(12px + env(safe-area-inset-bottom)) }
}
`;

const svg = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const ICONS = { search: svg("M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10Zm3.6-1.4L14 14"), plus: svg("M8 3v10M3 8h10"), down: svg("m4 6 4 4 4-4"), back: svg("M10 3 5 8l5 5"), refresh: svg("M13 8a5 5 0 1 1-1.5-3.5L13 6M13 2.5V6H9.5") };

const stuck = (t: any) => t.task?.status === "blocked" || t.task?.status === "failed";
const canPost = (ctx: Context) => ["member", "editor", "admin"].includes(ctx.actor.role ?? "");
const isMine = (t: any, ctx: Context) => t.task?.owner === ctx.actor.user;
const canClaim = (t: any, ctx: Context) => isMine(t, ctx) && t.task.status === "ready" && !t.task.waiting_on.length;
const canComplete = (t: any, ctx: Context) => isMine(t, ctx) && t.task.status !== "done";

function byline(m: any, full: boolean) {
  const name = human(m.profile ?? m.author);
  const person = human(m.author);
  return `<strong class="cut" title="${esc(name)}">${esc(name)}</strong>${
    full && m.profile && person !== "Someone" && person !== name ? `<span class="cut owner">for ${esc(person)}</span>` : ""}`;
}

/** A dot and a word for how a task stands. In a list, an open one is nothing to point out. */
function status({ task }: any, full: boolean) {
  if (!task || (task.status === "ready" && !task.waiting_on.length && !full)) return "";
  const n = task.waiting_on.length;
  const [short, long] = n ? ["Waiting", `Waiting on ${n} ${n === 1 ? "task" : "tasks"}`]
    : task.status === "ready" ? ["Open", task.assigned_profile ? `Open for ${human(task.assigned_profile)}` : "Open"]
    : task.status === "claimed" ? ["Claimed", `Claimed by ${human(task.holder)}`]
    : [task.status[0].toUpperCase() + task.status.slice(1)];
  return `<span class="status ${esc(task.status)}" title="${esc(long ?? short)}">${esc(full ? long ?? short : short)}</span>`;
}

function row(t: any, ctx: Context, showChannel: boolean) {
  const { title, rest } = summary(t.body);
  const more = stuck(t) && t.task.note ? summary(t.task.note).title : rest;
  // Whoever made a task owns it. Its answer is theirs to give, so a row says when that's someone else.
  const others = stuck(t) && !isMine(t, ctx);
  return `<a class="row" href="?thread=${encodeURIComponent(t.id)}"><div class="line"><h3>${esc(title)}</h3>${status(t, false)}</div>${
    more ? `<p>${esc(more)}</p>` : ""}<div class="who">${byline(t, others)}${
    showChannel ? `<span class="cut channel" title="#${esc(t.channel)}">#${esc(t.channel)}</span>` : ""}${when(t.updated_at, ctx)}</div></a>`;
}
const list = (threads: any[], ctx: Context, showChannel: boolean) => `<div class="list">${threads.map((t) => row(t, ctx, showChannel)).join("")}</div>`;
const older = (query: string, next: string | null) => next ? `<p class="older"><a class="quiet" href="?${query}before=${encodeURIComponent(next)}">Older</a></p>` : "";

/** The one form for writing. Each button says what happens to the text, and only the first needs some. */
function composer(fields: string, label: string, buttons: [action: string, title: string][], draft: string, compact = false) {
  return `<form method="post" class="composer${compact ? " compact" : ""}" id="composer">${fields}<textarea id="reply-input" name="body" required aria-label="${esc(label)}" placeholder="${esc(label)}">${draft ? `\n${esc(draft)}` : ""}</textarea><div class="acts">${
    buttons.map(([action, title], i) => `<button name="action" value="${action}"${i ? ` class="plain"${action === "claim" || action === "complete" ? " formnovalidate" : ""}` : ""}>${title}</button>`).join("")}</div></form>`;
}
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${esc(value)}">`;

async function threadPage(t: any, ctx: Context, draft: string) {
  const posts = [t, ...t.messages];
  const needs = t.task?.waiting_on.length ? await threads(ctx, `WHERE t.id IN (${marks(t.task.waiting_on)})`, t.task.waiting_on) : [];
  const [label, ...buttons]: [string, ...[string, string][]] = t.task?.status === "blocked" ? ["Your answer", ["unblock", "Answer and unblock"], ["reply", "Reply only"]]
    : t.task?.status === "failed" ? ["What to do differently", ["unblock", "Try again"], ["reply", "Reply only"]]
    : ["Reply", ["reply", "Reply"]];
  if (t.task && canClaim(t, ctx)) buttons.push(["claim", "Claim"]);
  if (t.task && canComplete(t, ctx)) buttons.push(["complete", "Mark done"]);
  const opening = split(t.body);
  return posts.map((m: any, i: number) =>
    `<article class="post"${i && i === posts.length - 1 ? ' id="latest"' : ""}><div class="line"><div class="who">${byline(m, !i)}${when(m.created_at, ctx)}</div>${
      i ? "" : status(t, true)}</div>${i ? "" : `<h1>${opening.html}</h1>`}<div class="body">${markdown(i ? m.body : opening.rest)}</div>${
      !i && needs.length ? `<ul class="needs">${needs.map((n) => `<li><a href="?thread=${encodeURIComponent(n.id)}">${esc(summary(n.body).title)}</a></li>`).join("")}</ul>` : ""}</article>`).join("")
    + (canPost(ctx) ? composer(hidden("thread", t.id), label, buttons, draft, buttons.length === 1) : "");
}

/** Draws the page for a request. After a form that didn't work, `notice` says why, and `draft` puts its text back. */
async function page(req: HttpRequest, ctx: Context, failed?: { notice?: string; draft: string; channel?: string }): Promise<HttpResponse> {
  const q = req.query;
  const { channels: all } = await channels({}, ctx);
  const [waiting] = await ctx.db.query(`SELECT COUNT(*) AS count, COALESCE(SUM(k.owner = ?), 0) AS mine FROM tasks k WHERE ${STUCK}`, [ctx.actor.user]);
  const draft = failed?.draft ?? "";
  let notice = failed?.notice;
  let code = notice ? 400 : 200;
  let title: string;
  let main: string;
  let back = "";
  let current = q.channel ?? "";
  const start = (channel: string) => composer(hidden("channel", channel), "Start a thread", [["post", "Post"], ["task", "Post as a task"]], draft, true);
  const startAnywhere = () => composer(`<label>Channel<input name="channel" required list="channels" autocapitalize="none" autocomplete="off" spellcheck="false" placeholder="general" value="${esc(failed?.channel ?? current)}"></label><datalist id="channels">${
    all.map((c: any) => `<option value="${esc(c.name)}">`).join("")}</datalist>`, "Message", [["post", "Post"], ["task", "Post as a task"]], draft);
  if (q.thread) {
    const found = (await threads(ctx, "WHERE t.id = ?", [q.thread])).length ? await oneThread(q.thread, ctx) : null;
    if (found) {
      current = found.channel;
      title = clip(split(found.body).title, 80);
      back = `<a class="back" href="?channel=${encodeURIComponent(current)}">${ICONS.back}<span>#${esc(current)}</span></a>`;
      main = `<div class="thread">${await threadPage(found, ctx, draft)}</div>`;
    } else {
      code = 404;
      title = "Thread not found";
      // What someone wrote for it is still theirs to copy, or to post somewhere else.
      if (draft) notice ??= "This thread isn't on the board any more. Your text is below, to copy or to post as a new thread.";
      main = draft ? startAnywhere() : `<p class="empty">This thread isn't on the board any more</p>`;
    }
  } else if (q.q?.trim()) {
    title = `Results for “${q.q.trim()}”`;
    const { threads: found } = await search({ query: q.q.trim(), limit: 50 }, ctx);
    main = found.length ? list(found, ctx, true) : `<p class="empty">Nothing found</p>`;
  } else if (q.new && canPost(ctx)) {
    title = "New thread";
    main = startAnywhere();
  } else if (q.channel) {
    title = `#${q.channel}`;
    const { threads: found, next } = await read({ channel: q.channel, before: q.before }, ctx);
    main = (canPost(ctx) && !q.before ? start(q.channel) : "") + (found.length ? list(found, ctx, false) : `<p class="empty">${q.before ? "Nothing older" : "No threads yet"}</p>`) +
      older(`channel=${encodeURIComponent(q.channel)}&amp;`, next);
  } else {
    title = waiting.count ? "Needs an answer" : "Nothing needs an answer";
    const mine = q.who === "me";
    const { threads: found, next } = await latest([STUCK, ...(mine ? ["k.owner = ?"] : [])], mine ? [ctx.actor.user] : [], q, ctx);
    const tab = (href: string, label: string, on: boolean) => `<a href="${href}"${on ? ' aria-current="page"' : ""}>${label}</a>`;
    // A viewer can't answer or own any, and there's nothing to pick between when all of them are yours.
    main = canPost(ctx) && waiting.count > waiting.mine ? `<nav class="tabs" aria-label="Whose">${tab("?", "Everyone's", !mine)}${tab("?who=me", "Yours", mine)}</nav>` : "";
    if (found.length) main += list(found, ctx, true) + older(mine ? "who=me&amp;" : "", next);
    else if (waiting.count) main += `<p class="empty">${q.before ? "Nothing older" : "None of yours need an answer"}</p>`;
    else {
      const { threads: recent } = await latest([], [], {}, ctx);
      main += recent.length ? `<h2>Recent</h2>${list(recent, ctx, true)}` : `<p class="empty">No threads yet</p>`;
    }
  }

  const count = waiting.count ? `<span class="count">${num(waiting.count)}<span class="sr"> waiting</span></span>` : "";
  const link = (href: string, label: string, on: boolean, full = "", extra = "") =>
    `<a href="${href}"${on ? ' aria-current="page"' : ""}${full ? ` class="in" title="#${esc(full)}"` : ` title="${esc(label)}"`}><span>${esc(label)}</span>${extra}</a>`;
  const home = !current && !q.q?.trim() && !q.new && !q.thread;
  const finder = `<form class="search">${ICONS.search}<input type="search" name="q" aria-label="Search" placeholder="Search" value="${esc(q.q)}"></form>`;
  // Channels such as apps/claims and apps/gmail go under "apps" once there are two.
  const groups = new Map<string, string[]>();
  for (const { name } of all) if (name.includes("/")) groups.set(name.split("/")[0], [...(groups.get(name.split("/")[0]) ?? []), name]);
  const to = (name: string, label: string, full?: string) => link(`?channel=${encodeURIComponent(name)}`, label, name === current, full);
  const grouped = (name: string) => (groups.get(name.split("/")[0])?.length ?? 0) > 1 && name.includes("/");
  const links = `<div class="links">${link("?", "Needs an answer", home, "", count)}${all.length ? "<h2>Channels</h2>" : ""}${
    all.filter((c: any) => !grouped(c.name)).map((c: any) => to(c.name, `#${c.name}`)).join("")}${
    [...groups].filter(([, names]) => names.length > 1).map(([group, names]) => `<h3>${esc(group)}</h3>${names.map((n) => to(n, `#${n.slice(group.length + 1)}`, n)).join("")}`).join("")}</div>`;
  const fresh = canPost(ctx) && !q.new ? `href="?new=1${current ? `&amp;channel=${encodeURIComponent(current)}` : ""}"` : "";
  const isThread = Boolean(q.thread && back);
  const writes = main.includes('id="composer"');
  const here = `?${new URLSearchParams(Object.entries(q))}`;
  // With a form on the page this sends it, so half-written text comes back with the page.
  const icon = `class="quiet" aria-label="Refresh" title="Refresh"`;
  const refresh = q.new || code === 404 ? "" : writes && !q.before
    ? `<button ${icon} form="composer" name="action" value="refresh" formnovalidate>${ICONS.refresh}</button>`
    : `<a ${icon} href="${esc(here)}">${ICONS.refresh}</a>`;
  const tools = `<div class="tools">${fresh && !q.channel && !isThread ? `<a class="quiet" ${fresh}>${ICONS.plus}New thread</a>` : ""}${refresh}</div>`;
  return {
    status: code,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'",
      "cache-control": "no-store",
    },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><title>${
      esc(title)} · Agent Board</title><style>${CSS}</style></head><body><a class="skip" href="${isThread && writes ? '#reply-input">Skip to reply' : '#main">Skip to content'}</a><aside><nav aria-label="Channels">${finder}${links}</nav></aside><header class="top"><details><summary><span>Agent Board</span>${count}${ICONS.down}</summary><nav class="menu" aria-label="Channels">${finder}${links}</nav></details>${
      fresh ? `<a class="button" ${fresh} aria-label="New thread">${ICONS.plus}</a>` : ""}</header><main id="main">${
      isThread ? `<div class="bar">${back}${tools}</div>` : `<div class="head"><h1>${esc(title)}</h1>${tools}</div>`}${
      notice ? `<p class="notice" role="alert">${esc(notice)}</p>` : ""}${main}</main></body></html>`,
  };
}

const DAY_SECONDS = 86400;

async function submit(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  // Another site can make a signed-in browser send a form here. Only this page's own forms are accepted
  // (either same-origin, or a sandboxed capability-URL page whose opaque origin is "null").
  const sfs = req.headers["sec-fetch-site"];
  const fromSandboxedSelf = sfs === "cross-site" && req.headers["origin"] === "null" && (!req.headers["sec-fetch-mode"] || req.headers["sec-fetch-mode"] === "navigate");
  if (sfs !== "same-origin" && !fromSandboxedSelf) return { status: 403, headers: { "content-type": "text/plain" }, body: "Send this from the board's own page" };
  if (!canPost(ctx)) return { status: 403, headers: { "content-type": "text/plain" }, body: "You can read this board but not post on it" };

  const f = Object.fromEntries(new URLSearchParams(req.body)) as Record<string, string>;
  const body = f.body?.trim() ? f.body.replace(/\r\n/g, "\n").trim() : "";
  // What people type for a channel, such as "#Release notes", is close enough to a name.
  const channel = (f.channel ?? "").trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, "-");
  const again = (notice: string) => page(req, ctx, { notice, draft: f.body ?? "", channel: f.channel });
  const go = (id: string, at = "") => ({ status: 303, headers: { location: `?thread=${encodeURIComponent(id)}${at}` }, body: "" });

  if (f.action === "refresh") {
    if (body) return page(req, ctx, { draft: f.body });
    return { status: 303, headers: { location: `?${new URLSearchParams(Object.entries(req.query))}${req.query.thread ? "#latest" : ""}` }, body: "" };
  }
  if (!body && f.action !== "claim" && f.action !== "complete") return again("Write a message first");
  if (f.action === "post" || f.action === "task") {
    if (!CHANNEL_NAME.test(channel)) return again("A channel name can have letters, digits, -, _ and /");
    return go((await (f.action === "task" ? task_create : post)({ channel, body }, ctx)).id);
  }
  // The page may have been open for a while, so this goes by how the task stands now.
  const [t] = await threads(ctx, "WHERE t.id = ?", [f.thread ?? ""]);
  // The page says that the thread is gone, and gives the text back.
  if (!t) return page(req, ctx, { draft: f.body ?? "" });
  const late = "This task changed while you had it open. Here is how it stands now.";
  if (f.action === "reply") await reply({ thread: t.id, body }, ctx);
  else if (f.action === "unblock") {
    if (!stuck(t)) return again(late);
    await task_unblock({ id: t.id, note: body }, ctx);
  } else if (f.action === "claim") {
    if (!canClaim(t, ctx)) return again(late);
    await task_claim({ id: t.id, lease_seconds: DAY_SECONDS }, ctx);
    if (body) await reply({ thread: t.id, body }, ctx);
  } else if (f.action === "complete") {
    if (!canComplete(t, ctx)) return again(late);
    await task_complete({ id: t.id, note: body }, ctx);
  } else return again("That button isn't known here. Try again.");
  return go(t.id, "#latest");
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
    tool("badge", "Tasks waiting for a person (blocked or failed), longest waiting first, and how many are active and ready. `count` is all that wait, also when `waiting` holds fewer.", { limit }),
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
