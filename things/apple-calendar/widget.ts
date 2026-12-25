import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { small: 2, medium: 4, large: 10 };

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
    return ["Not set up", "To see today's events, open the One App on your Mac and ask any agent to set up Apple Calendar."];
  }
  if (/^macOS /.test(message)) return ["Needs access", "Allow access to Calendar on your Mac: System Settings, Privacy & Security, Calendars."];
  if (/needs '\w+'/.test(message)) return ["No access", "You don't have access. Ask its owner to share it with you."];
  return ["Not loaded", "Calendar didn't load"];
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
const addDays = (date: string, n: number) => new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** 2026-12-24T14:05:00+10:00 is 2:05 pm. */
const clock = (time: string) => `${Number(time.slice(11, 13)) % 12 || 12}:${time.slice(14, 16)} ${Number(time.slice(11, 13)) < 12 ? "am" : "pm"}`;

/** When an event is, for someone reading it on `today`. A day is only named when it isn't today. */
function when(e: any, today: string) {
  const near = (date: string) => (date === today ? "" : date === addDays(today, 1) ? " tomorrow" : date === addDays(today, -1) ? " yesterday" : ` ${day(date)}`);
  const last = e.end.slice(0, 10);
  if (e.all_day) return last > today ? `All day until${near(last)}` : "All day";
  const from = clock(e.start) + near(e.start.slice(0, 10));
  const to = clock(e.end) + near(e.end.slice(0, 10));
  // 9:00 – 10:30 am says am once.
  return `${from.slice(-3) === to.slice(-3) && /[ap]m$/.test(from) ? from.slice(0, -3) : from} – ${to}`;
}

// What day it is where the events are. Their times come with their own offset, which is the best word on it, then the
// caller's.
function dayNow(ctx: Context, times: string[]) {
  const offset = [...times, ctx.now].map((t) => /T.*(?:([+-])(\d\d):(\d\d)|Z)$/.exec(t)).find(Boolean);
  const minutes = offset?.[1] ? (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) : 0;
  return new Date(Date.parse(ctx.now) + minutes * 60_000).toISOString().slice(0, 10);
}

/** Where an event is. A call's link is its name at most, as the row opens it. */
function place(e: any) {
  const line = e.location?.split("\n")[0].trim();
  if (!/^https?:/.test(line)) return line;
  return /zoom\.us/.test(line) ? "Zoom" : /meet\.google\.com/.test(line) ? "Google Meet" : /teams\.(microsoft|live)\.com/.test(line) ? "Teams" : "";
}

/** Where pressing an event goes: its call or own page, or else its place on a map, or else the calendar. */
function page(e: any) {
  const link = [e.url, e.location, e.notes].map((s) => /https:\/\/[^\s<>"']+/.exec(s ?? "")?.[0]).find(Boolean);
  if (link) return link;
  return e.location ? `https://maps.apple.com/?q=${encodeURIComponent(e.location.replace(/\s+/g, " "))}` : "https://www.icloud.com/calendar/";
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const now = Date.parse(ctx.now);
  // The Mac counts the day from its own midnight.
  const events = await ctx.call("service", "events", { days: 1 });
  const today = dayNow(ctx, events.filter((e: any) => !e.all_day).map((e: any) => e.start));
  const left = events.filter((e: any) => e.all_day || Date.parse(e.end) > now);
  const started = (e: any) => !e.all_day && Date.parse(e.start) <= now;
  const next = left.find((e: any) => !e.all_day && !started(e));
  if (size === "bar") {
    const e = left.find(started) ?? next;
    return bar(e ? `${started(e) ? "Now:" : clock(e.start)} ${e.title || "New event"}` : "Free");
  }
  const more = left.length - ROWS[size];
  return {
    type: "column",
    children: [
      ...left.slice(0, ROWS[size]).map((e: any): LayoutTree => ({
        type: "row_item", title: e.title || "New event",
        subtitle: [started(e) ? "Now" : e === next && "Next", when(e, today), place(e)].filter(Boolean).join(" · "),
        action: `open:${page(e)}`,
      })),
      ...(left.length ? [] : [{ type: "text", text: "Nothing left today", style: "caption" } as LayoutTree]),
      ...(more > 0 ? [{ type: "text", text: `${more} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action.startsWith("open:https://")) return { open: action.slice(5) };
}
