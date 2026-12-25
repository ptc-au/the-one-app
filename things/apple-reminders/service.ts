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

const tools = (): Tool[] => [
  { name: "lists", description: "List the reminder lists.", input_schema: object({}) },
  { name: "list", description: "List reminders that aren't done, soonest due first.", input_schema: object({ list, query: text("Words in the title or notes"), until: text("Only those due by this date"), completed: { type: "boolean", default: false, description: "Include done ones" }, limit: { type: "integer", minimum: 1, maximum: 500, default: 100 } }) },
  { name: "create", description: "Add a reminder. A due time also alerts then.", input_schema: object({ title: text("What to do"), ...details }, ["title"]) },
  { name: "complete", description: "Tick off a reminder, or untick it with `completed` false.", input_schema: object({ id, completed: { type: "boolean", default: true } }, ["id"]) },
  { name: "update", description: "Change a reminder. Only what you give changes.", input_schema: object({ id, title: text("What to do"), ...details }, ["id"]) },
  { name: "delete", description: "Delete a reminder.", input_schema: object({ id }, ["id"]) },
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

const on_lists = checked("lists", ask("lists"));
const on_list = checked("list", ask("list"));
const on_create = checked("create", ask("create"));
const on_complete = checked("complete", ask("complete"));
const on_update = checked("update", ask("update"));
const on_delete = checked("delete", ask("delete"));

export { tools, on_lists as lists, on_list as list, on_create as create, on_complete as complete, on_update as update, on_delete as delete };
