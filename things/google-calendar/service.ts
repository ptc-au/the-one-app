import type { Context, FetchOptions, Tool } from "../one";

const API = "https://www.googleapis.com/calendar/v3";
const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
// Until someone connects an account, there is no secret. People see this message, so it says what to do.
async function account(ctx: Context) {
  try {
    return await ctx.secret.handle("account");
  } catch (error: any) {
    if (/no secret connected/.test(error.message)) throw new Error("Connect your Google account to use Google Calendar");
    throw error;
  }
}

async function google(ctx: Context, path: string, query: Record<string, unknown> = {}, options: FetchOptions = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) for (const v of Array.isArray(value) ? value : [value]) params.append(key, String(v));
  }
  const res = await ctx.http.fetch(`${API}${path}?${params}`, {
    ...options,
    headers: { authorization: `Bearer ${await account(ctx)}`, ...(options.body ? { "content-type": "application/json" } : {}) },
  });
  if (res.status >= 400) {
    // An error that isn't JSON is a web page, which nobody can read here.
    let reason = "it couldn't answer, try again soon";
    try { reason = JSON.parse(res.body).error.message; } catch {}
    if (res.status === 401 || (res.status === 403 && /scope/i.test(reason))) throw new Error("Connect your Google account again to use Google Calendar");
    throw new Error(`Google said ${res.status}: ${reason}`);
  }
  return res;
}
const json = async (...args: Parameters<typeof google>) => JSON.parse((await google(...args)).body);
const send = (method: string, body: unknown): FetchOptions => ({ method, body: JSON.stringify(body) });

const events = (args: any) => `/calendars/${encodeURIComponent(args.calendar ?? "primary")}/events`;

const event = (e: any) => ({
  id: e.id, title: e.summary ?? "", start: e.start?.dateTime ?? e.start?.date, end: e.end?.dateTime ?? e.end?.date,
  all_day: e.start?.date !== undefined, location: e.location, description: e.description, url: e.htmlLink,
  attendees: e.attendees?.map((a: any) => ({ email: a.email, status: a.responseStatus })), meet: e.hangoutLink,
});

const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

const TIME = /^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?$/;
/** Refuses what isn't a real date or time, such as 30 February, before anything is worked out from it. */
function checkTimes(args: any) {
  for (const name of ["from", "to", "start", "end"]) {
    const value = args[name];
    if (value === undefined) continue;
    const day = String(value).slice(0, 10);
    // 30 February either can't be read or comes back as a day in March.
    if (!TIME.test(value) || Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || addDays(day, 0) !== day) {
      throw new Error(`"${value}" isn't a date or time. Give \`${name}\` as 2026-12-24 or 2026-12-24T09:00`);
    }
  }
}

const OFFSET = /(?:Z|([+-])(\d{2}):(\d{2}))$/;
/** Google needs seconds on every time. */
const full = (value: string) => (isDay(value) ? `${value}T00:00:00` : value).replace(/(T\d{2}:\d{2})(?=$|Z|[+-])/, "$1:00");
/** A time with an offset. One without gets the caller's. */
const moment = (value: string, ctx: Context) => OFFSET.test(full(value)) ? full(value) : full(value) + (OFFSET.exec(ctx.now)?.[0] ?? "Z");

/** A time some milliseconds after another, with the same offset, or without one. */
function later(value: string, ms: number) {
  const start = full(value);
  const [offset, sign, h, m] = OFFSET.exec(start) ?? [""];
  const minutes = sign ? (sign === "-" ? -1 : 1) * (Number(h) * 60 + Number(m)) : 0;
  const local = Date.parse(offset ? start : `${start}Z`);
  return new Date(local + ms + minutes * 60_000).toISOString().slice(0, 19) + offset;
}

/** The time zone of the calendar, when a time of the event has no offset. The caller's offset is today's, and by the
 *  event's own day the clocks may have changed. The list of events says the zone, so this needs no further access. */
