import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 1, medium: 3, large: 8 };
/** The menu bar is short, so its text is too. */
const bar = (s: string): LayoutTree => ({ type: "text", text: [...s].length > 36 ? `${[...s].slice(0, 35).join("").trimEnd()}…` : s });
const num = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error: any) {
    const [short, text] = /needs '\w+'/.test(error?.message) ? ["No access", "You don't have access to this board"] : ["Not loaded", "The board didn't load"];
    if (size === "bar") return bar(short);
    return { type: "column", children: [{ type: "text", text, style: "caption" }, { type: "row", children: [{ type: "button", title: "Try again", action: "retry" }] }] };
  }
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const { count, active, ready, waiting } = await ctx.call("board", "badge");
  const going = [active && `${num(active)} running`, ready && `${num(ready)} ready`].filter(Boolean);
  if (size === "bar") return bar(count ? `${num(count)} waiting` : going[0] ?? "All clear");
  const more = count - ROWS[size];
  return {
    type: "column",
    children: [
      { type: "text", text: count ? `${num(count)} waiting for an answer` : ["Nothing waiting", ...going].join(" · "), style: "caption" },
      // Opening one is how to answer it.
      ...waiting.slice(0, ROWS[size]).map((t: any): LayoutTree => ({
        type: "row_item", title: t.title, subtitle: t.reason ?? (t.task.status === "failed" ? "Failed" : "Blocked"),
        action: `open:${t.id}`,
      })),
      ...(more > 0 || !count ? [{ type: "row", children: [{ type: "button", title: count ? "Show all" : "Open board", action: "all" }] } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  const [verb, id] = action.split(":");
  if (verb === "all") return { open: "board" };
  if (verb === "open") return { open: `board?thread=${encodeURIComponent(id)}` };
}
