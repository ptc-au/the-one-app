import type { ActionResult, Context, LayoutTree, Size } from "../one";

const ROWS = { small: 2, medium: 4, large: 10 };

/** How early something tomorrow already shows, such as a flight at 6 am when it's 9 pm. */
const SOON_MS = 12 * 3_600_000;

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
  if (NO_MAC.test(message)) return ["Not set up", "Choose your Mac in Apple Calendar to see today's events."];
  if (/isn't installed on your Mac|has no tool or method|nothing is connected as/.test(message)) {
    return ["Not set up", "To see today's events, open the One App on your Mac and ask any agent to set up Apple Calendar."];
  }
  // Core puts the Mac's name in front, as in "MacBook Air: macOS is asking on the Mac's screen whether ...".
  if (/\bmacOS is asking\b/.test(message)) return ["Needs access", "Click Allow on your Mac for Calendar access, then tap Try again."];
  if (/\bmacOS (?:doesn't let|said no)\b/.test(message)) return ["Needs access", "Allow access to Calendar on your Mac: System Settings, Privacy & Security, Calendars."];
  if (/needs '\w+'/.test(message)) return ["No access", "You don't have access. Ask its owner to share it with you."];
  return ["Not loaded", "Calendar didn't load"];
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
  const [from, to] = [clock(e.start), clock(e.end)];
  const [first, end] = [e.start, e.end].map((time) => near(time.slice(0, 10)));
  if (first !== end) return `${from}${first} – ${to}${end}`;
  // 9:00 – 10:30 am says am once.
  return `${from.slice(-3) === to.slice(-3) ? from.slice(0, -3) : from} – ${to}${end}`;
}

// What day it is where the events are. Their times come with their own offset, which is the best word on it, then the
// caller's.
function dayNow(ctx: Context, times: string[]) {
  const offset = [...times, ctx.now].map((t) => /T.*(?:([+-])(\d\d):(\d\d)|Z)$/.exec(t)).find(Boolean);
  const minutes = offset?.[1] ? (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) : 0;
  return new Date(Date.parse(ctx.now) + minutes * 60_000).toISOString().slice(0, 10);
}

// Each call service: its name, its hosts, and how the path of a call starts there. Its other pages, such as zoom.us/privacy
// or a booking page on cal.com, aren't calls.
const CALLS = [
  ["Zoom", "zoom\\.(?:us|com)", "(?:j|s|w|my|wc)/[^\\s/]"],
  ["Google Meet", "meet\\.google\\.com", "(?:[a-z]{3}-[a-z]{4}-[a-z]{3}(?![a-z0-9-])|lookup/[^\\s/])"],
  ["Teams", "teams\\.(?:microsoft\\.com|cloud\\.microsoft|live\\.com)", "(?:_#/)?(?:l/meetup-join|meet)/[^\\s/]"],
  ["Webex", "webex\\.com", "(?:(?:meet|join)/[^\\s/]|wbxmjs/joinservice/|webappng/sites/[^\\s/]+/meeting/|(?:[a-z0-9_-]+/)*[jm]\\.php\\?)"],
  ["Whereby", "whereby\\.com", "(?!(?:information|blog|pricing|user|org|product)(?![\\w-]))[a-z0-9]"],
  ["Cal.com", "cal\\.com", "video/[^\\s/]"],
  ["FaceTime", "facetime\\.apple\\.com", "join(?![\\w-])"],
];
// The host has to be the whole one, so zoom.us.example.com and zoom.us@example.com are neither. People also write a link
// without its https://, as zoom.us/j/123. Then it can't be the end of a longer address.
const CALL = new RegExp(`(?:https://|(?<![\\w@./:%=&?#~+;,!$*|\\\\-])(?=[a-z0-9.-]+/))(?:[a-z0-9-]+\\.)*(?:${CALLS.map(([, host, path]) => `(${host}/${path})`).join("|")})[^\\s<>"']*`, "i");

/** Where an event is. A call's link is its name at most, as the row opens it. */
function place(e: any) {
  const line = e.location?.split("\n")[0].trim() ?? "";
  const call = CALL.exec(line);
  // Further along in the line, it's a part of a longer text or of another site's address.
  if (call?.index === 0) return CALLS[call.slice(1).findIndex(Boolean)][0];
  return /^https?:/i.test(line) ? "" : line;
}

/** A link without the punctuation after it in a sentence. A bracket that the link opened itself stays, as in /Foo_(bar). */
function trimmed(link: string) {
  let extra = link.split(")").length - link.split("(").length;
  let end = link.length;
  while (/[.,;!?\]]/.test(link[end - 1]) || (link[end - 1] === ")" && extra-- > 0)) end--;
  return link.slice(0, end);
}

