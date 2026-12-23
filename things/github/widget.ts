import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 2, medium: 4, large: 10 };

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  const { pull_requests: prs } = await ctx.call("service", "pr_list");
  const failing = prs.filter((p: any) => p.checks === "failing");
  const title = failing.length ? `${failing.length} failing` : `${prs.length} open`;
  if (size === "bar") return { type: "text", text: title };
  const rest = prs.filter((p: any) => p.checks !== "failing");
  return {
    type: "column",
    children: [
      { type: "text", text: title, style: "title" },
      ...[...failing, ...rest].slice(0, ROWS[size]).map((p: any): LayoutTree => ({
        type: "row_item", title: p.title, subtitle: `#${p.number}${p.checks === "failing" ? " · checks failing" : ""}`, unread: p.checks === "failing", action: `open:${p.url}`,
      })),
      ...(failing.length ? [{ type: "text", text: `${prs.length} open`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action.startsWith("open:")) return { open: action.slice(5) };
}
