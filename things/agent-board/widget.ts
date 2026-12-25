import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 1, medium: 3, large: 8 };
/** The menu bar is short, so its text is too. */
const bar = (s: string): LayoutTree => ({ type: "text", text: [...s].length > 36 ? `${[...s].slice(0, 35).join("").trimEnd()}…` : s });
const num = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
/** The first line that says something, without its Markdown marks. */
const line = (s: string, max: number) =>
  [...(s.split("\n").map((l) => l.replace(/^[\s#>*-]+/, "").replace(/\*\*|`/g, "").trim()).find(Boolean) ?? "")].slice(0, max).join("");

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error: any) {
    if (size === "bar") return bar("Not loaded");
    const text = /needs '\w+'/.test(error?.message) ? "You don't have access to this board" : "The board didn't load";
    return { type: "column", children: [{ type: "text", text, style: "caption" }, { type: "row", children: [{ type: "button", title: "Try again", action: "retry" }] }] };
  }
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const { count, active, waiting } = await ctx.call("board", "badge");
  if (size === "bar") return bar(count ? `${num(count)} waiting` : active ? `${num(active)} running` : "All clear");
  const more = count - ROWS[size];
  return {
    type: "column",
    children: [
      { type: "text", text: count ? `${num(count)} waiting for an answer` : "Nothing waiting", style: "caption" },
      // Opening one is how to answer it.
      ...waiting.slice(0, ROWS[size]).map((t: any): LayoutTree => ({
        type: "row_item", title: line(t.body, 80), subtitle: line(t.task.note ?? "", 100) || (t.task.status === "failed" ? "Failed" : "Blocked"),
        action: `open:${t.id}`,
      })),
      ...(more > 0 ? [{ type: "row", children: [{ type: "button", title: "Show all", action: "all" }] } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string, ctx: Context): Promise<ActionResult> {
  const [verb, id] = action.split(":");
  if (verb === "unblock") await ctx.call("board", "task_unblock", { id });
  if (verb === "all") return { open: "board" };
  if (verb === "open") return { open: `board?thread=${encodeURIComponent(id)}` };
}