async function zoneFor(args: any, ctx: Context): Promise<string | undefined> {
  if (![args.start, args.end].some((t) => t && !isDay(t) && !OFFSET.test(t))) return undefined;
  return (await json(ctx, events(args), { maxResults: 1, fields: "timeZone" })).timeZone;
}

// Setting the unused key to null lets an update turn a timed event into an all-day one and back.
function when(value: string, zone: string | undefined, ctx: Context) {
  if (isDay(value)) return { date: value, dateTime: null };
  return zone && !OFFSET.test(value) ? { dateTime: full(value), timeZone: zone, date: null } : { dateTime: moment(value, ctx), date: null };
}

function fields(args: any, zone: string | undefined, ctx: Context) {
  const { title, location, description, start, end, attendees } = args;
  if (start && end && isDay(start) !== isDay(end)) throw new Error("Give start and end both as dates or both as times");
  return {
    summary: title, location, description,
    start: start && when(start, zone, ctx),
    // Google's all-day end is the day after the last one.
    end: end && when(isDay(end) ? addDays(end, 1) : end, zone, ctx),
    attendees,
  };
}

/** Whether an event is one the person goes to, not a note about where or how they work, or one they said no to. */
const isMeeting = (e: any) => !["workingLocation", "outOfOffice", "focusTime"].includes(e.eventType)
  && !e.attendees?.some((a: any) => a.self && a.responseStatus === "declined");

async function list(args: any, ctx: Context) {
  checkTimes(args);
  const from = args.from ?? ctx.now.slice(0, 10);
  const days = args.days ?? 7;
  // From a time, a day is the next 24 hours. From a date, it's that whole day.
  const to = args.to ?? (isDay(from) ? addDays(from, days) : later(from, days * 86_400_000));
  const found = await json(ctx, events(args), {
    timeMin: moment(from, ctx), timeMax: moment(args.to && isDay(to) ? addDays(to, 1) : to, ctx),
    q: args.query, maxResults: args.limit ?? 50, singleEvents: true, orderBy: "startTime", pageToken: args.page_token,
  });
  const items = (found.items ?? []).filter((e: any) => args.include_all || isMeeting(e));
  return { events: items.map((e: any) => ({ ...event(e), description: undefined })), nextPageToken: found.nextPageToken };
}

const time = "A date (2026-12-24) or a time (2026-12-24T09:00)";
const calendar = text("A calendar's id. Default: the main one");
const notify = { type: "boolean", default: false, description: "Email the guests about it" };
const details = {
  title: text("Its title"), start: text(time), end: text(`${time}. For an all-day event, its last day`), location: text("Where"), description: text("Notes"),
  attendees: { type: "array", items: text("An email address") }, calendar, notify,
};
const updates = (args: any) => ({ sendUpdates: args.notify ? "all" : "none" });

/** Guests as Google wants them. One who was invited before keeps their answer and the rest of what Google has on them. */
const guests = (emails?: string[], before: any[] = []) => emails?.map((email) =>
  before.find((a) => a.email?.toLowerCase() === email.toLowerCase()) ?? { email });

const create_event = async (args: any, ctx: Context) => {
  checkTimes(args);
  const end = args.end ?? (isDay(args.start) ? args.start : later(args.start, 3_600_000));
  return event(await json(ctx, events(args), updates(args), send("POST", fields({ ...args, end, attendees: guests(args.attendees) }, await zoneFor(args, ctx), ctx))));
};

const update_event = async (args: any, ctx: Context) => {
  checkTimes(args);
  const path = `${events(args)}/${encodeURIComponent(args.id)}`;
  let end = args.end;
  const old = args.attendees || (args.start && !end) ? await json(ctx, path) : undefined;
  if (args.start && !end) {
    if (isDay(args.start) !== (old.start.date !== undefined)) throw new Error("Give the end too when changing between all day and a set time");
    end = isDay(args.start)
      ? addDays(args.start, (Date.parse(old.end.date) - Date.parse(old.start.date)) / 86_400_000 - 1)
      : later(args.start, Date.parse(old.end.dateTime) - Date.parse(old.start.dateTime));
  }
  return event(await json(ctx, path, updates(args), send("PATCH", fields({ ...args, end, attendees: guests(args.attendees, old?.attendees) }, await zoneFor(args, ctx), ctx))));
};

