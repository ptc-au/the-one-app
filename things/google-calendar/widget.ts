import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { small: 2, medium: 4, large: 10 };
const time = (e: any) => (e.all_day ? "All day" : e.start.slice(11, 16));

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  const { events } = await ctx.call("service", "list_events", { days: 1 });
  const left = events.filter((e: any) => e.all_day || Date.parse(e.end) > Date.parse(ctx.now));
  if (size === "bar") {
    const next = left.find((e: any) => !e.all_day);
    return { type: "text", text: next ? `${time(next)} ${next.title}` : "Free" };
  }
  if (!left.length) return { type: "text", text: "Nothing left today", style: "title" };
  const more = left.length - ROWS[size];
  return {
    type: "column",
    children: [
      ...left.slice(0, ROWS[size]).map((e: any): LayoutTree => ({ type: "row_item", title: e.title, subtitle: time(e), action: `open:${e.url}` })),
      ...(more > 0 ? [{ type: "text", text: `${more} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action.startsWith("open:")) return { open: action.slice(5) };
}
