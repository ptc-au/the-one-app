import type { Context, Tool } from "../one";

const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const ask = (method: string) => (args: any, ctx: Context) => ctx.helper.call(method, args);

const time = "A date (2026-12-24) or a time (2026-12-24T09:00)";
const calendar = text("A calendar's name or id");

const calendars = ask("calendars");
const events = ask("events");
const create = ask("create");
const remove = ask("delete");

const tools = (): Tool[] => [
  { name: "calendars", description: "List the calendars, and which can be changed.", input_schema: object({}) },
  { name: "events", description: "List events in order, from today for 7 days unless told otherwise.", input_schema: object({ from: text(time), to: text(`${time}. A date includes that day`), days: { type: "integer", minimum: 1, maximum: 366, description: "How many days, instead of `to`" }, query: text("Words in the title, place or notes"), calendar, limit: { type: "integer", minimum: 1, maximum: 500, default: 200 } }) },
  { name: "create", description: "Add an event. Without an end it lasts an hour, or the one day.", input_schema: object({ title: text("Its title"), start: text(time), end: text(time), all_day: { type: "boolean" }, calendar, location: text("Where"), notes: text("Notes") }, ["title", "start"]) },
  { name: "delete", description: "Delete an event. For a repeating one, `future` also deletes those after it.", input_schema: object({ id: text("From `events`"), future: { type: "boolean", default: false } }, ["id"]) },
];

export { tools, calendars, events, create, remove as delete };
