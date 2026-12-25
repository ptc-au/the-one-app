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
  return {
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

async function prChecks(args: any, ctx: Context) {
  const repo = repoOf(args, ctx);
  const { head } = await json(ctx, `/repos/${repo}/pulls/${args.number}`);
  const [runs, status] = await Promise.all([
    json(ctx, `/repos/${repo}/commits/${head.sha}/check-runs?per_page=100`),
    json(ctx, `/repos/${repo}/commits/${head.sha}/status?per_page=100`),
  ]);
  const checks = [
    ...runs.check_runs.map((r: any) => ({
      // Only GitHub Actions jobs have logs here, and a job's id is its check run's.
      job: r.app?.slug === "github-actions" ? r.id : null, name: r.name, url: r.html_url,
      result: r.status !== "completed" ? "running" : FAILED.includes(r.conclusion) ? "failing" : r.conclusion === "success" ? "passing" : r.conclusion,
    })),
    ...status.statuses.map((s: any) => ({ job: null, name: s.context, url: s.target_url, result: CHECKS[s.state.toUpperCase()] })),
  ];
  const has = (result: string) => checks.some((c) => c.result === result);
  return { sha: head.sha, result: has("failing") ? "failing" : has("running") ? "running" : checks.length ? "passing" : "none", checks };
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

const webhook_verify = async (args: any, ctx: Context) => ({ valid: await verified(args.signature, args.body, ctx) });

const tools = (): Tool[] => [
  { name: "pr_list", description: "List pull requests with whether their checks pass, last updated first.", input_schema: object({ repo, state, limit }) },
  { name: "pr_get", description: "Read a pull request and the files it changes.", input_schema: object({ repo, number }, ["number"]) },
  { name: "pr_checks", description: "See each check on a pull request's latest commit. Pass a failing one's `job` to pr_logs.", input_schema: object({ repo, number }, ["number"]) },
  { name: "pr_logs", description: "Read the end of a GitHub Actions job's log, and every error line in it.", input_schema: object({ repo, job: { type: "integer", description: "From pr_checks" }, lines: { type: "integer", minimum: 1, maximum: 5000, default: 200 } }, ["job"]) },
  { name: "pr_comment", description: "Comment on a pull request.", input_schema: object({ repo, number, body: text("Markdown") }, ["number", "body"]) },
  { name: "issue_list", description: "List issues, last updated first.", input_schema: object({ repo, state, labels: { type: "array", items: text("A label") }, limit }) },
  { name: "issue_create", description: "Open an issue.", input_schema: object({ repo, title: text("Its title"), body: text("Markdown"), labels: { type: "array", items: text("A label") } }, ["title"]) },
  { name: "webhook_verify", description: "Check that a webhook really came from GitHub.", input_schema: object({ signature: text("The X-Hub-Signature-256 header"), body: { type: "string", description: "The request's body, unchanged" } }, ["signature", "body"]) },
];

export { tools, fetch, prList as pr_list, prGet as pr_get, prChecks as pr_checks, prLogs as pr_logs, pr_comment, issueList as issue_list, issue_create, webhook_verify };
