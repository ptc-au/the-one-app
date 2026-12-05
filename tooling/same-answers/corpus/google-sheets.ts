// Google Sheets' corpus, against the emulated Google a local network has (`tooling/network google`), which has no
// spreadsheets: a journey that makes a spreadsheet as the owner, reads it, appends rows and changes cells, and the
// errors for spreadsheets and ranges that aren't there or aren't theirs, then calls made from every tool's schema.
import { Builder, from, fromSchemas, sentence, shares, skip } from "../lib/generate.ts";

export const users = ["owner", "alice", "bob"];

export function generate(b: Builder, tools: any[], weights: Record<string, number>) {
  const sheets: unknown[] = ["sheet_missing"];
  const id = (step: number) => from(step, "structuredContent.id");

  const budget = b.add("owner", "google-sheets_create", {
    title: "Budget 2026",
    sheets: ["Income", "Expenses"],
    values: [["Date", "Amount"], ["2026-12-01", 4200], ["2026-12-15", "=B2/2"], ["note", null], ["yes", true]],
  });
  const bare = b.add("owner", "google-sheets_create", { title: "Bare" });
  const plain = b.add("owner", "google-sheets_create", { title: "One tab with rows", values: [["a", "b"], [1, 2]] });
  b.add("owner", "google-sheets_create", { title: "Empty rows", values: [] });
  b.add("owner", "google-sheets_create", { title: "" });
  b.add("owner", "google-sheets_create", {});
  b.add("owner", "google-sheets_create", { title: "Bad rows", values: "not rows" });
  b.add("owner", "google-sheets_create", { title: "Wrong account", account: "nobody@example.com" });
  sheets.push(id(budget), id(bare), id(plain));

  // Reading.
  b.add("owner", "google-sheets_spreadsheet", { spreadsheetId: id(budget) });
  b.add("owner", "google-sheets_spreadsheet", { spreadsheetId: id(bare) });
  b.add("owner", "google-sheets_spreadsheet", { spreadsheetId: from(budget, "structuredContent.url") });
  b.add("owner", "google-sheets_spreadsheet", { spreadsheetId: "sheet_missing" });
  b.add("owner", "google-sheets_spreadsheet", { spreadsheetId: "" });
  b.add("owner", "google-sheets_spreadsheet", {});
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget) });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Income!A1:B3" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Income!A:A", valueRenderOption: "FORMULA" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Income", valueRenderOption: "UNFORMATTED_VALUE" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Expenses" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(plain), range: "Sheet1!A1:Z100", valueRenderOption: "FORMATTED_VALUE" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(bare) });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Nothing!A1" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "not a range" });
  b.add("owner", "google-sheets_read", { spreadsheetId: "sheet_missing" });
  b.add("owner", "google-sheets_read", {});

  // Writing.
  b.add("owner", "google-sheets_append", { spreadsheetId: id(budget), range: "Expenses", values: [["2026-12-03", 120], ["2026-12-04", 35.5]] });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(budget), range: "Expenses!A:B", values: [["2026-12-05", "=SUM(B2:B3)"]] });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(plain), values: [[3, 4]] });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(bare), values: [["first", "row"]] });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(budget), values: [] });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(budget), range: "Nothing", values: [[1]] });
  b.add("owner", "google-sheets_append", { spreadsheetId: "sheet_missing", values: [[1]] });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(budget) });
  b.add("owner", "google-sheets_append", { spreadsheetId: id(budget), values: [1, 2] });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Expenses" });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), range: "Income!B2", values: [[4300]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), range: "Income!A1:B2", values: [["When", "How much"], ["2026-12-02", 1]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(plain), range: "Sheet1!A5", values: [["far", "away"], ["x", "y"]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), range: "Income!A1", values: [[null]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), range: "Nothing!A1", values: [[1]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), range: "not a range", values: [[1]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: "sheet_missing", range: "A1", values: [[1]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), values: [[1]] });
  b.add("owner", "google-sheets_update", { spreadsheetId: id(budget), range: "A1" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(budget), range: "Income", valueRenderOption: "FORMULA" });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(plain), range: "Sheet1" });
  b.add("owner", "google-sheets_spreadsheet", { spreadsheetId: id(budget) });

  // Others.
  const aliceSheet = b.add("alice", "google-sheets_create", { title: "Alice's tally", values: [["who", "count"], ["alice", 1]] });
  sheets.push(id(aliceSheet));
  b.add("alice", "google-sheets_read", { spreadsheetId: id(aliceSheet) });
  b.add("alice", "google-sheets_append", { spreadsheetId: id(aliceSheet), values: [["bob", 2]] });
  b.add("alice", "google-sheets_read", { spreadsheetId: id(budget) });
  b.add("alice", "google-sheets_append", { spreadsheetId: id(budget), range: "Expenses", values: [["alice", 1]] });
  b.add("alice", "google-sheets_update", { spreadsheetId: id(budget), range: "Income!A1", values: [["alice"]] });
  b.add("alice", "google-sheets_spreadsheet", { spreadsheetId: id(budget) });
  b.add("bob", "google-sheets_read", { spreadsheetId: id(aliceSheet) });
  b.add("owner", "google-sheets_read", { spreadsheetId: id(aliceSheet) });

  const counts = shares(weights, tools.map((tool) => tool.name), 50, 4);
  const cell = () => b.pick<unknown>([sentence(b, 1), b.int(0, 500), b.chance(0.5), null, "=1+1"]);
  fromSchemas(b, tools, counts, users, (_tool, name) => {
    if (name === "spreadsheetId") return b.chance(0.2) ? "sheet_missing" : b.pick(sheets);
    if (name === "account") return b.chance(0.85) ? skip : b.pick(["owner@example.com", "alice@example.com", "nobody@example.com"]);
    if (name === "range") return b.chance(0.3) ? skip : b.pick(["Income!A1:B3", "Expenses", "Sheet1!A1:B2", "Nothing!A1"]);
    if (name === "values") return Array.from({ length: b.int(1, 3) }, () => Array.from({ length: b.int(1, 3) }, cell));
    if (name === "title") return sentence(b, 2);
    if (name === "sheets") return [sentence(b, 1)];
    if (name === "valueRenderOption") return b.pick(["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"]);
    return undefined;
  });
  return b.corpus();
}
