// Google Sheets (API v4): `spreadsheets.create`, `spreadsheets.get`, and `values.get`, `values.update` and
// `values.append`, on a grid of cells that keeps what was entered (a number, text, TRUE, or a formula, which
// fast-formula-parser works out as it's read). Not here: batchUpdate (formatting, adding a sheet), cell formats.
import FormulaParser from "fast-formula-parser";
import type { Context } from "./google-workspace.ts";

type Cell = { entered: string | number | boolean };
type Sheet = { sheetId: number; title: string; rows: number; columns: number; cells: Record<string, Cell> };
export type Spreadsheet = { id: string; owner: string; title: string; sheets: Sheet[] };
type Area = { sheet: Sheet; single: boolean; r1: number; c1: number; r2: number | null; c2: number | null };

class Invalid extends Error {}

const key = (row: number, column: number) => `${row},${column}`;
const letters = (column: number) => {
  let name = "";
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
};
const number = (name: string) => [...name].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
const quoted = (title: string) => (/^[A-Za-z0-9_]+$/.test(title) ? title : `'${title.replaceAll("'", "''")}'`);
const cell = (row: number, column: number) => `${letters(column)}${row + 1}`;
const extent = (sheet: Sheet, r1: number, c1: number, r2: number, c2: number) =>
  `${quoted(sheet.title)}!${cell(r1, c1)}${r1 === r2 && c1 === c2 ? "" : `:${cell(r2, c2)}`}`;

// A range in A1 notation, as the sheet it names and the cells of it, `null` where it has no end (A:C, or a whole sheet).
function parse(sheet: Spreadsheet, given: string): Area {
  const unparsable = new Invalid(`Unable to parse range: ${given}`);
  let title: string | undefined;
  let rest = given;
  const bang = given.lastIndexOf("!");
  if (bang >= 0) {
    title = given.slice(0, bang).replace(/^'(.*)'$/, "$1").replaceAll("''", "'");
    rest = given.slice(bang + 1);
  } else {
    // A sheet's title alone, quoted or not, is the whole sheet.
    const alone = given.replace(/^'(.*)'$/, "$1").replaceAll("''", "'");
    if (sheet.sheets.some((it) => it.title === alone)) {
      title = alone;
      rest = "";
    }
  }
  const found = title === undefined ? sheet.sheets[0] : sheet.sheets.find((it) => it.title === title);
  if (!found) throw unparsable;
  if (rest === "") return { sheet: found, single: false, r1: 0, c1: 0, r2: null, c2: null };
  const end = "([A-Za-z]*)(\\d*)";
  const match = new RegExp(`^${end}(?::${end})?$`).exec(rest);
  if (!match || (!match[1] && !match[2])) throw unparsable;
  const [, a, b, c, d] = match;
  const first = { column: a ? number(a.toUpperCase()) : 0, row: b ? Number(b) - 1 : 0 };
  if (c === undefined && d === undefined) return { sheet: found, single: true, r1: first.row, c1: first.column, r2: first.row, c2: first.column };
  return {
    sheet: found,
    single: false,
    r1: first.row,
    c1: first.column,
    r2: d ? Number(d) - 1 : null,
    c2: c ? number(c.toUpperCase()) : null,
  };
}

// What a person types as a cell's value, as Sheets takes it: a number, TRUE or FALSE, a formula, or text.
function entered(value: unknown, raw: boolean): Cell["entered"] | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || raw) return value as Cell["entered"];
  if (value === "") return "";
  if (/^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(value)) return Number(value);
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  return value;
}

// A cell's value: what was entered, or what its formula comes to.
function evaluate(sheet: Sheet, spreadsheet: Spreadsheet) {
  const parser = new FormulaParser({
    onCell: ({ sheet: named, row, col }: any) => valueOf(find(named), row - 1, col - 1),
    onRange: ({ sheet: named, from, to }: any) =>
      Array.from({ length: to.row - from.row + 1 }, (_, r) => Array.from({ length: to.col - from.col + 1 }, (_, c) => valueOf(find(named), from.row - 1 + r, from.col - 1 + c))),
  });
  const find = (named?: string) => spreadsheet.sheets.find((it) => it.title === named) ?? sheet;
  const valueOf = (from: Sheet, row: number, column: number): any => {
    const given = from.cells[key(row, column)]?.entered;
    if (typeof given === "string" && given.startsWith("=") && given.length > 1) {
      try {
        const result = parser.parse(given.slice(1), { sheet: from.title, row: row + 1, col: column + 1 });
        return result && typeof result === "object" && "_error" in result ? result._error : result;
      } catch (error: any) {
        return error?._error ?? "#NAME?";
      }
    }
    return given === undefined || given === "" ? null : given;
  };
  return valueOf;
}

