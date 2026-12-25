import type { Context, FetchOptions, HttpRequest, HttpResponse, Tool } from "../one";

const API = "https://api.github.com";
const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

// Until someone adds a token, there is no secret. People see this message, so it says what to do.
async function token(ctx: Context) {
  try {
    return await ctx.secret.handle("token");
  } catch (error: any) {
    if (/no secret connected/.test(error.message)) throw new Error("Add a GitHub token to use GitHub");
    throw error;
  }
}

async function github(ctx: Context, path: string, options: FetchOptions = {}) {
  const res = await ctx.http.fetch(API + path, {
    ...options,
    headers: {
      authorization: `Bearer ${await token(ctx)}`, accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "the-one-app",
    },
  });
  if (res.status >= 400) {
    // An error that isn't JSON is a web page, which nobody can read here.
    let reason = "it couldn't answer, try again soon";
    try { reason = JSON.parse(res.body).message; } catch {}
    if (res.status === 401) throw new Error("Your GitHub token has ended. Add a new one to use GitHub");
    if (res.status === 404) throw new Error("GitHub can't find that, or your token can't see it");
    throw new Error(`GitHub said ${res.status}: ${reason}`);
  }
  return res;
}
const json = async (ctx: Context, path: string, options?: FetchOptions) => JSON.parse((await github(ctx, path, options)).body);
const post = (body: unknown): FetchOptions => ({ method: "POST", body: JSON.stringify(body) });

function repoOf(args: any, ctx: Context): string {
  const repo = args.repo ?? ctx.config.repo;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") || repo.split("/").some((p: string) => p === "." || p === "..")) {
    throw new Error("Give repo as owner/name");
  }
  return repo;
}

// One GraphQL call gives every pull request with its checks. REST would need two more calls for each.
const PRS = `query($owner: String!, $name: String!, $states: [PullRequestState!], $limit: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: $states, first: $limit, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number title url isDraft state updatedAt headRefName author { login } reviewDecision
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }
    }
  }
}`;
const CHECKS: Record<string, string> = { SUCCESS: "passing", FAILURE: "failing", ERROR: "failing", PENDING: "running", EXPECTED: "running" };

async function prList(args: any, ctx: Context) {
  const [owner, name] = repoOf(args, ctx).split("/");
  const state = args.state ?? "open";
  const states = state === "all" ? null : state === "closed" ? ["CLOSED", "MERGED"] : ["OPEN"];
  const res = await json(ctx, "/graphql", post({ query: PRS, variables: { owner, name, states, limit: args.limit ?? 30 } }));
  if (res.errors) throw new Error(`GitHub said: ${res.errors.map((e: any) => e.message).join("; ")}`);
  if (!res.data?.repository) throw new Error(`GitHub can't find ${owner}/${name}, or your token can't see it`);
  return {
    repo: `${owner}/${name}`,
    pull_requests: res.data.repository.pullRequests.nodes.map((p: any) => ({
      number: p.number, title: p.title, author: p.author?.login ?? null, branch: p.headRefName, state: p.state.toLowerCase(), draft: p.isDraft,
      checks: CHECKS[p.commits.nodes[0]?.commit.statusCheckRollup?.state] ?? "none",
      review: p.reviewDecision?.toLowerCase() ?? null, updated: p.updatedAt, url: p.url,
    })),
  };
}

async function prGet(args: any, ctx: Context) {
  const path = `/repos/${repoOf(args, ctx)}/pulls/${args.number}`;
  const [p, files] = await Promise.all([json(ctx, path), json(ctx, `${path}/files?per_page=100`)]);
  return {
    number: p.number, title: p.title, body: p.body ?? "", author: p.user?.login ?? null, state: p.merged ? "merged" : p.state, draft: p.draft,
    branch: p.head.ref, base: p.base.ref, sha: p.head.sha, mergeable: p.mergeable_state, additions: p.additions, deletions: p.deletions, url: p.html_url,
    changed_files: p.changed_files, files: files.map((f: any) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
  };
}

const FAILED = ["failure", "timed_out", "startup_failure", "action_required"];
// Everything else that has finished, such as a cancelled or stale check, means the commit hasn't passed.
const PASSED = ["passing", "neutral", "skipped"];

/** Every item of a list that comes 100 at a time. GitHub keeps at most 1000 check runs for a commit. */
async function allPages(ctx: Context, path: string, key: string) {
  const items: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const found = await json(ctx, `${path}?per_page=100&page=${page}`);
    items.push(...found[key]);
    if (items.length >= found.total_count) return { items, truncated: false };
    // Without a count, an empty page is the end. With one, some that it counts were never given.
    if (!found[key].length) return { items, truncated: found.total_count !== undefined };
  }
  return { items, truncated: true };
}

