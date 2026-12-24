import type { Context, LayoutTree, Size } from "../one";

const ROWS = { small: 2, medium: 4, large: 10 };
const time = (e: any) => (e.all_day ? "All day" : e.start.slice(11, 16));

// What a call says while the Mac isn't set up or isn't online.
const NO_MAC = /has no tool or method|nothing is connected as|Connect your|on your (Mac|device) yet|isn't connected/;
const connect = (size: Size): LayoutTree => size === "bar"
  ? { type: "text", text: "Not connected" }
  : { type: "column", children: [{ type: "text", text: "Calendar", style: "title" }, { type: "text", text: "Connect your Mac to view Calendar", style: "caption" }] };

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error: any) {
    if (NO_MAC.test(error.message)) return connect(size);
    throw error;
  }
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const events = await ctx.call("service", "events", { days: 1 });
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
      ...left.slice(0, ROWS[size]).map((e: any): LayoutTree => ({ type: "row_item", title: e.title, subtitle: time(e) })),
      ...(more > 0 ? [{ type: "text", text: `${more} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}
