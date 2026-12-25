/// <reference path="../plugin-api.d.ts" />

const MAX_ROWS = 1000;

function quoteName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function checkSql(sql: Json): string {
  if (typeof sql !== "string" || !sql.trim()) throw new Error("Write the SQL to run.");
  return sql;
}

const SQL_INPUT = {
  type: "object",
  properties: { sql: { type: "string" }, params: { type: "array" } },
  required: ["sql"],
};

export default {
  id: "database",
  setup(ctx) {
    async function tables(db: string) {
      return ctx.db.open(db).query("SELECT name, type FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name");
    }

    ctx.thing.register({
      type_id: "database",
      title: "Database",
      is_workspace: false,
      leaf: true,
      permissions: [
        { permission: "read", title: "Read rows", role: "viewer" },
        { permission: "write", title: "Change rows and tables", role: "editor" },
      ],
      config_schema: { type: "object", properties: {} },
      tools: [
        {
          name: "database_query",
          description: `Run a read-only SQL query. Returns up to ${MAX_ROWS} rows. Put values in params, not in the SQL.`,
          permission: "read",
          input_schema: SQL_INPUT,
          async handler({ sql, params }, { call: { thing } }) {
            const rows = await ctx.db.open(thing.id).query(checkSql(sql), params ?? []);
            return { rows: rows.slice(0, MAX_ROWS), more: rows.length > MAX_ROWS };
          },
        },
        {
          name: "database_exec",
          description: "Run one SQL statement that changes data or tables. Put values in params, not in the SQL.",
          permission: "write",
          input_schema: SQL_INPUT,
          handler: async ({ sql, params }, { call: { thing } }) => ({ changes: await ctx.db.open(thing.id).exec(checkSql(sql), params ?? []) }),
        },
        {
          name: "database_tables",
          description: "List the tables and views, with how many rows each has. One that can't be read has rows null, and an error.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const found = [];
            for (const table of await tables(thing.id)) {
              try {
                const [count] = await ctx.db.open(thing.id).query(`SELECT count(*) AS rows FROM ${quoteName(table.name)}`);
                found.push({ name: table.name, kind: table.type, rows: count.rows });
              } catch (error: any) {
                // Such as a view on a table that was deleted. The others still work.
                found.push({ name: table.name, kind: table.type, rows: null, error: error.message.split("\n")[0] });
              }
            }
            return found;
          },
        },
        {
          name: "database_schema",
          description: "Show the SQL that made a table, its indexes and its triggers.",
          permission: "read",
          input_schema: { type: "object", properties: { table: { type: "string" } }, required: ["table"] },
          async handler({ table }, { call: { thing } }) {
            const parts = await ctx.db.open(thing.id).query("SELECT name, type, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL", [table]);
            const found = parts.find((part) => part.name === table);
            if (!found) throw new Error(`There's no table called ${table}.`);
            return { name: table, kind: found.type, sql: parts.map((part) => part.sql) };
          },
        },
        {
          name: "database_snapshot",
          description: "Save a copy of the whole database.",
          permission: "write",
          input_schema: { type: "object", properties: {} },
          handler: (_input, { call: { thing } }) => ctx.db.open(thing.id).snapshot(),
        },
      ],
      methods: {},
    });
  },
} satisfies OnePlugin;
