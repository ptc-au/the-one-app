import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { bar: 0, small: 3, medium: 5, large: 12 };
/** The menu bar is short, so its text is too. */
const bar = (s: string): LayoutTree => ({ type: "text", text: [...s].length > 36 ? `${[...s].slice(0, 35).join("").trimEnd()}…` : s });

/** What went wrong and what to do about it: first for the menu bar, then line by line on a card. */
function problem(error: any): string[] {
  const message = String(error?.message ?? error).split("\n")[0].replace(/^(\w*Error: )+/, "");
  const [, name, state] = /^(.+?) (isn't connected|didn't answer)/.exec(message) ?? [];
  // A device that isn't known here goes by its id, which means nothing to a person.
  const mac = !name || /^[0-9a-f-]{20,}$/.test(name) ? "Your Mac" : name;
  if (state) return ["Offline", `${mac} ${state === "didn't answer" ? "isn't answering" : "is offline"}. Wake it and check the One App is running there.`];
  if (/has no tool or method|nothing is connected as|Connect your|yet\. Install/.test(message)) {
    return ["Not set up", "To see your reminders, open the One App on your Mac and ask any agent to set up Apple Reminders."];
  }
  if (/^macOS /.test(message)) return ["Needs access", "Allow access to Reminders on your Mac: System Settings, Privacy & Security, Reminders."];
  if (/no list called/.test(message)) return ["No list", "This list is gone. Choose another `list` in this widget's settings."];
  if (/needs '\w+'/.test(message)) return ["No access", "You don't have access. Ask its owner to share it with you."];
  return ["Not loaded", "Reminders didn't load"];
}

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error) {
    const [short, ...lines] = problem(error);
    if (size === "bar") return bar(short);
    // Any press draws the widget again, so this button needs no answer of its own.
    const again: LayoutTree = { type: "row", children: [{ type: "button", title: "Try again", action: "retry" }] };
    return { type: "column", children: [...lines.map((text): LayoutTree => ({ type: "text", text, style: "caption" })), again] };
  }
}

const day = (date: string) => {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}`;
};
/** 2026-12-24T14:05:00+10:00 is 2:05 pm. */
const clock = (time: string) => `${Number(time.slice(11, 13)) % 12 || 12}:${time.slice(14, 16)} ${Number(time.slice(11, 13)) < 12 ? "am" : "pm"}`;

// Times come with the Mac's own offset, which is the best word on what day it is there. Without one, the caller's is used.
function dayNow(ctx: Context, times: string[]) {
  const offset = [...times, ctx.now].map((t) => /T.*([+-])(\d\d):(\d\d)$/.exec(t)).find(Boolean);
  const minutes = offset ? (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) : 0;
  return new Date(Date.parse(ctx.now) + minutes * 60_000).toISOString().slice(0, 10);
}

// `list` in the config, such as "Groceries", shows all of that list. Without it, the widget leaves out what's due later.
async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const list = ctx.config.list || undefined;
  const now = Date.parse(ctx.now);
  const all = await ctx.call("service", "list", list ? { list } : { until: new Date(now + 86_400_000).toISOString() });
  const today = dayNow(ctx, all.map((r: any) => r.due ?? ""));
  const timed = (r: any) => r.due.length > 10;
  const overdue = all.filter((r: any) => r.due && (r.due.slice(0, 10) < today || (timed(r) && Date.parse(r.due) < now)));
  const due = all.filter((r: any) => r.due?.slice(0, 10) === today && !overdue.includes(r));
  const later = all.filter((r: any) => list && r.due?.slice(0, 10) > today);
  const items = [...overdue, ...due, ...later, ...all.filter((r: any) => !r.due)];
  if (size === "bar") {
    const n = overdue.length + due.length;
    return bar(n ? `${n} due${overdue.length ? `, ${overdue.length} overdue` : ""}` : list && items.length ? `${items.length} to do` : items.length ? "Nothing due" : "All done");
  }

  const when = (r: any) => {
    if (!r.due) return undefined;
    const date = r.due.slice(0, 10) === today ? "Today" : day(r.due);
    return [date, timed(r) && clock(r.due)].filter(Boolean).join(", ");
  };
  const more = items.length - ROWS[size];
  const top = [list?.split(" / ").at(-1), overdue.length ? `${overdue.length} overdue` : !items.length && "All done"].filter(Boolean).join(" · ");
  return {
    type: "column",
    children: [
      ...(top ? [{ type: "text", text: top, style: "caption" } as LayoutTree] : []),
      ...items.slice(0, ROWS[size]).map((r: any): LayoutTree => ({
        type: "row",
        children: [
          { type: "button", title: "○", action: `complete:${r.id}` },
          { type: "row_item", title: r.title || "New reminder", subtitle: when(r) },
        ],
      })),
      ...(more > 0 ? [{ type: "text", text: `${more} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string, ctx: Context): Promise<ActionResult> {
  if (!action.startsWith("complete:")) return;
  try {
    await ctx.call("service", "complete", { id: action.slice(9) });
  } catch (error) {
    throw new Error(problem(error).slice(1).join(" "));
  }
}
