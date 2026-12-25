import type { Context, Tool } from "../one";

const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const ask = (method: string) => (args: any, ctx: Context) => ctx.helper.call(method, args);

const tools = (): Tool[] => [
  { name: "search", description: "Find people by name, email or phone number.", input_schema: object({ query: text("What to look for"), limit: { type: "integer", minimum: 1, maximum: 100, default: 25 } }, ["query"]) },
  { name: "get", description: "Read one contact.", input_schema: object({ id: text("From `search`") }, ["id"]) },
  { name: "create", description: "Add a contact. Give a name or an organization.", input_schema: object({
    given_name: text("First name"), family_name: text("Last name"), organization: text("Where they work"), job: text("Their job title"),
    phones: { type: "array", items: text("A phone number") }, emails: { type: "array", items: text("An email address") },
  }) },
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

const checkedSearch = checked("search", ask("search"));
// Without anything to go by the Mac's helper answers by itself, and says to give a query.
const on_search = async (args: any, ctx: Context) => !Object.keys(args ?? {}).length ? ask("search")(args, ctx) : checkedSearch(args, ctx);
const on_get = checked("get", ask("get"));
const on_create = checked("create", ask("create"));

export { tools, on_search as search, on_get as get, on_create as create };
