/**
 * SYNTHETIC fixture workbook for automated tests and the DEMO environment – port of `services/imports/fixtures.py`.
 *
 * Coordinates are deliberately placed near 0°E 0°N (open ocean, "Null Island")
 * so that the fixture can never be mistaken for a real simulation area.
 */
import fs from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";

export const DEMO_FIXTURE_CRS = "EPSG:4326";
export const BOUNDARY_NAME = "תיחום גדול לדוגמא";

// closed LINESTRING (first == last), counter-clockwise, ~6.6 km × 5.5 km
export const BOUNDARY_COORDS: [number, number][] = [
  [0.01, 0.01], [0.04, 0.008], [0.07, 0.012], [0.072, 0.035],
  [0.068, 0.06], [0.04, 0.062], [0.012, 0.058], [0.008, 0.032], [0.01, 0.01],
];

/** Python `f"{x:.6f}"` (round half to even on exact ties, "-0.000000" for negative zero). */
export function fixed6(x: number): string {
  const neg = x < 0 || Object.is(x, -0);
  const a = Math.abs(x);
  let s: string;
  // an exact tie at the 7th decimal is k/128 with k odd: Python rounds it to even, JS away from zero
  const scaled = a * 128;
  if (Number.isInteger(scaled) && scaled % 2 === 1 && a < 2 ** 30) {
    const fl = Math.floor(a * 1e6); // a * 1e6 = fl + 0.5 exactly
    const digits = String(fl % 2 === 0 ? fl : fl + 1).padStart(7, "0");
    s = `${digits.slice(0, -6)}.${digits.slice(-6)}`;
  } else s = a.toFixed(6);
  return neg ? `-${s}` : s;
}

function ls(coords: [number, number][]): string {
  return coords.map(([x, y]) => `${fixed6(x)} ${fixed6(y)}`).join(", ");
}

function circle(cx: number, cy: number, r: number, n: number): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    pts.push([cx + r * Math.cos((2 * Math.PI * i) / n), cy + r * Math.sin((2 * Math.PI * i) / n)]);
  }
  return [...pts, pts[0]];
}

export type FixtureRow = [string | null, string | null];

export function fixtureRows(): FixtureRow[] {
  const longPoly = circle(0.045, 0.04, 0.006, 720);
  return [
    [BOUNDARY_NAME, `LINESTRING(${ls(BOUNDARY_COORDS)})`],
    ["נקודת תצפית צפונית", "POINT(0.030000 0.050000)"],
    ["נקודת תצפית דרומית", "POINT(0.050000 0.020000)"],
    ["מעיין", "POINT(0.025000 0.030000)"],
    ["ציר תנועה ראשי", "LINESTRING(0.015000 0.015000, 0.025000 0.025000, 0.040000 0.030000, 0.060000 0.045000)"],
    ["ערוץ נחל", "LINESTRING(0.020000 0.055000, 0.030000 0.040000, 0.035000 0.025000, 0.045000 0.015000)"],
    ["חורשה", "POLYGON((0.020000 0.020000, 0.030000 0.020000, 0.030000 0.028000, 0.020000 0.028000, 0.020000 0.020000))"],
    ["פוליגון ארוך (720 קודקודים)", `POLYGON((${ls(longPoly)}))`],
    [
      "שטח עם חור",
      "POLYGON((0.050000 0.025000, 0.065000 0.025000, 0.065000 0.035000, 0.050000 0.035000, 0.050000 0.025000)," +
        "(0.055000 0.028000, 0.060000 0.028000, 0.060000 0.032000, 0.055000 0.032000, 0.055000 0.028000))",
    ],
    ["נקודה מחוץ לתיחום", "POINT(0.200000 0.200000)"],
    ["קו חוצה תיחום", "LINESTRING(0.060000 0.050000, 0.090000 0.050000)"],
    ["נקודה על קו התיחום", "POINT(0.010000 0.010000)"],
    ["WKT שגוי", "POLYGON((0.020000 0.020000, 0.030000"],
    ["פוליגון חותך את עצמו", "POLYGON((0.030 0.030, 0.040 0.040, 0.040 0.030, 0.030 0.040, 0.030 0.030))"],
    ["גאומטריה חסרה", null],
  ];
}

/** Write the workbook (sheet `sheetTitle`: "#", name, WKT; plus a README sheet) and return its path. */
export async function buildFixtureWorkbook(
  file: string,
  rows: FixtureRow[] | null = null,
  sheetTitle = "אובייקטים",
): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetTitle);
  ws.addRow(["#", "שם אובייקט", "גאומטריה (WKT)"]);
  (rows ?? fixtureRows()).forEach(([name, wkt], i) => ws.addRow([i + 1, name, wkt]));
  const info = wb.addWorksheet("README");
  info.addRow(["SYNTHETIC TEST FIXTURE – NOT REAL GEOGRAPHIC DATA"]);
  info.addRow(["קובץ בדיקה סינתטי – אינו מייצג שטח אמיתי"]);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await wb.xlsx.writeFile(file);
  return file;
}
