import type { Context, Tool } from "../one";

const text = (description: string) => ({ type: "string", minLength: 1, description });
const object = (properties: any, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

const ask = (method: string) => (args: any, ctx: Context) => ctx.helper.call(method, args);

const search = ask("search");
const get = ask("get");
const create = ask("create");

const tools = (): Tool[] => [
  { name: "search", description: "Find people by name, email or phone number.", input_schema: object({ query: text("What to look for"), limit: { type: "integer", minimum: 1, maximum: 100, default: 25 } }, ["query"]) },
  { name: "get", description: "Read one contact.", input_schema: object({ id: text("From `search`") }, ["id"]) },
  { name: "create", description: "Add a contact. Give a name or an organization.", input_schema: object({
    given_name: text("First name"), family_name: text("Last name"), organization: text("Where they work"), job: text("Their job title"),
    phones: { type: "array", items: text("A phone number") }, emails: { type: "array", items: text("An email address") },
  }) },
];

export { tools, search, get, create };
