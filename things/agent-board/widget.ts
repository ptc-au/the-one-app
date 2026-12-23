import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 1, medium: 3, large: 8 };
const line = (s: string, max: number) => s.split("\n")[0].slice(0, max);

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  const { count, active, ready, waiting } = await ctx.call("board", "badge");
  if (size === "bar") return { type: "text", text: count ? `${count} waiting` : `${active} active` };

  const rows = waiting.slice(0, ROWS[size]).map((t: any): LayoutTree => {
    const item: LayoutTree = { type: "row_item", title: line(t.body, 80), subtitle: line(t.task.note ?? "", 100), unread: true, action: `open:${t.id}` };
    return size === "small" ? item : { type: "row", children: [item, { type: "button", title: "Unblock", action: `unblock:${t.id}` }] };
  });
  return {
    type: "column",
    children: [
      { type: "text", text: count ? `${count} waiting for you` : "Nothing waiting", style: "title" },
      ...rows,
      { type: "text", text: `${active} active · ${ready} ready`, style: "caption" },
    ],
  };
}

export async function onAction(action: string, ctx: Context): Promise<ActionResult> {
  const [verb, id] = action.split(":");
  if (verb === "unblock") await ctx.call("board", "task_unblock", { id });
  if (verb === "open") return { open: `board?thread=${encodeURIComponent(id)}` };
}
