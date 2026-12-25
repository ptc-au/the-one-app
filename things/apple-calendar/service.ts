import type { Context, Tool } from "../one";

const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const ask = (method: string) => (args: any, ctx: Context) => ctx.helper.call(method, args);

const time = "A date (2026-12-24) or a time (2026-12-24T09:00)";
const calendar = text("A calendar's name or id");

const tools = (): Tool[] => [
  { name: "calendars", description: "List the calendars, and which can be changed.", input_schema: object({}) },
  { name: "events", description: "List events in order, from today for 7 days unless told otherwise.", input_schema: object({ from: text(time), to: text(`${time}. A date includes that day`), days: { type: "integer", minimum: 1, maximum: 366, description: "How many days, instead of `to`" }, query: text("Words in the title, place or notes"), calendar, limit: { type: "integer", minimum: 1, maximum: 500, default: 200 } }) },
  { name: "create", description: "Add an event. Without an end it lasts an hour, or the one day.", input_schema: object({ title: text("Its title"), start: text(time), end: text(time), all_day: { type: "boolean" }, calendar, location: text("Where"), notes: text("Notes") }, ["title", "start"]) },
  { name: "delete", description: "Delete an event. For a repeating one, `future` also deletes those after it.", input_schema: object({ id: text("From `events`"), future: { type: "boolean", default: false } }, ["id"]) },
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

const on_calendars = checked("calendars", ask("calendars"));
const on_events = checked("events", ask("events"));
const on_create = checked("create", ask("create"));
const on_delete = checked("delete", ask("delete"));

export { tools, on_calendars as calendars, on_events as events, on_create as create, on_delete as delete };
