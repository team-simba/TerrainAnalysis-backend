/**
 * Excel reading details the import depends on (values as openpyxl gives them, Python text formatting).
 * Expected values were produced with Python 3 / openpyxl 3.1.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { expect, test } from "vitest";

import { detectHeaderRows, listSheets, normalizeName, previewImport, pyStrip } from "../../src/services/imports/excel.js";
import { buildFixtureWorkbook, fixed6 } from "../../src/services/imports/fixtures.js";
import { openWorkbook, pyFloatRepr } from "../../src/services/imports/xlsxReader.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ta-xlsx-"));

test("python float repr", () => {
  const xs = [1.0, 0.1, 1e16, 1234567890123456.0, 1.5e-5, 0.0001, 1e22, -2.5, 123456789.125, 1e-7, -0.0];
  expect(xs.map(pyFloatRepr)).toEqual([
    "1.0", "0.1", "1e+16", "1234567890123456.0", "1.5e-05", "0.0001", "1e+22", "-2.5", "123456789.125", "1e-07", "-0.0",
  ]);
});

test("python fixed 6 decimals (half to even on exact ties)", () => {
  expect([0.0078125, -0.0078125, 0.0234375, 1.0000005, -1e-9, 2.5e-7].map(fixed6)).toEqual([
    "0.007812", "-0.007812", "0.023438", "1.000001", "-0.000000", "0.000000",
  ]);
});

test("names: NFC and python whitespace", () => {
  expect(normalizeName("  a 　b\x1c﻿ c ")).toBe("a b ﻿ c");
  expect(normalizeName(null)).toBe("");
  expect(pyStrip(" x\u0085")).toBe("x");
});

test("header rows: first row whose geometry cell looks like WKT", () => {
  expect(detectHeaderRows([["a", "b", "geom"], [null, "x", " srid=4326;point(1 1)"]], 2)).toBe(1);
  expect(detectHeaderRows([[null, "x", "POINT(1 1)"]], 2)).toBe(0);
  expect(detectHeaderRows([[null, "x", "POINTS"], [null]], 2)).toBe(1); // no WKT found: one header row
  expect(detectHeaderRows([], 2)).toBe(0);
});

test("cell values as openpyxl reads them", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("s");
  ws.addRow(["h", "name", "geom"]);
  ws.addRow([1, 12, "  POINT(1 1)  "]);
  ws.addRow([2, 0.1, "POINT(2 2)"]);
  ws.addRow([3, true, "POINT(3 3)"]);
  ws.addRow([4, new Date(Date.UTC(2024, 4, 6, 7, 8, 9)), "POINT(4 4)"]);
  ws.addRow([5, { formula: "1+1", result: 2 }, "POINT(5 5)"]);
  ws.addRow([6, { richText: [{ text: "ri", font: { bold: true } }, { text: "ch" }] }, "POINT(6 6)"]);
  ws.addRow([7, "merged", "POINT(7 7)"]);
  ws.mergeCells("B8:C8");
  ws.addRow([]);
  ws.addRow([9, "  a \n b  ", null]);
  const file = path.join(tmp(), "v.xlsx");
  await wb.xlsx.writeFile(file);
  const rows = (await openWorkbook(file)).worksheets[0].rows();
  expect(rows.map((r) => r[1])).toEqual([
    "name", "12", "0.1", "True", "2024-05-06 07:08:09", "2", "rich", "merged", null, "  a \n b  ",
  ]);
  expect(rows[1][2]).toBe("  POINT(1 1)  ");
  expect(rows[7][2]).toBeNull(); // merged cells are not expanded
  expect(rows[1][0]).toBe("1");
});

test("fixture workbook: sheets, sample and preview of every row", async () => {
  const file = await buildFixtureWorkbook(path.join(tmp(), "f.xlsx"));
  const sheets = await listSheets(file);
  expect(sheets.map((s) => [s.name, s.max_row, s.max_column])).toEqual([
    ["אובייקטים", 16, 3],
    ["README", 2, 1],
  ]);
  const p = await previewImport(file, { sheet: null, sourceCrs: "EPSG:4326", boundaryName: "  תיחום  גדול לדוגמא " });
  expect(p.boundaryName).toBe("תיחום גדול לדוגמא");
  expect(p.canCommit).toBe(true);
  expect(p.rows.map((r) => r.rowNumber)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const missing = p.rows.find((r) => r.name === "גאומטריה חסרה")!;
  expect(missing.originalWkt).toBe("");
  expect(missing.allIssues().map((i) => i.code)).toEqual(["empty_wkt"]);
});

test("unreadable workbook", async () => {
  const file = path.join(tmp(), "bad.xlsx");
  fs.writeFileSync(file, "not a zip");
  await expect(listSheets(file)).rejects.toMatchObject({
    code: "unreadable_xlsx",
    message: "לא ניתן לקרוא את קובץ ה-Excel: File is not a zip file",
  });
});

test("sheet and column errors", async () => {
  const file = await buildFixtureWorkbook(path.join(tmp(), "f.xlsx"));
  const base = { sourceCrs: "EPSG:4326", boundaryName: "x" };
  await expect(previewImport(file, { ...base, sheet: "nope" })).rejects.toMatchObject({ code: "sheet_not_found" });
  await expect(previewImport(file, { ...base, sheet: null, nameColumn: "AAAA" })).rejects.toMatchObject({
    code: "invalid_column",
    message: "עמודה לא תקינה: AAAA",
  });
  await expect(previewImport(file, { ...base, sheet: null, sourceCrs: "EPSG:999999" })).rejects.toMatchObject({
    code: "invalid_crs",
  });
});
