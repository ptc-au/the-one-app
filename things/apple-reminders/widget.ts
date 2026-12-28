import type { ActionResult, Context, LayoutTree, Size } from "../one";

/** As many as one look asks for. */
const LIMIT = 100;

const ROWS = { bar: 0, small: 3, medium: 5, large: 12 };
/** The menu bar is short, so its text is too. */
const bar = (s: string): LayoutTree => ({ type: "text", text: [...s].length > 36 ? `${[...s].slice(0, 35).join("").trimEnd()}…` : s });

/** The service hasn't been given a Mac yet. */
const NO_MAC = /has no Mac to run on/;

/** What went wrong and what to do about it: first for the menu bar, then line by line on a card. */
function problem(error: any): string[] {
  const message = String(error?.message ?? error).split("\n")[0].replace(/^(\w*Error: )+/, "");
  const [, name, state] = /^(.+?) (isn't connected|is not connected|is offline|didn't answer)/.exec(message) ?? [];
  // A device that isn't known here goes by its id, which means nothing to a person.
  const mac = !name || /^[0-9a-f-]{20,}$/.test(name) ? "Your Mac" : name;
  if (state) return ["Offline", `${mac} ${state === "didn't answer" ? "isn't answering" : "is offline"}. Wake it and check the One App is running there.`];
  if (/\boffline\b|\bnot connected\b/.test(message)) return ["Offline", "Your Mac is offline. Wake it and check the One App is running there."];
  if (NO_MAC.test(message)) return ["Not set up", "Choose your Mac in Apple Reminders to see your reminders."];
  if (/isn't installed on your Mac|has no tool or method|nothing is connected as/.test(message)) {
    return ["Not set up", "To see your reminders, open the One App on your Mac and ask any agent to set up Apple Reminders."];
  }
  // Core puts the Mac's name in front, as in "MacBook Air: macOS is asking on the Mac's screen whether ...".
  if (/\bmacOS is asking\b/.test(message)) return ["Needs access", "Click Allow on your Mac for Reminders access, then tap Try again."];
  if (/\bmacOS (?:doesn't let|said no)\b/.test(message)) return ["Needs access", "Allow access to Reminders on your Mac: System Settings, Privacy & Security, Reminders."];
  if (/no list called/.test(message)) return ["No list", "This list is gone. Choose another list in this widget's settings."];
  if (/needs '\w+'/.test(message)) return ["No access", "You don't have access. Ask its owner to share it with you."];
  return ["Not loaded", "Reminders didn't load"];
}

export async function render(size: Size, ctx: Context): Promise<LayoutTree> {
  try {
    return await draw(size, ctx);
  } catch (error) {
    const [short, ...lines] = problem(error);
    if (size === "bar") return bar(short);
    // Any press draws the widget again, so "retry" needs no answer of its own.
    const press = NO_MAC.test(String((error as any)?.message ?? error)) ? { title: "Choose Mac", action: "choose_mac" }
      : { title: short === "Not set up" ? "Refresh" : "Try again", action: "retry" };
    return { type: "column", children: [...lines.map((text): LayoutTree => ({ type: "text", text, style: "caption" })), { type: "row", children: [{ type: "button", ...press }] }] };
  }
}

/** A day by its name, and with its year when that isn't this one. */
const day = (date: string, today: string) => {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}${date.slice(0, 4) === today.slice(0, 4) ? "" : ` ${date.slice(0, 4)}`}`;
};
/** 2026-12-24T14:05:00+10:00 is 2:05 pm. */
const clock = (time: string) => `${Number(time.slice(11, 13)) % 12 || 12}:${time.slice(14, 16)} ${Number(time.slice(11, 13)) < 12 ? "am" : "pm"}`;

// `list` in the config, such as "Groceries", shows all of that list. Without it, the widget leaves out what's due later.
async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const list = ctx.config.list || undefined;
  const now = Date.parse(ctx.now);
  // `now` has today's offset. A reminder's own can be from before the clocks changed.
  const today = ctx.now.slice(0, 10);
  const all = await ctx.call("service", "list", { ...(list ? { list } : { until: today }), limit: LIMIT });
  // When the look is full there may be more of any kind, so every count says so, such as "60+ overdue".
  const upTo = (n: number) => `${n}${all.length >= LIMIT ? "+" : ""}`;
  const timed = (r: any) => r.due.length > 10;
  const overdue = all.filter((r: any) => r.due && (r.due.slice(0, 10) < today || (timed(r) && Date.parse(r.due) < now)));
  const due = all.filter((r: any) => r.due?.slice(0, 10) === today && !overdue.includes(r));
  const later = all.filter((r: any) => list && r.due?.slice(0, 10) > today);
  const items = [...overdue, ...due, ...later, ...all.filter((r: any) => !r.due)];
  // With nothing left today, one more look says whether anything waits for a later day.
  const isDone = !items.length && (list || !(await ctx.call("service", "list", { limit: 1 })).length);
  const empty = isDone ? "All done" : "Nothing due today";
  if (size === "bar") {
    const n = overdue.length + due.length;
    if (n && overdue.length === n) return bar(`${upTo(n)} overdue`);
    return bar(n ? `${upTo(n)} due${overdue.length ? ` (${upTo(overdue.length)} overdue)` : ""}` : list && items.length ? `${upTo(items.length)} to do` : empty);
  }

  const when = (r: any) => {
    if (!r.due) return undefined;
    const date = r.due.slice(0, 10) === today ? "Today" : day(r.due, today);
    return [date, timed(r) && clock(r.due)].filter(Boolean).join(", ");
  };
  const more = items.length - ROWS[size];
  const top = [list?.split(" / ").at(-1), !items.length && empty].filter(Boolean).join(" · ");
  return {
    type: "column",
    children: [
      ...(top ? [{ type: "text", text: top, style: "caption" } as LayoutTree] : []),
      // Overdue ones come first, right under their count, so a row needs only its date.
      ...(overdue.length ? [{ type: "text", text: `${upTo(overdue.length)} overdue`, style: "caption", color: "danger" } as LayoutTree] : []),
      ...items.slice(0, ROWS[size]).map((r: any): LayoutTree => ({
        type: "row",
        children: [
          { type: "button", title: "Done", action: `complete:${r.id}` },
          { type: "row_item", title: r.title || "New reminder", subtitle: when(r) },
        ],
      })),
      ...(more > 0 ? [{ type: "text", text: `${upTo(more)} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string, ctx: Context): Promise<ActionResult> {
  if (action === "choose_mac") return { open_thing: "service" };
  if (!action.startsWith("complete:")) return;
  try {
    await ctx.call("service", "complete", { id: action.slice(9) });
  } catch (error) {
    throw new Error(problem(error).slice(1).join(" "));
  }
}
