import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 2, medium: 4, large: 10 };
const sender = (from: string) => from.replace(/\s*<[^>]*>$/, "").replace(/^"|"$/g, "") || from.replace(/[<>]/g, "") || "Unknown sender";

/** The menu bar is short, so its text is too. */
const bar = (s: string): LayoutTree => ({ type: "text", text: [...s].length > 36 ? `${[...s].slice(0, 35).join("").trimEnd()}…` : s });
const num = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

/** What went wrong and what to do about it: first for the menu bar, then line by line on a card. */
function problem(error: any): string[] {
  const message = String(error?.message ?? error);
  if (/again to use/.test(message)) return ["Signed out", "Google signed you out. Connect it again to see unread mail."];
  if (/connected as|Connect your Google/.test(message)) return ["Not connected", "Connect Google to see unread mail."];
  if (/needs '\w+'/.test(message)) return ["No access", "You don't have access. Ask its owner to share it with you."];
  return ["Not loaded", "Gmail didn't load"];
}

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error) {
    const [short, ...lines] = problem(error);
    if (size === "bar") return bar(short);
    // The Shell knows a widget that waits for setup by its "retry" button. Trying again can't help before Google is
    // connected, so there it opens Gmail. Any other press just draws the widget again.
    const press = short === "Not connected" ? { title: "Open Gmail", action: "retry" } : { title: "Try again", action: "again" };
    return { type: "column", children: [...lines.map((text): LayoutTree => ({ type: "text", text, style: "caption" })), { type: "row", children: [{ type: "button", ...press }] }] };
  }
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const { count, account, messages } = await ctx.call("service", "unread", { limit: ROWS[size] });
  const title = count ? `${num(count)} unread` : "All read";
  if (size === "bar") return bar(title);
  const of = account ? `:${account}` : "";
  return {
    type: "column",
    children: [
      { type: "text", text: title, style: "caption" },
      ...messages.map((m: any): LayoutTree => ({ type: "row_item", title: sender(m.from), subtitle: m.subject || m.snippet || "(No subject)", action: `open:${m.thread}${of}` })),
      ...(count > messages.length || !count ? [{ type: "row", children: [{ type: "button", title: "Open Gmail", action: `inbox:${of}` }] } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action === "retry") return { open: "https://mail.google.com/" };
  const [, verb, thread, account] = /^(open|inbox)(?::([^:]*))?(?::(.*))?$/.exec(action) ?? [];
  if (!verb) return;
  // Without the account, Gmail opens whichever was signed in first.
  const inbox = `https://mail.google.com/mail/${account ? `?authuser=${encodeURIComponent(account)}` : ""}#inbox`;
  return { open: verb === "inbox" ? inbox : `${inbox}/${encodeURIComponent(thread)}` };
}
