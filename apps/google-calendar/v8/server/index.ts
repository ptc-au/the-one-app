// Google Calendar: the person's own Google calendars, through Calendar's API (v3), from any device.
// Every call goes through `env.FETCH` with the `google-account` Vault item. Nothing is kept, so it has no database.
import { defineApp, mutation, onHook, query, RefusedError, type Env, type InferSchema } from "one";
import { account, googleJson, segment, type GoogleInit } from "../../../google-account/v8/server/google.ts";

const API = "https://www.googleapis.com/calendar/v3/";
const DAY_MS = 86_400_000;

export const app = defineApp({
  name: "google-calendar",
  title: "Google Calendar",
  subtitle: "Your Google calendars",
  about: "Your AI sees what's on across your Google calendars, and adds, moves or cancels events when you ask.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your calendars" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/calendar"],
});

const calendarId = {
  type: "string",
  description: "The calendar's id, like someone@gmail.com or ...@group.calendar.google.com, from google-calendar_calendars. primary if left out",
} as const;

const eventId = {
  type: "string",
  description: "The event's id, from google-calendar_events. One repeat's id, like abc123_20261103T000000Z, names just that repeat",
} as const;

const sendUpdates = {
  type: "string",
  enum: ["all", "externalOnly", "none"],
  description: "Who Google emails about it: all guests, externalOnly (guests outside your organisation), or none, the default",
} as const;

const eventTime = (what: string, more: string) =>
  ({
    type: "object",
    description: `${what}, as Calendar's EventDateTime: {"dateTime": "2026-11-02T09:30:00+11:00"}, {"dateTime": "2026-11-02T09:30:00", "timeZone": "Australia/Sydney"} (with neither, the calendar's time zone), or {"date": "2026-11-02"} for a whole day${more}`,
    properties: {
      dateTime: { type: "string", description: "An RFC 3339 date-time, like 2026-11-02T09:30:00+11:00" },
      date: { type: "string", description: "A whole day, like 2026-11-02" },
      timeZone: { type: "string", description: "An IANA time zone, like Australia/Sydney" },
    },
  }) as const;

const str = (description: string) => ({ type: "string", description });
const nullable = (description?: string) => ({ type: ["string", "null"], ...(description ? { description } : {}) }) as const;
const orNull = <const S extends object>(schema: S) => ({ anyOf: [schema, { type: "null" }] }) as const;
const nextPage = { type: ["string", "null"], description: "The next page's pageToken, if there are more" } as const;

// An event as the tools answer it: Calendar's Event resource, with the fields they pass on.
const person = {
  type: "object",
  properties: { email: { type: "string" }, displayName: { type: "string" } },
  required: ["email"],
} as const;

const listedSchema = {
  type: "object",
  properties: {
    id: str("The event's id"),
    status: str("confirmed, tentative or cancelled"),
    summary: nullable("Its title"),
    start: orNull(eventTime("When it starts", "")),
    end: orNull(eventTime("When it ends", ", the day after its last for a whole day")),
    location: nullable(),
    recurringEventId: nullable("The repeating event this is one repeat of"),
    attendees: {
      type: "array",
      items: {
        ...person,
        properties: {
          ...person.properties,
          responseStatus: str("needsAction, declined, tentative or accepted"),
          optional: { type: "boolean" },
          self: { type: "boolean", description: "Whether it's you, the account's own" },
        },
      },
    },
    htmlLink: str("Its link in Google Calendar"),
    colorId: nullable("Its colour, as Calendar's colors.get numbers them (1 to 11); null where it has its calendar's"),
    eventType: nullable("default, outOfOffice, focusTime, workingLocation, birthday or fromGmail"),
    hangoutLink: nullable("Its Meet link"),
    conferenceData: {
      ...orNull({ type: "object" }),
      description: "Its call, as Calendar's ConferenceData: entryPoints, each with its entryPointType (video, phone, sip or more) and uri",
    },
  },
  required: ["id", "status", "summary", "start", "end", "location", "recurringEventId", "attendees", "htmlLink", "colorId", "eventType", "hangoutLink", "conferenceData"],
} as const;