const delete_event = async (args: any, ctx: Context) => {
  await google(ctx, `${events(args)}/${encodeURIComponent(args.id)}`, updates(args), { method: "DELETE" });
  return { deleted: args.id };
};

const tools = (): Tool[] => [
  { name: "list_events", description: "List events in order, from today for 7 days unless told otherwise. When there are more, pass `nextPageToken` as `page_token` with the same input.", input_schema: object({ from: text(time), to: text(`${time}. A date includes that day`), days: { type: "integer", minimum: 1, maximum: 366, description: "How many days, instead of `to`" }, query: text("Words to look for"), calendar, limit: { type: "integer", minimum: 1, maximum: 250, default: 50 }, page_token: text("`nextPageToken` from the last page"), include_all: { type: "boolean", default: false, description: "Also those the person declined, their working locations, focus time and time out of office" } }) },
  { name: "create_event", description: "Add an event. Without an end it lasts an hour, or the one day.", input_schema: object(details, ["title", "start"]) },
  { name: "update_event", description: "Change an event. Only what you give changes, and `attendees` is the whole new guest list, where those already on it keep their answers. Moving only the start keeps its length.", input_schema: object({ id: text("From list_events"), ...details }, ["id"]) },
  { name: "delete_event", description: "Delete an event. For a repeating one, the id from list_events is only that day's.", input_schema: object({ id: text("From list_events"), calendar, notify }, ["id"]) },
];

const KINDS: Record<string, string> = { string: "text", integer: "a whole number", boolean: "true or false", array: "a list of texts" };
const isBlank = (value: any) => value === undefined || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);

/** A tool that checks its input against its own schema first, so that a mistake gets an answer someone can act on. A
 *  misspelled field is one, as leaving it out in silence could do the wrong thing. Null means the same as leaving a field out. */
const checked = (name: string, run: (args: any, ctx: Context) => Promise<any>) => async (input: any, ctx: Context) => {
  const args: any = Object.fromEntries(Object.entries(input ?? {}).filter(([, value]) => value !== null));
  const { properties, required } = tools().find((t) => t.name === name)!.input_schema;
  const stray = Object.keys(input ?? {}).find((key) => !Object.hasOwn(properties, key));
  if (stray !== undefined) throw new Error(`unknown field '${stray}'`);
  for (const key of required) if (isBlank(args[key])) throw new Error(`${key} is required`);
  for (const [key, { type, enum: choices, minimum = -Infinity, maximum = Infinity }] of Object.entries<any>(properties)) {
    const value = args[key];
    if (value === undefined) continue;
    const fits = type === "integer" ? Number.isSafeInteger(value)
      : type === "array" ? Array.isArray(value) && value.every((v) => typeof v === "string" && !isBlank(v))
      : typeof value === type;
    if (!fits) throw new Error(`${key} must be ${KINDS[type]}`);
    if (choices && !choices.includes(value)) throw new Error(`${key} must be one of: ${choices.join(", ")}`);
    if (value < minimum || value > maximum) throw new Error(`${key} must be ${maximum === Infinity ? `${minimum} or more` : `from ${minimum} to ${maximum}`}`);
  }
  return run(args, ctx);
};

const on_list_events = checked("list_events", list);
const on_create_event = checked("create_event", create_event);
const on_update_event = checked("update_event", update_event);
const on_delete_event = checked("delete_event", delete_event);

export { tools, on_list_events as list_events, on_create_event as create_event, on_update_event as update_event, on_delete_event as delete_event };
