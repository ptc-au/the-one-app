import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 2, medium: 4, large: 10 };
const sender = (from: string) => from.replace(/\s*<[^>]*>$/, "").replace(/^"|"$/g, "") || from;

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  const { count, messages } = await ctx.call("service", "unread", { limit: ROWS[size] });
  if (size === "bar") return { type: "text", text: String(count) };
  return {
    type: "column",
    children: [
      { type: "text", text: count ? `${count} unread` : "All read", style: "title" },
      ...messages.map((m: any): LayoutTree => ({ type: "row_item", title: sender(m.from), subtitle: m.subject || m.snippet, action: `open:${m.thread}` })),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action.startsWith("open:")) return { open: `https://mail.google.com/mail/#inbox/${encodeURIComponent(action.slice(5))}` };
}
