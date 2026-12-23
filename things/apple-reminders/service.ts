import type { Context, Tool } from "../one";

const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

// `lists` in this Thing's config limits it to those lists. It's set last so a caller can't replace it, and the helper
// treats every other list, and any reminder in one, as if it didn't exist.
const ask = (method: string) => (args: any, ctx: Context) =>
  ctx.helper.call(method, ctx.config.lists?.length ? { ...args, only: ctx.config.lists } : args);

const id = text("From `list`");
const list = text("A list's name, or `Account / Name` when two share a name");
const details = {
  list, notes: text("Notes"), due: text("A date (2026-12-24), a time (2026-12-24T09:00), or `none`"),
  priority: { type: "string", enum: ["high", "medium", "low", "none"] },
};

const lists = ask("lists");
const listAll = ask("list");
const create = ask("create");
const complete = ask("complete");
const update = ask("update");
const remove = ask("delete");

const tools = (): Tool[] => [
  { name: "lists", description: "List the reminder lists.", input_schema: object({}) },
  { name: "list", description: "List reminders that aren't done, soonest due first.", input_schema: object({ list, query: text("Words in the title or notes"), until: text("Only those due by this date"), completed: { type: "boolean", default: false, description: "Include done ones" }, limit: { type: "integer", minimum: 1, maximum: 500, default: 100 } }) },
  { name: "create", description: "Add a reminder. A due time also alerts then.", input_schema: object({ title: text("What to do"), ...details }, ["title"]) },
  { name: "complete", description: "Tick off a reminder, or untick it with `completed` false.", input_schema: object({ id, completed: { type: "boolean", default: true } }, ["id"]) },
  { name: "update", description: "Change a reminder. Only what you give changes.", input_schema: object({ id, title: text("What to do"), ...details }, ["id"]) },
  { name: "delete", description: "Delete a reminder.", input_schema: object({ id }, ["id"]) },
];

export { tools, lists, listAll as list, create, complete, update, remove as delete };
