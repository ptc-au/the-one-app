// Google Sheets: the person's own spreadsheets, through Sheets' API (v4).
// Every call goes through `env.FETCH` with the `google-account` Vault item. Nothing is kept, so it has no database.
import { defineApp, mutation, onHook, query, type Env } from "one";
import { account, driveId, googleJson, segment, type GoogleInit } from "../../../google-account/v8/server/google.ts";

const API = "https://sheets.googleapis.com/v4/";
const RANGE_HINT = "ranges are A1 notation, like Budget!A1:F20, Budget!A:C or Budget; google-sheets_spreadsheet lists the sheets";

export const app = defineApp({
  name: "google-sheets",
  title: "Google Sheets",
  subtitle: "Your Google Sheets",
  about: "Your AI reads your spreadsheets, adds rows, changes cells and makes new ones.",
  category: "Connectors",
  icon: "icon.png",
  requires: { "google-account": "to reach your spreadsheets" },
});

export const scopes = onHook({
  hook: "google-account.scopes",
  handler: () => ["https://www.googleapis.com/auth/spreadsheets"],
});

const spreadsheetId = {
  type: "string",
  description: "The spreadsheet's id, or its address, like https://docs.google.com/spreadsheets/d/1AbC.../edit. google-drive_files_list finds spreadsheets (q mimeType = 'application/vnd.google-apps.spreadsheet' and name contains '...')",
} as const;

const cellValue = { type: ["string", "number", "boolean", "null"] } as const;
const str = (description: string) => ({ type: "string", description });

const rowsSchema = (description: string) => ({ type: "array", items: { type: "array", items: cellValue }, description }) as const;
const ROWS =
  'each an array of values, like [["Date", "Amount"], ["2026-11-03", 42]]. Text is read as if typed (valueInputOption USER_ENTERED), so =SUM(A1:A3) is a formula and 3/11 a date';

type RawSheet = {
  readonly spreadsheetId: string;
  readonly spreadsheetUrl: string;
  readonly properties: { readonly title: string; readonly timeZone?: string };
  readonly sheets?: readonly {
    readonly properties: {
      readonly sheetId: number;
      readonly title: string;
      readonly gridProperties?: { readonly rowCount?: number; readonly columnCount?: number };
    };
  }[];
};

const sheetsApi = <T>(env: Env<"FETCH">, acct: string | undefined, method: string, path: string, init?: GoogleInit) =>
  googleJson<T>(env, "Google Sheets", acct, method, API + path, init);

const sheetId = (given: string) => driveId(given, "spreadsheetId", "spreadsheet");
const sheetPath = (given: string) => `spreadsheets/${segment(sheetId(given))}`;
const noSpreadsheet = (given: string) =>
  `No spreadsheet ${sheetId(given)}: give its id or its address (docs.google.com/spreadsheets/d/...). google-drive_files_list finds spreadsheets.`;
const quoted = (title: string) => `'${title.replaceAll("'", "''")}'`;

async function resolveRange(env: Env<"FETCH">, acct: string | undefined, given: string, range: string | undefined): Promise<string> {
  if (range) return range;
  const sheet = await sheetsApi<RawSheet>(env, acct, "GET", sheetPath(given), {
    query: { fields: "sheets.properties.title" },
    missing: noSpreadsheet(given),
  });
  return quoted(sheet.sheets?.[0]?.properties.title ?? "Sheet1");
}

export const spreadsheet = query({
  description:
    "A spreadsheet's title, address, time zone and sheets (tabs), each with its size (Sheets' spreadsheets.get, trimmed): {id, title, url, timeZone, sheets: [{title, id, rows, columns}]}. Sheet titles are what ranges start with.",
  args: { type: "object", properties: { account, spreadsheetId }, required: ["spreadsheetId"] },
  returns: {
    type: "object",
    properties: {
      id: str("The spreadsheet's id"),
      title: { type: "string" },
      url: str("Its address"),
      timeZone: str("An IANA time zone"),
      sheets: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: str("What ranges start with"),
            id: { type: "integer" },
            rows: { type: ["integer", "null"] },
            columns: { type: ["integer", "null"] },
          },
          required: ["title", "id", "rows", "columns"],
        },
      },
    },
    required: ["id", "title", "url", "timeZone", "sheets"],
  },
  async handler(args, env: Env<"FETCH">) {
    const sheet = await sheetsApi<RawSheet>(env, args.account, "GET", sheetPath(args.spreadsheetId), {
      query: { fields: "spreadsheetId,spreadsheetUrl,properties(title,timeZone,locale),sheets.properties(sheetId,title,index,gridProperties)" },
      missing: noSpreadsheet(args.spreadsheetId),
    });
    return {
      id: sheet.spreadsheetId,
      title: sheet.properties.title,
      url: sheet.spreadsheetUrl,
      timeZone: sheet.properties.timeZone ?? "",
      sheets: (sheet.sheets ?? []).map(({ properties: p }) => ({
        title: p.title,
        id: p.sheetId,
        rows: p.gridProperties?.rowCount ?? null,
        columns: p.gridProperties?.columnCount ?? null,
      })),
    };
  },
});