const wholeSchema = {
  ...listedSchema,
  properties: {
    ...listedSchema.properties,
    description: nullable("Its notes"),
    recurrence: { type: "array", items: { type: "string" }, description: "How it repeats, as RFC 5545 lines" },
    organizer: orNull(person),
  },
  required: [...listedSchema.required, "description", "recurrence", "organizer"],
} as const;

const fields = {
  calendarId,
  summary: { type: "string", description: "The event's title, like Dentist" },
  start: eventTime("When it starts", ""),
  end: eventTime("When it ends", ", the day after its last. An hour after start if left out, or the next day"),
  location: { type: "string", description: "Where, like an address or a room" },
  description: { type: "string", description: "Notes, as plain text or simple HTML" },
  attendees: {
    type: "array",
    description: 'The guests, each {"email": ..., "optional": ...}, like [{"email": "sam@example.org"}]. Google tells them only with sendUpdates',
    items: {
      type: "object",
      required: ["email"],
      properties: {
        email: { type: "string", description: "Their address" },
        optional: { type: "boolean", description: "Whether they're optional" },
      },
    },
  },
  recurrence: {
    type: "array",
    items: { type: "string" },
    description: 'How it repeats, as RFC 5545 lines, like ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"]',
  },
  sendUpdates,
} as const;

type EventTime = { readonly dateTime?: string; readonly date?: string; readonly timeZone?: string };
type Attendee = { readonly email: string; readonly displayName?: string; readonly responseStatus?: string; readonly optional?: boolean; readonly self?: boolean };
type RawEvent = {
  readonly id: string;
  readonly status: string;
  readonly summary?: string | null;
  readonly start?: EventTime | null;
  readonly end?: EventTime | null;
  readonly location?: string | null;
  readonly recurringEventId?: string | null;
  readonly attendees?: readonly Attendee[];
  readonly htmlLink: string;
  readonly colorId?: string | null;
  readonly eventType?: string | null;
  readonly hangoutLink?: string | null;
  readonly conferenceData?: Record<string, unknown> | null;
  readonly description?: string | null;
  readonly recurrence?: readonly string[];
  readonly organizer?: { readonly email: string; readonly displayName?: string } | null;
};

type FieldsArgs = InferSchema<{ type: "object"; properties: typeof fields }>;

const calApi = <T>(env: Env<"FETCH">, acct: string | undefined, method: string, path: string, init?: GoogleInit) =>
  googleJson<T>(env, "Google Calendar", acct, method, API + path, init);

const calSegment = (id: string | undefined) => segment(id || "primary");
const noCalendar = (id: string | undefined) => `No calendar ${id}: calendar ids come from google-calendar_calendars.`;
const noEvent = (id: string, cal: string | undefined) =>
  `No event ${id} in ${cal ? `calendar ${cal}` : "your primary calendar"}: event ids come from google-calendar_events, with the same calendarId.`;

const hasOffset = (time: string) => /(Z|[+-]\d{2}:?\d{2})$/i.test(time.trim());
const isZoneless = (time: EventTime | undefined): time is { dateTime: string } =>
  typeof time?.dateTime === "string" && !time.timeZone && !hasOffset(time.dateTime);

function wallToUtc(wall: string, zone: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?$/.exec(wall);
  if (!m) throw new RefusedError(`${wall} isn't a time or a date, like 2026-11-02T09:30:00 or 2026-11-02.`);
  const [, y, mo, d, h = "00", mi = "00", s = "00", ms = "0"] = m;
  const target = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(ms.padEnd(3, "0").slice(0, 3)));
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new RefusedError(`${zone} isn't a time zone.`);
  }
  const offsetAt = (msEpoch: number): number => {
    const parts = Object.fromEntries(fmt.formatToParts(new Date(msEpoch)).map((p) => [p.type, p.value]));
    const shown = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute), Number(parts.second));
    return shown - (msEpoch - (msEpoch % 1000));
  };
  // As Temporal's "compatible" does: a wall time that happens twice is its first, and one a clock skips is read with
  // the offset from before the skip.
  const before = offsetAt(target - DAY_MS);
  const instants = [before, offsetAt(target + DAY_MS)].map((offset) => target - offset).filter((at) => target - at === offsetAt(at));
  return new Date(instants.length > 0 ? Math.min(...instants) : target - before);
}