async function prChecks(args: any, ctx: Context) {
  const repo = repoOf(args, ctx);
  const { head } = await json(ctx, `/repos/${repo}/pulls/${args.number}`);
  const [runs, status] = await Promise.all([
    allPages(ctx, `/repos/${repo}/commits/${head.sha}/check-runs`, "check_runs"),
    allPages(ctx, `/repos/${repo}/commits/${head.sha}/status`, "statuses"),
  ]);
  const checks = [
    ...runs.items.map((r: any) => ({
      // Only GitHub Actions jobs have logs here, and a job's id is its check run's.
      job: r.app?.slug === "github-actions" ? r.id : null, name: r.name, url: r.html_url,
      result: r.status !== "completed" ? "running" : FAILED.includes(r.conclusion) ? "failing" : r.conclusion === "success" ? "passing" : r.conclusion,
    })),
    ...status.items.map((s: any) => ({ job: null, name: s.context, url: s.target_url, result: CHECKS[s.state.toUpperCase()] })),
  ];
  const truncated = runs.truncated || status.truncated;
  const running = checks.some((c) => c.result === "running");
  const failing = checks.some((c) => c.result !== "running" && !PASSED.includes(c.result));
  // With some checks unseen, nobody can say that they all pass.
  const result = failing ? "failing" : running ? "running" : truncated ? "unknown" : checks.length ? "passing" : "none";
  return { sha: head.sha, result, truncated, checks };
}

async function prLogs(args: any, ctx: Context) {
  // GitHub answers with a link to another host. It's fetched on its own, so the token never goes there.
  const res = await github(ctx, `/repos/${repoOf(args, ctx)}/actions/jobs/${args.job}/logs`, { redirect: "manual" });
  if (!res.headers.location) throw new Error("GitHub has no log for this job yet");
  const log = await ctx.http.fetch(res.headers.location);
  if (log.status !== 200) throw new Error(`The log couldn't be downloaded: ${log.status}`);
  const lines = log.body.replace(/^\uFEFF/, "").trimEnd().split("\n").map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "").trimEnd());
  const tail = args.lines ?? 200;
  return { total_lines: lines.length, errors: lines.filter((l) => l.startsWith("##[error]")).map((l) => l.slice(9)), log: lines.slice(-tail).join("\n") };
}

const issue = (i: any) => ({
  number: i.number, title: i.title, author: i.user?.login ?? null, state: i.state, labels: i.labels.map((l: any) => l.name ?? l), comments: i.comments, updated: i.updated_at, url: i.html_url,
});

async function issueList(args: any, ctx: Context) {
  const wanted = args.limit ?? 30;
  const query = new URLSearchParams({ state: args.state ?? "open", per_page: "100", sort: "updated" });
  if (args.labels?.length) query.set("labels", args.labels.join(","));
  // GitHub's issues include pull requests, so one page can hold too few issues.
  const issues: any[] = [];
  for (let page = 1; page <= 5 && issues.length < wanted; page++) {
    query.set("page", String(page));
    const found = await json(ctx, `/repos/${repoOf(args, ctx)}/issues?${query}`);
    issues.push(...found.filter((i: any) => !i.pull_request));
    if (found.length < 100) break;
  }
  return { issues: issues.slice(0, wanted).map(issue) };
}

// The secret is a handle the VM's own crypto opens, so this code never holds the key. `verify` compares in constant
// time, and only its yes or no leaves here, never the right signature.
async function verified(signature: string, body: string, ctx: Context) {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(signature ?? "")?.[1];
  if (!hex) return false;
  const encode = (s: string) => new TextEncoder().encode(s);
  const key = await crypto.subtle.importKey("raw", encode(await ctx.secret.handle("webhook")), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.fromHex(hex), encode(body));
}

const repo = text("owner/name. Default: this Thing's repo");
const number = { type: "integer", minimum: 1 };
const limit = { type: "integer", minimum: 1, maximum: 100, default: 30 };
const state = { type: "string", enum: ["open", "closed", "all"], default: "open" };

