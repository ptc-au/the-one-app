import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 2, medium: 4, large: 10 };
const sender = (from: string) => from.replace(/\s*<[^>]*>$/, "").replace(/^"|"$/g, "") || from;

// What a call says while no Google account is connected, or its sign-in has ended.
const NO_ACCOUNT = /connected as|Google said 401|insufficient/;
const connect = (size: Size): LayoutTree => size === "bar"
  ? { type: "text", text: "Not connected" }
  : { type: "column", children: [{ type: "text", text: "Gmail", style: "title" }, { type: "text", text: "Connect Google account in Settings", style: "caption" }] };

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error: any) {
    if (NO_ACCOUNT.test(error.message)) return connect(size);
    throw error;
  }
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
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
