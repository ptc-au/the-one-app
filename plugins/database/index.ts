/// <reference path="../plugin-api.d.ts" />

const MAX_ROWS = 1000;

function quoteName(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

const SQL_INPUT = {
  type: "object",
  properties: { sql: { type: "string" }, params: { type: "array" } },
  required: ["sql"],
};

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseCreateTable(sql: string | null | undefined) {
  if (!sql) return { columns: [], foreign_keys: [] };
  const open = sql.indexOf("(");
  const close = sql.lastIndexOf(")");
  if (open < 0 || close <= open) return { columns: [], foreign_keys: [] };
  const columns: Array<{ name: string; type: string; required: number; default_value: string | null; pk: number }> = [];
  const foreign_keys: Array<{ from: string; table: string; to: string }> = [];
  const tablePk = new Set<string>();
  const defs = splitTopLevel(sql.slice(open + 1, close));
  for (const raw of defs) {
    const upper = raw.toUpperCase();
    if (upper.startsWith("PRIMARY KEY")) {
      const m = raw.match(/\(([^)]+)\)/);
      if (m) {
        for (const col of m[1].split(",")) tablePk.add(col.trim().replace(/^["'`\[]|["'`\]]$/g, ""));
      }
      continue;
    }
    if (upper.startsWith("FOREIGN KEY")) {
      const m = raw.match(/FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([^\s(]+)\s*\(([^)]+)\)/i);
      if (m) {
        foreign_keys.push({
          from: m[1].trim().replace(/^["'`\[]|["'`\]]$/g, ""),
          table: m[2].trim().replace(/^["'`\[]|["'`\]]$/g, ""),
          to: m[3].trim().replace(/^["'`\[]|["'`\]]$/g, ""),
        });
      }
      continue;
    }
    if (/^(CONSTRAINT|UNIQUE|CHECK)\b/i.test(raw)) continue;
    const m = raw.match(/^("[^"]+"|'[^']+'|`[^`]+`|\[[^\]]+\]|[^\s]+)(?:\s+([A-Za-z0-9_()]+))?/);
    if (!m) continue;
    const name = m[1].replace(/^["'`\[]|["'`\]]$/g, "");
    const rawType = (m[2] ?? "").toUpperCase();
    const isKeyword = /^(PRIMARY|NOT|NULL|UNIQUE|CHECK|DEFAULT|COLLATE|REFERENCES|GENERATED)$/.test(rawType);
    const type = isKeyword ? "" : (m[2] ?? "");
    const required = /\bNOT\s+NULL\b/i.test(raw) ? 1 : 0;
    const pk = /\bPRIMARY\s+KEY\b/i.test(raw) ? 1 : 0;
    const dflt = raw.match(/\bDEFAULT\s+((?:'[^']*')|(?:\([^)]*\))|[^\s,]+)/i);
    const fk = raw.match(/\bREFERENCES\s+([^\s(]+)\s*\(([^)]+)\)/i);
    if (fk) {
      foreign_keys.push({
        from: name,
        table: fk[1].trim().replace(/^["'`\[]|["'`\]]$/g, ""),
        to: fk[2].trim().replace(/^["'`\[]|["'`\]]$/g, ""),
      });
    }
    columns.push({ name, type, required, default_value: dflt ? dflt[1] : null, pk });
  }
  for (const col of columns) {
    if (tablePk.has(col.name)) col.pk = 1;
  }
  return { columns, foreign_keys };
}

export default {
  id: "database",
  setup(ctx) {
    async function tables(db: string) {
      return ctx.db.open(db).query("SELECT name, type, sql FROM sqlite_schema WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
    }

    async function findTable(db: string, name: string) {
      const table = (await tables(db)).find((candidate) => candidate.name === name);
      if (!table) throw new Error(`There's no table called ${name}.`);
      return table;
    }

    async function tableMeta(db: string, found: { name: string; type: string; sql: string | null }) {
      try {
        const [columns, indexes, foreign_keys] = await Promise.all([
          ctx.db.open(db).query("SELECT name, type, \"notnull\" AS required, dflt_value AS default_value, pk FROM pragma_table_info(?)", [found.name]),
          ctx.db.open(db).query("SELECT name, \"unique\" FROM pragma_index_list(?)", [found.name]),
          ctx.db.open(db).query("SELECT \"from\", \"table\", \"to\" FROM pragma_foreign_key_list(?)", [found.name]),
        ]);
        return { columns, indexes, foreign_keys };
      } catch {
        const parsed = parseCreateTable(found.sql);
        const rawIdx = await ctx.db.open(db).query(
          "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? ORDER BY name",
          [found.name],
        );
        const indexes = rawIdx.map((idx: any) => ({
          name: idx.name,
          unique: typeof idx.sql === "string" && /\bUNIQUE\b/i.test(idx.sql) ? 1 : 0,
        }));
        return { columns: parsed.columns, indexes, foreign_keys: parsed.foreign_keys };
      }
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
            const rows = await ctx.db.open(thing.id).query(sql, params ?? []);
            return { rows: rows.slice(0, MAX_ROWS), more: rows.length > MAX_ROWS };
          },
        },
        {
          name: "database_exec",
          description: "Run one SQL statement that changes data or tables. Put values in params, not in the SQL.",
          permission: "write",
          input_schema: SQL_INPUT,
          handler: async ({ sql, params }, { call: { thing } }) => ({ changes: await ctx.db.open(thing.id).exec(sql, params ?? []) }),
        },
        {
          name: "database_tables",
          description: "List the tables and views, with how many rows each has.",
          permission: "read",
          input_schema: { type: "object", properties: {} },
          async handler(_input, { call: { thing } }) {
            const found = [];
            for (const table of await tables(thing.id)) {
              const [count] = await ctx.db.open(thing.id).query(`SELECT count(*) AS rows FROM ${quoteName(table.name)}`);
              found.push({ name: table.name, kind: table.type, rows: count.rows });
            }
            return found;
          },
        },
        {
          name: "database_schema",
          description: "Show one table's columns, indexes and foreign keys.",
          permission: "read",
          input_schema: { type: "object", properties: { table: { type: "string" } }, required: ["table"] },
          async handler({ table }, { call: { thing } }) {
            const found = await findTable(thing.id, table);
            const { columns, indexes, foreign_keys } = await tableMeta(thing.id, found);
            return { name: table, kind: found.type, sql: found.sql, columns, indexes, foreign_keys };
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
      methods: {
        // One page of a table, for the table view.
        inspect: {
          permission: "read",
          async handler({ table, order_by, descending, offset, limit }, { call: { thing } }) {
            const found = await findTable(thing.id, table);
            const { columns } = await tableMeta(thing.id, found);
            let order = "";
            if (order_by) {
              if (!columns.some((column: any) => column.name === order_by)) throw new Error(`There's no column called ${order_by}.`);
              order = ` ORDER BY ${quoteName(order_by)} ${descending ? "DESC" : "ASC"}`;
            }
            const size = Math.min(limit ?? 100, MAX_ROWS);
            const [rows, [count]] = await Promise.all([
              ctx.db.open(thing.id).query(`SELECT * FROM ${quoteName(table)}${order} LIMIT ? OFFSET ?`, [size, offset ?? 0]),
              ctx.db.open(thing.id).query(`SELECT count(*) AS total FROM ${quoteName(table)}`),
            ]);
            return { columns, rows, total: count.total };
          },
        },
      },
    });
  },
} satisfies OnePlugin;