// GitHub sends the event as JSON, or as a form with the JSON in `payload`, whichever the webhook was set to.
function payloadOf(req: HttpRequest) {
  const form = (req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded");
  try { return JSON.parse(form ? new URLSearchParams(req.body).get("payload") ?? "" : req.body); } catch { return null; }
}

async function fetch(req: HttpRequest, ctx: Context): Promise<HttpResponse> {
  const answer = (status: number, body: string) => ({ status, headers: { "content-type": "text/plain" }, body });
  if (req.method !== "POST" || req.path !== "/webhook") return answer(404, "Not found");
  try { await ctx.secret.handle("webhook"); } catch { return answer(400, "Connect the webhook's secret to this Thing as `webhook` first"); }
  if (!(await verified(req.headers["x-hub-signature-256"], req.body, ctx))) return answer(401, "Bad signature");
  const event = req.headers["x-github-event"];
  if (ctx.config.events?.includes(event)) {
    const p = payloadOf(req);
    if (!p) return answer(400, "The body isn't a GitHub event");
    await ctx.event.emit(event, {
      delivery: req.headers["x-github-delivery"], repo: p.repository?.full_name, action: p.action ?? null,
      number: p.pull_request?.number ?? p.issue?.number ?? p.check_run?.pull_requests?.[0]?.number ?? null,
    });
  }
  return answer(202, "");
}

const pr_comment = async (args: any, ctx: Context) => {
  const c = await json(ctx, `/repos/${repoOf(args, ctx)}/issues/${args.number}/comments`, post({ body: args.body }));
  return { id: c.id, url: c.html_url };
};

const issue_create = async (args: any, ctx: Context) =>
  issue(await json(ctx, `/repos/${repoOf(args, ctx)}/issues`, post({ title: args.title, body: args.body, labels: args.labels })));

const tools = (): Tool[] => [
  { name: "pr_list", description: "List pull requests with whether their checks pass, last updated first.", input_schema: object({ repo, state, limit }) },
  { name: "pr_get", description: "Read a pull request and the files it changes.", input_schema: object({ repo, number }, ["number"]) },
  { name: "pr_checks", description: "See each check on a pull request's latest commit. `result` is passing only when every check passed or was skipped. Pass a failing one's `job` to pr_logs.", input_schema: object({ repo, number }, ["number"]) },
  { name: "pr_logs", description: "Read the end of a GitHub Actions job's log, and every error line in it.", input_schema: object({ repo, job: { type: "integer", description: "From pr_checks", minimum: 1 }, lines: { type: "integer", minimum: 1, maximum: 5000, default: 200 } }, ["job"]) },
  { name: "pr_comment", description: "Comment on a pull request.", input_schema: object({ repo, number, body: text("Markdown") }, ["number", "body"]) },
  { name: "issue_list", description: "List issues, last updated first.", input_schema: object({ repo, state, labels: { type: "array", items: text("A label") }, limit }) },
  { name: "issue_create", description: "Open an issue.", input_schema: object({ repo, title: text("Its title"), body: text("Markdown"), labels: { type: "array", items: text("A label") } }, ["title"]) },
];

const KINDS: Record<string, string> = { string: "text", integer: "a whole number", boolean: "true or false", array: "a list of texts" };
const isBlank = (value: any) => value === undefined || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);

/** A tool that checks its input against its own schema first, so that a mistake gets an answer someone can act on. A
 *  misspelled field is one, as leaving it out in silence could do the wrong thing. Null means the same as leaving a field out. */
const checked = (name: string, run: (args: any, ctx: Context) => Promise<any>) => async (input: any, ctx: Context) => {
  const args: any = Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== null));
  const { properties, required } = tools().find((t) => t.name === name)!.input_schema;
  const stray = Object.keys(input ?? {}).find((key) => !Object.hasOwn(properties, key));
  if (stray !== undefined) throw new Error(`unknown field '${stray}'`);
  for (const key of required) if (isBlank(args[key])) throw new Error(`${key} is required`);
  for (const [key, { type, enum: choices, minimum = -Infinity, maximum = Infinity }] of Object.entries<any>(properties)) {
    const value = args[key];
    if (value === undefined) continue;
    const fits = type === "integer" ? Number.isSafeInteger(value)
      : type === "array" ? Array.isArray(value) && value.every((v) => typeof v === "string" && !isBlank(v))
      : typeof value === type;
    if (!fits) throw new Error(`${key} must be ${KINDS[type]}`);
    if (choices && !choices.includes(value)) throw new Error(`${key} must be one of: ${choices.join(", ")}`);
    if (value < minimum || value > maximum) throw new Error(`${key} must be ${maximum === Infinity ? `${minimum} or more` : `from ${minimum} to ${maximum}`}`);
  }
  return run(args, ctx);
};

const on_pr_list = checked("pr_list", prList);
const on_pr_get = checked("pr_get", prGet);
const on_pr_checks = checked("pr_checks", prChecks);
const on_pr_logs = checked("pr_logs", prLogs);
const on_pr_comment = checked("pr_comment", pr_comment);
const on_issue_list = checked("issue_list", issueList);
const on_issue_create = checked("issue_create", issue_create);

export { tools, fetch, on_pr_list as pr_list, on_pr_get as pr_get, on_pr_checks as pr_checks, on_pr_logs as pr_logs, on_pr_comment as pr_comment, on_issue_list as issue_list, on_issue_create as issue_create };
