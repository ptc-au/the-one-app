import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 2, medium: 4, large: 10 };

/** The menu bar is short, so its text is too. */
const bar = (s: string): LayoutTree => ({ type: "text", text: [...s].length > 36 ? `${[...s].slice(0, 35).join("").trimEnd()}…` : s });

/** What went wrong and what to do about it: first for the menu bar, then line by line on a card. */
function problem(error: any): string[] {
  const message = String(error?.message ?? error);
  if (/connected as|Add a GitHub token/.test(message)) return ["Not connected", "Connect GitHub: make a token, then ask any agent to connect it here."];
  if (/token has ended/.test(message)) return ["Signed out", "Your GitHub token has ended. Make a new one, then ask any agent to connect it here."];
  if (/can't see|Could not resolve/.test(message)) return ["Not found", "GitHub can't find this repo. Check its name, and that your token can see it."];
  if (/Give repo/.test(message)) return ["Not set up", "Choose a repo in the GitHub Thing's settings, such as octocat/hello-world."];
  if (/needs '\w+'/.test(message)) return ["No access", "You don't have access. Ask its owner to share it with you."];
  return ["Not loaded", "GitHub didn't load"];
}

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error) {
    const [short, ...lines] = problem(error);
    if (size === "bar") return bar(short);
    // Any press draws the widget again, so "Try again" needs no answer of its own.
    const buttons: LayoutTree[] = [{ type: "button", title: "Try again", action: "retry" }];
    if (/token/.test(lines[0])) buttons.unshift({ type: "button", title: "Make a token", action: "token" });
    return { type: "column", children: [...lines.map((text): LayoutTree => ({ type: "text", text, style: "caption" })), { type: "row", children: buttons }] };
  }
}

// As many as one look asks for. When it's full there may be more, so the count says "30+".
const LIMIT = 30;

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const { repo, pull_requests: prs } = await ctx.call("service", "pr_list", { limit: LIMIT });
  const plus = prs.length >= LIMIT ? "+" : "";
  const failing = prs.filter((p: any) => p.checks === "failing");
  const open = prs.length ? `${prs.length}${plus} open ${prs.length === 1 ? "PR" : "PRs"}` : "No open PRs";
  if (size === "bar") return bar(failing.length ? `${failing.length}${plus} ${failing.length === 1 && !plus ? "PR" : "PRs"} failing` : open);
  const title = failing.length ? `${failing.length} of ${open} failing` : open;
  const rest = prs.filter((p: any) => p.checks !== "failing");
  return {
    type: "column",
    children: [
      { type: "text", text: title, style: "caption" },
      ...[...failing, ...rest].slice(0, ROWS[size]).map((p: any): LayoutTree => ({
        type: "row_item", title: p.title, subtitle: [p.checks === "failing" ? "Failing" : p.checks === "running" && "Checks running", p.draft && "Draft", `#${p.number}`].filter(Boolean).join(" · "),
        action: `open:${p.url}`,
      })),
      ...(plus || !prs.length || prs.length > ROWS[size] ? [{ type: "row", children: [{ type: "button", title: "Open GitHub", action: `open:https://github.com/${repo}/pulls` }] } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action === "token") return { open: "https://github.com/settings/personal-access-tokens/new" };
  if (action.startsWith("open:https://")) return { open: action.slice(5) };
}