function instant(given: string | undefined, zone: string | undefined, fallback: Date): Date {
  if (given === undefined) return fallback;
  const trimmed = given.trim();
  if (hasOffset(trimmed)) {
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) throw new RefusedError(`${trimmed} isn't an RFC 3339 time, like 2026-11-02T09:30:00+11:00.`);
    return new Date(ms);
  }
  return wallToUtc(trimmed, zone || "Etc/UTC");
}

async function calendarZone(env: Env<"FETCH">, acct: string | undefined, cal: string | undefined): Promise<string> {
  const found = await calApi<{ timeZone: string }>(env, acct, "GET", `calendars/${calSegment(cal)}`, { missing: noCalendar(cal) });
  return found.timeZone;
}

async function existing(env: Env<"FETCH">, acct: string | undefined, where: string, id: string, cal: string | undefined): Promise<RawEvent> {
  const event = await calApi<RawEvent>(env, acct, "GET", where, { missing: noEvent(id, cal) });
  if (event.status === "cancelled") throw new RefusedError(noEvent(id, cal));
  return event;
}

function listed(event: RawEvent) {
  return {
    id: event.id,
    status: event.status,
    summary: event.summary ?? null,
    start: event.start ?? null,
    end: event.end ?? null,
    location: event.location ?? null,
    recurringEventId: event.recurringEventId ?? null,
    attendees: (event.attendees ?? []).map((who) => ({
      email: who.email,
      ...(who.displayName !== undefined ? { displayName: who.displayName } : {}),
      ...(who.responseStatus !== undefined ? { responseStatus: who.responseStatus } : {}),
      ...(who.optional !== undefined ? { optional: who.optional } : {}),
      ...(who.self !== undefined ? { self: who.self } : {}),
    })),
    htmlLink: event.htmlLink,
    colorId: event.colorId ?? null,
    eventType: event.eventType ?? null,
    hangoutLink: event.hangoutLink ?? null,
    conferenceData: event.conferenceData ?? null,
  };
}

function whole(event: RawEvent) {
  return {
    ...listed(event),
    description: event.description ?? null,
    recurrence: event.recurrence ?? [],
    organizer: event.organizer
      ? { email: event.organizer.email, ...(event.organizer.displayName !== undefined ? { displayName: event.organizer.displayName } : {}) }
      : null,
  };
}

