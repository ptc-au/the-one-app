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

/** Google needs an offset on every time. One without gets the caller's. */
function moment(value: string, ctx: Context) {
  const offset = /(Z|[+-]\d{2}:\d{2})$/.exec(ctx.now)?.[0] ?? "Z";
  const full = isDay(value) ? `${value}T00:00:00` : value;
  const timed = /T\d{2}:\d{2}$/.test(full) ? `${full}:00` : full;
  return /(Z|[+-]\d{2}:\d{2})$/.test(timed) ? timed : timed + offset;
}

// Setting the unused key to null lets an update turn a timed event into an all-day one and back.
const when = (value: string, ctx: Context) => isDay(value) ? { date: value, dateTime: null } : { dateTime: moment(value, ctx), date: null };

function fields(args: any, ctx: Context) {
  const { title, location, description, start, end, attendees } = args;
  if (start && end && isDay(start) !== isDay(end)) throw new Error("Give start and end both as dates or both as times");
  return {
    summary: title, location, description,
    start: start && when(start, ctx),
    // Google's all-day end is the day after the last one.
    end: end && when(isDay(end) ? addDays(end, 1) : end, ctx),
    attendees: attendees?.map((email: string) => ({ email })),
  };
}

async function list(args: any, ctx: Context) {
  const from = args.from ?? ctx.now.slice(0, 10);
  const to = args.to ?? addDays(from.slice(0, 10), args.days ?? 7);
  const found = await json(ctx, events(args), {
    timeMin: moment(from, ctx), timeMax: moment(args.to && isDay(to) ? addDays(to, 1) : to, ctx),
    q: args.query, maxResults: args.limit ?? 50, singleEvents: true, orderBy: "startTime",
  });
  return { events: (found.items ?? []).map((e: any) => ({ ...event(e), description: undefined })) };
}

const time = "A date (2026-12-24) or a time (2026-12-24T09:00)";
const calendar = text("A calendar's id. Default: the main one");
const notify = { type: "boolean", default: false, description: "Email the guests about it" };
const details = {
  title: text("Its title"), start: text(time), end: text(`${time}. For an all-day event, its last day`), location: text("Where"), description: text("Notes"),
  attendees: { type: "array", items: text("An email address") }, calendar, notify,
};
const updates = (args: any) => ({ sendUpdates: args.notify ? "all" : "none" });

const create_event = async (args: any, ctx: Context) => {
  const end = args.end ?? (isDay(args.start) ? args.start : new Date(Date.parse(moment(args.start, ctx)) + 3_600_000).toISOString());
  return event(await json(ctx, events(args), updates(args), send("POST", fields({ ...args, end }, ctx))));
};

const update_event = async (args: any, ctx: Context) => {
  const path = `${events(args)}/${encodeURIComponent(args.id)}`;
  let end = args.end;
  if (args.start && !end) {
    const old = await json(ctx, path);
    if (isDay(args.start) !== (old.start.date !== undefined)) throw new Error("Give the end too when changing between all day and a set time");
    end = isDay(args.start)
      ? addDays(args.start, (Date.parse(old.end.date) - Date.parse(old.start.date)) / 86_400_000 - 1)
      : new Date(Date.parse(moment(args.start, ctx)) + Date.parse(old.end.dateTime) - Date.parse(old.start.dateTime)).toISOString();
  }
  return event(await json(ctx, path, updates(args), send("PATCH", fields({ ...args, end }, ctx))));
};

const tools = (): Tool[] => [
  { name: "list_events", description: "List events in order, from today for 7 days unless told otherwise.", input_schema: object({ from: text(time), to: text(`${time}. A date includes that day`), days: { type: "integer", minimum: 1, maximum: 366, description: "How many days, instead of `to`" }, query: text("Words to look for"), calendar, limit: { type: "integer", minimum: 1, maximum: 250, default: 50 } }) },
  { name: "create_event", description: "Add an event. Without an end it lasts an hour, or the one day.", input_schema: object(details, ["title", "start"]) },
  { name: "update_event", description: "Change an event. Only what you give changes, and `attendees` replaces the whole guest list. Moving only the start keeps its length.", input_schema: object({ id: text("From list_events"), ...details }, ["id"]) },
];

export { tools, list as list_events, create_event, update_event };
