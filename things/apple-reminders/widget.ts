import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 3, medium: 5, large: 12 };

// `list` in the config, such as "Groceries", shows that list. Without it, the widget shows what's due by today.
export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  const list = ctx.config.list || undefined;
  const today = ctx.now.slice(0, 10);
  const found = await ctx.call("service", "list", list ? { list } : { until: today });
  if (size === "bar") return { type: "text", text: String(found.length) };
  const more = found.length - ROWS[size];
  return {
    type: "column",
    children: [
      { type: "text", text: list?.split(" / ").at(-1) ?? "Today", style: "title" },
      ...found.slice(0, ROWS[size]).map((r: any): LayoutTree => ({
        type: "row",
        children: [
          { type: "button", title: "Done", action: `complete:${r.id}` },
          { type: "row_item", title: r.title, subtitle: r.due && r.due.slice(0, 10) < today ? "Overdue" : undefined },
        ],
      })),
      ...(more > 0 ? [{ type: "text", text: `${more} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string, ctx: Context): Promise<ActionResult> {
  if (action.startsWith("complete:")) await ctx.call("service", "complete", { id: action.slice(9) });
}