/** The first link to a call in some texts, ready to open. */
function callIn(...texts: (string | undefined)[]) {
  const call = texts.map((s) => CALL.exec(s ?? "")?.[0]).find(Boolean);
  return call && trimmed(call).replace(/^(?:https:\/\/)?/i, "https://");
}

// "Level 3", "Room 3.2" and "2nd floor" have a number too, but only say where it is inside.
const INDOORS = /\b(?:room|rm|level|lvl|floor|suite|ste|unit|desk|building|bldg|hall|studio|table|gate|shop|booth|lab|theatre|theater|zone|bay|pod|meeting|conference|boardroom)\s*#?[a-z]?\d[\w.]*|\b\d+(?:st|nd|rd|th)?\s+(?:floor|level)\b/gi;
const STREET = "st|street|rd|road|ave|avenue|dr|drive|ln|lane|blvd|boulevard|way|ct|court|pl|place|pde|parade|hwy|highway|tce|terrace|cres|crescent|cct|circuit|sq|square|loop|broadway|esplanade|quay|close|grove|pkwy|parkway";
// A year isn't a house number in "2026 Roadmap, HQ" or "2026 road map", but it can be one in "2026 High St".
const YEAR = "(?:19|20)\\d\\d\\b";
// 12 High St, or 10 Rue de Rivoli, Paris, or Hauptstrasse 5, 10115 Berlin.
const ADDRESS = new RegExp(`(?:^|[\\s,/-])(?!${YEAR}\\s+(?:${STREET})(?![\\p{L}\\d]))\\d+[a-z]?\\s+(?:[\\p{L}\\d'’.-]+\\s+){0,4}(?:${STREET})(?![\\p{L}\\d])|(?:^|,)\\s*(?!${YEAR})\\d+[a-z]?\\s+\\p{L}[^,]*,\\s*[^,]*\\p{L}|\\p{L}\\s+(?!${YEAR})\\d+[a-z]?,\\s*\\d{4,6}\\s+\\p{L}`, "iu");

/** Where pressing an event goes: its call, or its street address on a map. A room's name would only find some other place
 *  there. Anyone can send an invitation, so of all the links in one, its own address too, only those to a call count. */
function page(e: any) {
  const call = callIn(e.url, e.location, e.notes);
  if (call) return call;
  // A place from Apple's own list has its name on the first line and its address under it.
  const lines: string[] = (e.location ?? "").split("\n").map((l: string) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const isAddress = lines.some((l) => !/^https?:/i.test(l) && ADDRESS.test(l.replace(INDOORS, "")));
  return isAddress ? `https://maps.apple.com/?q=${encodeURIComponent(lines.join(" "))}` : undefined;
}

async function draw(size: Size, ctx: Context): Promise<LayoutTree> {
  const now = Date.parse(ctx.now);
  // The Mac counts the days from its own midnight.
  const events = await ctx.call("service", "events", { days: 2 });
  const today = dayNow(ctx, events.filter((e: any) => !e.all_day).map((e: any) => e.start));
  const left = events.filter((e: any) => e.all_day ? e.start.slice(0, 10) <= today
    : Date.parse(e.end) > now && (e.start.slice(0, 10) <= today || Date.parse(e.start) < now + SOON_MS));
  const timed = left.filter((e: any) => !e.all_day);
  const allDay = left.filter((e: any) => e.all_day);
  const started = (e: any) => !e.all_day && Date.parse(e.start) <= now;
  const next = timed.find((e: any) => !started(e));
  const name = (e: any) => e.title || "Untitled event";
  if (size === "bar") {
    const e = timed.find(started) ?? next;
    if (!e) return bar(allDay.length ? `All day: ${name(allDay[0])}` : "Free");
    return bar(`${started(e) ? "Now:" : `${e.start.slice(0, 10) > today ? "Tomorrow " : ""}${clock(e.start)}`} ${name(e)}`);
  }
  const more = left.length - ROWS[size];
  return {
    type: "column",
    children: [
      // Those at a set time come first, so what lasts all day can't push the next one off a small widget.
      ...[...timed, ...allDay].slice(0, ROWS[size]).map((e: any) => ({ e, link: page(e) })).map(({ e, link }): LayoutTree => ({
        type: "row_item", title: name(e),
        subtitle: [started(e) ? "Now" : e === next && "Next", when(e, today), place(e)].filter(Boolean).join(" · "),
        action: link ? `open:${link}` : undefined,
      })),
      ...(left.length ? [] : [{ type: "text", text: "Nothing left today", style: "caption" } as LayoutTree]),
      ...(more > 0 ? [{ type: "text", text: `${more} more`, style: "caption" } as LayoutTree] : []),
    ],
  };
}

export async function onAction(action: string): Promise<ActionResult> {
  if (action === "choose_mac") return { open_thing: "service" };
  // The host only opens a lower-case https://.
  if (/^open:https:\/\//i.test(action)) return { open: `https://${action.slice(13)}` };
}
