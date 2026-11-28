// Google Calendar's events (API v3): list, get, insert, patch and delete, kept here because emulate's Google can't
// change an event (no `events.patch`) and gives neither an event by its id nor a calendar's time zone. A deleted event
// stays, as Calendar keeps it, `cancelled`: a get says so, a list leaves it out, and a delete of it again is 410. The
// calendars themselves (`calendarList`) are emulate's. Not here: a repeating event's repeats (each one is its own, as
// `singleEvents=false` gives them), guests being told, conferences.
import type { Context } from "./google-workspace.ts";

type Stored = { user: string; calendar: string; event: any };
class Invalid extends Error {}

const id = () => Array.from({ length: 26 }, () => "0123456789abcdefghijklmnopqrstuv"[Math.floor(Math.random() * 32)]).join("");
const iso = () => new Date().toISOString();

// A time zone's offset from UTC at an instant, in ms, as Intl knows it.
function offset(ms: number, zone: string) {
  let parts: Record<string, number>;
  try {
    const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    parts = Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
  } catch {
    throw new Invalid(`Invalid time zone definition: ${zone}`);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(ms / 1000) * 1000;
}
const hasOffset = (dateTime: string) => /(Z|[-+]\d\d:?\d\d)$/i.test(dateTime);
const wall = (dateTime: string, zone: string) => {
  const guess = Date.parse(dateTime + "Z");
  return guess - offset(guess - offset(guess, zone), zone);
};
const instant = (time: any, zone: string) => (time.date ? Date.parse(time.date + "T00:00:00Z") : hasOffset(time.dateTime) ? Date.parse(time.dateTime) : wall(time.dateTime, time.timeZone ?? zone));

// An EventDateTime as Calendar answers it: a date, or a dateTime with its offset and the zone it's in.
function shape(time: any, zone: string, which: string) {
  if (!time || (!time.date && !time.dateTime)) throw new Invalid(`Missing ${which} time.`);
  if (time.date) return { date: time.date };
  const own = time.timeZone ?? zone;
  if (Number.isNaN(instant(time, zone))) throw new Invalid(`Invalid value for: ${which}.dateTime`);
  if (hasOffset(time.dateTime)) return { dateTime: time.dateTime, timeZone: own };
  const minutes = Math.round(offset(wall(time.dateTime, own), own) / 60000);
  const sign = minutes < 0 ? "-" : "+";
  const hhmm = `${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, "0")}:${String(Math.abs(minutes) % 60).padStart(2, "0")}`;
  return { dateTime: time.dateTime.replace(/\.\d+$/, "") + sign + hhmm, timeZone: own };
}

const nonempty = (start: any, end: any, zone: string) => {
  if (instant(end, zone) <= instant(start, zone)) throw new Invalid("The specified time range is empty.");
};

function guests(given: any[] | undefined, user: string) {
  if (!given?.length) return {};
  const list = given.map((who) => ({ responseStatus: "needsAction", ...who }));
  return { attendees: list.some((who) => who.email === user) ? list : [{ email: user, organizer: true, self: true, responseStatus: "accepted" }, ...list] };
}

function build(user: string, body: any, zone: string) {
  const start = shape(body.start, zone, "start");
  const end = shape(body.end, zone, "end");
  nonempty(start, end, zone);
  const made = id();
  return {
    kind: "calendar#event",
    etag: `"${Date.now()}000"`,
    id: made,
    status: "confirmed",
    htmlLink: `https://www.google.com/calendar/event?eid=${made}`,
    created: iso(),
    updated: iso(),
    ...Object.fromEntries(["summary", "description", "location", "colorId"].filter((key) => body[key] !== undefined).map((key) => [key, body[key]])),
    creator: { email: user, self: true },
    organizer: { email: user, self: true },
    start,
    end,
    ...(body.recurrence ? { recurrence: body.recurrence } : {}),
    iCalUID: `${made}@google.com`,
    sequence: 0,
    ...guests(body.attendees, user),
    reminders: { useDefault: true },
    eventType: "default",
  };
}

export const seed = (): Stored[] => [
  {
    user: "owner@example.com",
    calendar: "primary",
    event: { ...build("owner@example.com", { summary: "Stand-up", start: { dateTime: "2026-11-30T09:00:00Z" }, end: { dateTime: "2026-11-30T09:15:00Z" } }, "UTC"), id: "evt_standup" },
  },
];

export default function calendar({ app, state, who, error, google }: Context) {
  const events = () => state.events as Stored[];

  // The calendar a call names (`primary`, or its id) among the signed-in user's, which are emulate's.
  async function calendarOf(c: any, user: string, given: string) {
    const answer = await google(c, "/calendar/v3/users/me/calendarList");
    const list = answer.ok ? ((await answer.json()).items ?? []) : [];
    const found = list.find((it: any) => it.id === given || (given === "primary" && it.primary));
    return found ? { id: found.id as string, summary: found.summary as string, zone: (found.timeZone ?? "UTC") as string } : undefined;
  }
  const missing = (c: any) => c.json(error(404, "NOT_FOUND", "Not Found"), 404);
  const invalid = (c: any, failed: unknown) => {
    if (failed instanceof Invalid) return c.json(error(400, "INVALID_ARGUMENT", failed.message), 400);
    throw failed;
  };
  const pass = async (c: any) => {
    const answer = await google(c, new URL(c.req.url).pathname, new URL(c.req.url).search);
    return new Response(answer.body, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
  };

  app.get("/calendar/v3/users/:user/calendarList", pass);
  app.get("/calendar/v3/users/:user/calendarList/:calendar", pass);
  app.post("/calendar/v3/freeBusy", async (c) => {
    const answer = await google(c, "/calendar/v3/freeBusy", "", { method: "POST", body: await c.req.text() });
    return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
  });

  app.get("/calendar/v3/calendars/:calendar", async (c) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = await calendarOf(c, user, c.req.param("calendar"));
    return found ? c.json({ kind: "calendar#calendar", id: found.id, summary: found.summary, timeZone: found.zone }) : missing(c);
  });

  app.get("/calendar/v3/calendars/:calendar/events", async (c) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = await calendarOf(c, user, c.req.param("calendar"));
    if (!found) return missing(c);
    const [min, max, q] = [c.req.query("timeMin"), c.req.query("timeMax"), c.req.query("q")?.toLowerCase()];
    const size = Math.min(Number(c.req.query("maxResults") || 250), 2500);
    const from = Number(c.req.query("pageToken") || 0);
    const mine = events()
      .filter((it) => it.user === user && it.calendar === found.id && it.event.status !== "cancelled")
      .map((it) => it.event)
      .filter((event) => (!min || instant(event.end, found.zone) > Date.parse(min)) && (!max || instant(event.start, found.zone) < Date.parse(max)))
      .filter((event) => !q || [event.summary, event.description, event.location, ...(event.attendees ?? []).map((who: any) => who.email)].some((text) => text?.toLowerCase().includes(q)))
      .sort((a, b) => instant(a.start, found.zone) - instant(b.start, found.zone));
    const items = mine.slice(from, from + size);
    return c.json({
      kind: "calendar#events",
      summary: found.summary,
      timeZone: found.zone,
      updated: iso(),
      accessRole: "owner",
      defaultReminders: [],
      ...(from + size < mine.length ? { nextPageToken: String(from + size) } : {}),
      items,
    });
  });

  // The event a call names, or the answer to give for it: 404 where there's none, as Calendar has it.
  async function named(c: any) {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = await calendarOf(c, user, c.req.param("calendar"));
    if (!found) return missing(c);
    const stored = events().find((it) => it.user === user && it.calendar === found.id && it.event.id === c.req.param("event"));
    return stored ? { user, found, stored } : missing(c);
  }

  app.get("/calendar/v3/calendars/:calendar/events/:event", async (c) => {
    const at = await named(c);
    if (at instanceof Response) return at;
    const { event } = at.stored;
    return c.json(event.status === "cancelled" ? { kind: "calendar#event", etag: event.etag, id: event.id, status: "cancelled" } : event);
  });

  app.post("/calendar/v3/calendars/:calendar/events", async (c) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = await calendarOf(c, user, c.req.param("calendar"));
    if (!found) return missing(c);
    try {
      const event = build(user, await c.req.json(), found.zone);
      events().push({ user, calendar: found.id, event });
      return c.json(event);
    } catch (failed) {
      return invalid(c, failed);
    }
  });

  // Only what's given changes; guests and a recurrence given replace the whole list.
  app.patch("/calendar/v3/calendars/:calendar/events/:event", async (c) => {
    const at = await named(c);
    if (at instanceof Response) return at;
    const { user, found, stored } = at;
    if (stored.event.status === "cancelled") return c.json(error(410, "GONE", "Resource has been deleted"), 410);
    try {
      const body = await c.req.json();
      const next = { ...stored.event };
      for (const key of ["summary", "description", "location", "colorId", "recurrence"]) if (key in body) next[key] = body[key];
      for (const key of ["start", "end"]) if (key in body) next[key] = shape(body[key], found.zone, key);
      if ("attendees" in body) {
        delete next.attendees;
        Object.assign(next, guests(body.attendees, user));
      }
      nonempty(next.start, next.end, found.zone);
      next.updated = iso();
      next.etag = `"${Date.now()}000"`;
      next.sequence = (next.sequence ?? 0) + 1;
      stored.event = next;
      return c.json(next);
    } catch (failed) {
      return invalid(c, failed);
    }
  });

  app.delete("/calendar/v3/calendars/:calendar/events/:event", async (c) => {
    const at = await named(c);
    if (at instanceof Response) return at;
    if (at.stored.event.status === "cancelled") return c.json(error(410, "GONE", "Resource has been deleted"), 410);
    at.stored.event = { ...at.stored.event, status: "cancelled", updated: iso() };
    return c.body(null, 204);
  });
}