async function eventBody(env: Env<"FETCH">, acct: string | undefined, args: FieldsArgs, mode: "new" | "change"): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  if (args.summary !== undefined) body.summary = args.summary;
  if (args.location !== undefined) body.location = args.location;
  if (args.description !== undefined) body.description = args.description;
  if (args.attendees !== undefined) body.attendees = args.attendees;
  if (args.recurrence !== undefined) body.recurrence = args.recurrence;
  let start = args.start ? { ...args.start } : undefined;
  let end = args.end ? { ...args.end } : undefined;
  if (isZoneless(start) || isZoneless(end)) {
    const zone = await calendarZone(env, acct, args.calendarId);
    if (isZoneless(start)) start = { ...start, timeZone: zone };
    if (isZoneless(end)) end = { ...end, timeZone: zone };
  }
  if (start !== undefined) body.start = start;
  if (end !== undefined) {
    body.end = end;
  } else if (mode === "new" && start) {
    if (start.date) {
      const next = new Date(Date.parse(`${start.date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
      body.end = { date: next };
    } else if (start.dateTime) {
      const at = instant(start.dateTime, start.timeZone, new Date(Date.now()));
      body.end = { dateTime: new Date(at.getTime() + 3_600_000).toISOString() };
    }
  }
  return body;
}

export const calendars = query({
  description:
    "The account's calendars (Calendar's calendarList.list), the primary first: each one's id (what calendarId takes elsewhere), name, your access (owner, writer or reader) and time zone.",
  args: { type: "object", properties: { account } },
  returns: {
    type: "object",
    properties: {
      calendars: {
        type: "array",
        description: "The primary first",
        items: {
          type: "object",
          properties: {
            id: str("What calendarId takes elsewhere"),
            summary: str("Its name, as the person sees it"),
            primary: { type: "boolean" },
            accessRole: str("Your access: owner, writer, reader or freeBusyReader"),
            timeZone: str("An IANA time zone"),
            hidden: { type: "boolean", description: "Whether it's hidden in Google Calendar's list" },
          },
          required: ["id", "summary", "primary", "accessRole", "timeZone", "hidden"],
        },
      },
    },
    required: ["calendars"],
  },
  async handler(args, env: Env<"FETCH">) {
    const { items = [] } = await calApi<{
      items?: { id: string; summary?: string; summaryOverride?: string; primary?: boolean; accessRole: string; timeZone: string; selected?: boolean }[];
    }>(env, args.account, "GET", "users/me/calendarList", { query: { maxResults: 250 } });
    const sorted = items.toSorted((a, b) => Number(b.primary === true) - Number(a.primary === true) || (a.summary ?? "").localeCompare(b.summary ?? ""));
    return {
      calendars: sorted.map((c) => ({
        id: c.id,
        summary: c.summaryOverride || c.summary || "",
        primary: c.primary === true,
        accessRole: c.accessRole,
        timeZone: c.timeZone,
        hidden: c.selected === false,
      })),
    };
  },
});

export const events = query({
  description:
    "Events in a time range, to see what's on today or this week or find a meeting (Calendar's events.list, each repeat on its own, soonest first): each event's id, start and end (a dateTime, or a date for a whole day), summary, where, guests, colour, type and call link. The coming week of the primary calendar if left out. google-calendar_event gives one event's notes, organizer and how it repeats too. Where there are more, nextPageToken is the next page's pageToken.",
  args: {
    type: "object",
    properties: {
      account,
      calendarId,
      timeMin: {
        type: "string",
        description: "The start of the range, RFC 3339, like 2026-11-02T00:00:00+11:00 (without an offset, or a date like 2026-11-02, in the calendar's time zone). Now if left out",
      },
      timeMax: { type: "string", description: "The end of the range, the same way. A week after timeMin if left out" },
      q: { type: "string", description: "Words to find in events' summaries, places, notes and guests, like standup" },
      maxResults: { type: "integer", description: "At most this many. 50 if left out, and at most 250" },
      pageToken: { type: "string", description: "The next page: the nextPageToken the last events gave, with the same calendarId, timeMin and timeMax" },
    },
  },
  returns: {
    type: "object",
    properties: {
      calendar: str("The calendar's name"),
      timeZone: str("The calendar's time zone"),
      timeMin: str("The range's start, RFC 3339"),
      timeMax: str("The range's end, RFC 3339"),
      events: { type: "array", items: listedSchema, description: "Soonest first, each repeat on its own" },
      nextPageToken: nextPage,
    },
    required: ["calendar", "timeZone", "timeMin", "timeMax", "events", "nextPageToken"],
  },
  async handler(args, env: Env<"FETCH">) {
    const zone = args.timeMin || args.timeMax ? await calendarZone(env, args.account, args.calendarId) : undefined;
    const from = instant(args.timeMin, zone, new Date(Date.now()));
    const to = instant(args.timeMax, zone, new Date(from.getTime() + 7 * DAY_MS));
    const found = await calApi<{ summary?: string; timeZone?: string; items?: RawEvent[]; nextPageToken?: string }>(
      env,
      args.account,
      "GET",
      `calendars/${calSegment(args.calendarId)}/events`,
      {
        query: {
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          q: args.q,
          singleEvents: true,
          orderBy: "startTime",
          maxResults: Math.min(args.maxResults ?? 50, 250),
          pageToken: args.pageToken,
        },
        missing: noCalendar(args.calendarId),
      },
    );
    return {
      calendar: found.summary || args.calendarId || "primary",
      timeZone: found.timeZone ?? "",
      timeMin: from.toISOString(),
      timeMax: to.toISOString(),
      events: (found.items ?? []).map(listed),
      nextPageToken: found.nextPageToken ?? null,
    };
  },
});

export const event = query({
  description: "One event (Calendar's events.get): its summary, when, how it repeats, where, organizer, guests and their answers, its Meet link, its link in Google Calendar and its notes.",
  args: { type: "object", properties: { account, eventId, calendarId }, required: ["eventId"] },
  returns: wholeSchema,
  async handler(args, env: Env<"FETCH">) {
    const where = `calendars/${calSegment(args.calendarId)}/events/${segment(args.eventId)}`;
    return whole(await existing(env, args.account, where, args.eventId, args.calendarId));
  },
});

export const create_event = mutation({
  description: "Adds an event to a calendar (Calendar's events.insert). This changes the person's calendar: do it only when they asked. Guests are told only with sendUpdates. Gives the event, with its id and link.",
  args: { type: "object", properties: { account, ...fields }, required: ["summary", "start"] },
  returns: listedSchema,
  async handler(args, env: Env<"FETCH">) {
    const body = await eventBody(env, args.account, args, "new");
    const created = await calApi<RawEvent>(env, args.account, "POST", `calendars/${calSegment(args.calendarId)}/events`, {
      json: body,
      query: { sendUpdates: args.sendUpdates ?? "none" },
      missing: noCalendar(args.calendarId),
    });
    return listed(created);
  },
});

export const update_event = mutation({
  description:
    "Changes an event (Calendar's events.patch): only what's given changes, and attendees and recurrence, given, replace the whole list. A repeating event's id changes every repeat, and one repeat's id just that one. This changes the person's calendar: do it only when they asked. Guests are told only with sendUpdates.",
  args: { type: "object", properties: { account, eventId, ...fields }, required: ["eventId"] },
  returns: listedSchema,
  async handler(args, env: Env<"FETCH">) {
    const body = await eventBody(env, args.account, args, "change");
    const updated = await calApi<RawEvent>(env, args.account, "PATCH", `calendars/${calSegment(args.calendarId)}/events/${segment(args.eventId)}`, {
      json: body,
      query: { sendUpdates: args.sendUpdates ?? "none" },
      missing: noEvent(args.eventId, args.calendarId),
    });
    return listed(updated);
  },
});

export const delete_event = mutation({
  description:
    "Deletes an event for good (Calendar's events.delete): a repeating event's id deletes every repeat, and one repeat's id just that one. Do it only when the person asked. Guests are told only with sendUpdates.",
  idempotent: true,
  args: { type: "object", properties: { account, eventId, calendarId, sendUpdates }, required: ["eventId"] },
  returns: {
    type: "object",
    properties: {
      id: str("The event deleted"),
      summary: nullable(),
      start: orNull(eventTime("When it started", "")),
    },
    required: ["id", "summary", "start"],
  },
  async handler(args, env: Env<"FETCH">) {
    const where = `calendars/${calSegment(args.calendarId)}/events/${segment(args.eventId)}`;
    const found = await existing(env, args.account, where, args.eventId, args.calendarId);
    await calApi(env, args.account, "DELETE", where, {
      query: { sendUpdates: args.sendUpdates ?? "none" },
      missing: noEvent(args.eventId, args.calendarId),
    });
    return { id: found.id, summary: found.summary ?? null, start: found.start ?? null };
  },
});