export const read = query({
  description:
    "The values in a range (Sheets' values.get): {range, values}, values a row per array, with the range they came from. Read a smaller range for less.",
  args: {
    type: "object",
    properties: {
      account,
      spreadsheetId,
      range: { type: "string", description: "A1 notation, like Budget!A1:F20, Budget!A:C or Budget. The whole first sheet if left out" },
      valueRenderOption: {
        type: "string",
        enum: ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"],
        description: "FORMATTED_VALUE: as shown, the default. UNFORMATTED_VALUE: numbers unformatted. FORMULA: formulas, like =SUM(B2:B9)",
      },
    },
    required: ["spreadsheetId"],
  },
  returns: {
    type: "object",
    properties: {
      range: str("The range they came from, in A1 notation"),
      values: { type: "array", items: { type: "array", items: cellValue }, description: "A row per array, as valueRenderOption asked" },
    },
    required: ["range", "values"],
  },
  async handler(args, env: Env<"FETCH">) {
    const range = await resolveRange(env, args.account, args.spreadsheetId, args.range);
    const found = await sheetsApi<{ range: string; values?: unknown[][] }>(
      env,
      args.account,
      "GET",
      `${sheetPath(args.spreadsheetId)}/values/${segment(range)}`,
      {
        query: { valueRenderOption: args.valueRenderOption ?? "FORMATTED_VALUE" },
        missing: noSpreadsheet(args.spreadsheetId),
        hint: RANGE_HINT,
      },
    );
    return { range: found.range, values: found.values ?? [] };
  },
});

export const append = mutation({
  description:
    "Adds rows after the table in a range, or the first sheet (Sheets' values.append), and says where they went. This changes the person's spreadsheet: do it only when they asked.",
  args: {
    type: "object",
    properties: {
      account,
      spreadsheetId,
      range: { type: "string", description: "The table's range or sheet, like Expenses or Expenses!A:E. The first sheet if left out" },
      values: rowsSchema(`Rows, ${ROWS}`),
    },
    required: ["spreadsheetId", "values"],
  },
  returns: {
    type: "object",
    properties: { updatedRange: str("Where they went, in A1 notation"), updatedRows: { type: "integer" } },
    required: ["updatedRange", "updatedRows"],
  },
  async handler(args, env: Env<"FETCH">) {
    const range = await resolveRange(env, args.account, args.spreadsheetId, args.range);
    const appended = await sheetsApi<{ updates?: { updatedRange?: string; updatedRows?: number } }>(
      env,
      args.account,
      "POST",
      `${sheetPath(args.spreadsheetId)}/values/${segment(range)}:append`,
      {
        query: { valueInputOption: "USER_ENTERED", insertDataOption: "INSERT_ROWS" },
        json: { values: args.values },
        missing: noSpreadsheet(args.spreadsheetId),
        hint: RANGE_HINT,
      },
    );
    return {
      updatedRange: appended.updates?.updatedRange ?? "",
      updatedRows: appended.updates?.updatedRows ?? args.values.length,
    };
  },
});

export const update = mutation({
  description: "Writes rows over a range, from its top-left cell, replacing what was there (Sheets' values.update). Do it only when the person asked.",
  idempotent: true,
  args: {
    type: "object",
    properties: {
      account,
      spreadsheetId,
      range: { type: "string", description: "Where to write, in A1 notation, like Budget!B2 or Budget!B2:D5" },
      values: rowsSchema(`Rows, ${ROWS}`),
    },
    required: ["spreadsheetId", "range", "values"],
  },
  returns: {
    type: "object",
    properties: { updatedRange: str("The cells written, in A1 notation"), updatedCells: { type: "integer" } },
    required: ["updatedRange", "updatedCells"],
  },
  async handler(args, env: Env<"FETCH">) {
    const updated = await sheetsApi<{ updatedRange?: string; updatedCells?: number }>(
      env,
      args.account,
      "PUT",
      `${sheetPath(args.spreadsheetId)}/values/${segment(args.range)}`,
      {
        query: { valueInputOption: "USER_ENTERED" },
        json: { values: args.values },
        missing: noSpreadsheet(args.spreadsheetId),
        hint: RANGE_HINT,
      },
    );
    return { updatedRange: updated.updatedRange ?? "", updatedCells: updated.updatedCells ?? 0 };
  },
});

export const create = mutation({
  description: "Makes a spreadsheet in the person's Drive (in My Drive, Sheets' spreadsheets.create), with sheets and first rows if given. Gives {id, title, url}.",
  args: {
    type: "object",
    properties: {
      account,
      title: { type: "string", description: "Its title, like Budget 2026" },
      sheets: { type: "array", items: { type: "string" }, description: 'Its sheets\' (tabs\') titles, like ["Income", "Expenses"]. One, Sheet1, if left out' },
      values: rowsSchema(`Rows to put in the first sheet, from A1: rows, ${ROWS}`),
    },
    required: ["title"],
  },
  returns: {
    type: "object",
    properties: { id: str("The spreadsheet's id"), title: { type: "string" }, url: str("Its address") },
    required: ["id", "title", "url"],
  },
  async handler(args, env: Env<"FETCH">) {
    const tabs = (args.sheets ?? []).map((title) => ({ properties: { title } }));
    const body = tabs.length > 0 ? { properties: { title: args.title }, sheets: tabs } : { properties: { title: args.title } };
    const sheet = await sheetsApi<RawSheet>(env, args.account, "POST", "spreadsheets", { json: body });
    if (args.values && args.values.length > 0) {
      const first = `${quoted(sheet.sheets?.[0]?.properties.title ?? "Sheet1")}!A1`;
      await sheetsApi(env, args.account, "PUT", `${sheetPath(sheet.spreadsheetId)}/values/${segment(first)}`, {
        query: { valueInputOption: "USER_ENTERED" },
        json: { values: args.values },
      });
    }
    return { id: sheet.spreadsheetId, title: sheet.properties.title, url: sheet.spreadsheetUrl };
  },
});