const shown = (value: any) =>
  value === null ? "" : typeof value === "boolean" ? String(value).toUpperCase() : typeof value === "number" ? String(Number(value.toPrecision(15))) : String(value);

export default function sheets({ app, state, who, error, drive }: Context) {
  const store = state.sheets as Record<string, Spreadsheet>;

  const url = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
  const resource = (it: Spreadsheet) => ({
    spreadsheetId: it.id,
    properties: { title: it.title, locale: "en_US", autoRecalc: "ON_CHANGE", timeZone: "Etc/GMT", defaultFormat: {} },
    sheets: it.sheets.map((sheet, index) => ({
      properties: { sheetId: sheet.sheetId, title: sheet.title, index, sheetType: "GRID", gridProperties: { rowCount: sheet.rows, columnCount: sheet.columns } },
    })),
    spreadsheetUrl: url(it.id),
  });

  // `/v4/spreadsheets/<id>/values/<range>` and `<range>:append`: a range has colons and slashes, so it's taken by hand.
  const named = (c: any) => {
    const [, rest] = new URL(c.req.url).pathname.split("/v4/spreadsheets/");
    const [id, ...path] = (rest ?? "").split("/");
    const tail = decodeURIComponent(path.slice(1).join("/"));
    const [range, action] = /^(.*):(append|clear)$/.exec(tail)?.slice(1) ?? [tail, undefined];
    return { id: decodeURIComponent(id), area: path[0], range, action };
  };
  const find = async (c: any, id: string) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const found = store[id];
    if (!found) return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    if (found.owner !== user) return c.json(error(403, "PERMISSION_DENIED", "The caller does not have permission"), 403);
    return found;
  };
  const invalid = (c: any, failed: unknown) => {
    if (failed instanceof Invalid) return c.json(error(400, "INVALID_ARGUMENT", failed.message), 400);
    throw failed;
  };

  app.post("/v4/spreadsheets", async (c) => {
    const user = await who(c);
    if (user instanceof Response) return user;
    const body = await c.req.json().catch(() => ({}));
    const title = body.properties?.title ?? "Untitled spreadsheet";
    const given: any[] = body.sheets?.length ? body.sheets : [{}];
    const titles = given.map((it, i) => it.properties?.title ?? `Sheet${i + 1}`);
    const dup = titles.find((it, i) => titles.indexOf(it) !== i);
    if (dup) return c.json(error(400, "INVALID_ARGUMENT", `Invalid requests[0].addSheet: A sheet with the name "${dup}" already exists. Please enter another name.`), 400);
    const id = await drive(c, title, "application/vnd.google-apps.spreadsheet");
    store[id] = {
      id,
      owner: user,
      title,
      sheets: given.map((it, i) => ({
        sheetId: i === 0 ? 0 : Math.floor(Math.random() * 2 ** 31),
        title: titles[i],
        rows: it.properties?.gridProperties?.rowCount ?? 1000,
        columns: it.properties?.gridProperties?.columnCount ?? 26,
        cells: {},
      })),
    };
    return c.json(resource(store[id]));
  });

  app.get("/v4/spreadsheets/*", async (c) => {
    const { id, area, range } = named(c);
    const found = await find(c, id);
    if (found instanceof Response) return found;
    if (area === undefined) return c.json(resource(found));
    if (area !== "values") return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    try {
      const at = parse(found, range);
      const r2 = at.r2 ?? at.sheet.rows - 1;
      const c2 = at.c2 ?? at.sheet.columns - 1;
      const how = c.req.query("valueRenderOption") ?? "FORMATTED_VALUE";
      const valueOf = evaluate(at.sheet, found);
      const rows: any[][] = [];
      for (let r = at.r1; r <= r2; r++) {
        const row: any[] = [];
        for (let col = at.c1; col <= c2; col++) {
          const own = at.sheet.cells[key(r, col)]?.entered;
          const isFormula = typeof own === "string" && own.startsWith("=") && own.length > 1;
          const value = how === "FORMULA" && isFormula ? own : valueOf(at.sheet, r, col);
          row.push(how === "FORMATTED_VALUE" ? shown(value) : (value ?? ""));
        }
        while (row.length && row.at(-1) === "") row.pop();
        rows.push(row);
      }
      while (rows.length && rows.at(-1)!.length === 0) rows.pop();
      return c.json({ range: extent(at.sheet, at.r1, at.c1, r2, c2), majorDimension: "ROWS", ...(rows.length ? { values: rows } : {}) });
    } catch (failed) {
      return invalid(c, failed);
    }
  });

  // Writes rows of values from a cell, as USER_ENTERED (parsed as typed) or RAW, and counts the cells it wrote.
  function write(sheet: Sheet, row: number, column: number, values: unknown[][], raw: boolean) {
    let written = 0;
    values.forEach((line, r) =>
      line.forEach((value, k) => {
        const own = entered(value, raw);
        if (own === null) return;
        written++;
        if (own === "") delete sheet.cells[key(row + r, column + k)];
        else sheet.cells[key(row + r, column + k)] = { entered: own };
      }),
    );
    return written;
  }

  app.put("/v4/spreadsheets/*", async (c) => {
    const { id, area, range } = named(c);
    const found = await find(c, id);
    if (found instanceof Response) return found;
    if (area !== "values") return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    try {
      const at = parse(found, range);
      const { values } = await c.req.json();
      if (!Array.isArray(values) || !values.every(Array.isArray)) throw new Invalid("Invalid values: it is a list of rows, each a list.");
      const rows = values.length;
      const columns = Math.max(0, ...values.map((line: unknown[]) => line.length));
      if (!at.single && at.r2 !== null && rows > at.r2 - at.r1 + 1) throw new Invalid(`Requested writing within range [${extent(at.sheet, at.r1, at.c1, at.r2, at.c2 ?? at.c1)}], but tried writing to row [${at.r2 - at.r1 + 2}]`);
      if (!at.single && at.c2 !== null && columns > at.c2 - at.c1 + 1) throw new Invalid(`Requested writing within range [${extent(at.sheet, at.r1, at.c1, at.r2 ?? at.r1, at.c2)}], but tried writing to column [${letters(at.c2 + 1)}]`);
      if (at.r1 + rows > at.sheet.rows || at.c1 + columns > at.sheet.columns)
        throw new Invalid(`Range (${extent(at.sheet, at.r1, at.c1, at.r1 + rows - 1, at.c1 + columns - 1)}) exceeds grid limits. Max rows: ${at.sheet.rows}, max columns: ${at.sheet.columns}`);
      const cells = write(at.sheet, at.r1, at.c1, values, c.req.query("valueInputOption") === "RAW");
      return c.json({
        spreadsheetId: id,
        updatedRange: rows && columns ? extent(at.sheet, at.r1, at.c1, at.r1 + rows - 1, at.c1 + columns - 1) : extent(at.sheet, at.r1, at.c1, at.r1, at.c1),
        updatedRows: rows,
        updatedColumns: columns,
        updatedCells: cells,
      });
    } catch (failed) {
      return invalid(c, failed);
    }
  });

  app.post("/v4/spreadsheets/*", async (c) => {
    const { id, area, range, action } = named(c);
    const found = await find(c, id);
    if (found instanceof Response) return found;
    if (area !== "values" || action !== "append") return c.json(error(404, "NOT_FOUND", "Requested entity was not found."), 404);
    try {
      const at = parse(found, range);
      const { values } = await c.req.json();
      if (!Array.isArray(values) || !values.every(Array.isArray)) throw new Invalid("Invalid values: it is a list of rows, each a list.");
      const { sheet } = at;
      // The table in the range: its rows are the ones that have a value in the range's columns, and it's appended after.
      const last = at.single ? sheet.rows - 1 : (at.r2 ?? sheet.rows - 1);
      const lastColumn = at.single ? sheet.columns - 1 : (at.c2 ?? sheet.columns - 1);
      let bottom = -1;
      let left = Infinity;
      let right = -1;
      for (const [at_, { entered: own }] of Object.entries(sheet.cells)) {
        const [row, column] = at_.split(",").map(Number);
        if (own === "" || row < at.r1 || row > last || column < at.c1 || column > lastColumn) continue;
        bottom = Math.max(bottom, row);
        left = Math.min(left, column);
        right = Math.max(right, column);
      }
      const row = bottom < 0 ? at.r1 : bottom + 1;
      const column = bottom < 0 ? at.c1 : left;
      const width = Math.max(0, ...values.map((line: unknown[]) => line.length));
      if (column + width > sheet.columns) throw new Invalid(`Range (${extent(sheet, row, column, row, column + width - 1)}) exceeds grid limits. Max rows: ${sheet.rows}, max columns: ${sheet.columns}`);
      // Rows are inserted, so the grid grows to hold them.
      sheet.rows = Math.max(sheet.rows, row + values.length);
      const cells = write(sheet, row, column, values, c.req.query("valueInputOption") === "RAW");
      const updates = {
        spreadsheetId: id,
        updatedRange: values.length && width ? extent(sheet, row, column, row + values.length - 1, column + width - 1) : extent(sheet, row, column, row, column),
        updatedRows: values.length,
        updatedColumns: width,
        updatedCells: cells,
      };
      return c.json({ spreadsheetId: id, ...(bottom >= 0 ? { tableRange: extent(sheet, at.r1, left, bottom, right) } : {}), updates });
    } catch (failed) {
      return invalid(c, failed);
    }
  });
}
