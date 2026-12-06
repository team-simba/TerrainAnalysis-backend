/**
 * Downloadable example workbook showing the expected import format – port of `services/imports/template.py`.
 *
 * When an area is given, the example uses that area's own boundary (so importing it lands exactly on the
 * same terrain/imagery) plus a few clearly-labelled sample objects generated inside it. Without an area a
 * generic example is produced. Sample objects are illustrative only and are named "(דוגמה)".
 *
 * Layout (sheet "אובייקטים", imported with the defaults – B = name, C = WKT, one header row):
 * A "#" · B name · C WKT · D type · E explanation. Columns A, D and E are reading aids and are ignored by the
 * importer. Sheet "הסבר" explains the format in a topic / explanation / example table.
 */
import ExcelJS from "exceljs";

import { type Geometry, bbox, lineString, point, polygon, representativePoint } from "../geometry/core.js";
import { fixed6 } from "./fixtures.js";

export const DEFAULT_BOUNDARY_NAME = "תיחום גדול לדוגמא";

export const GENERIC_BOUNDARY: Geometry = polygon([[35.05, 32.64], [35.13, 32.64], [35.13, 32.7], [35.05, 32.7]]);

export const SHEET_OBJECTS = "אובייקטים";
export const SHEET_HELP = "הסבר";
const EMPTY_ROWS = 15;
const HEADERS = ["#", "שם האובייקט", "גאומטריה (WKT)", "סוג", "הסבר"];

const TYPE_LABEL: Record<string, string> = { POINT: "נקודה", LINESTRING: "קו", POLYGON: "פוליגון (שטח)" };

const ACCENT = "FF3F6212";
const fill = (rgb: string): ExcelJS.Fill => ({ type: "pattern", pattern: "solid", fgColor: { argb: `FF${rgb}` } });
const HEAD_FILL = fill("DDE7C7");
const BOUNDARY_FILL = fill("FFF4CC");
const SECTION_FILL = fill("EEF3E2");
const THIN: Partial<ExcelJS.Border> = { style: "thin", color: { argb: "FFB7C4A1" } };
const BORDER: Partial<ExcelJS.Borders> = { left: THIN, right: THIN, top: THIN, bottom: THIN };
const WRAP_TOP: Partial<ExcelJS.Alignment> = { wrapText: true, vertical: "top" };
const LTR_TOP: Partial<ExcelJS.Alignment> = { wrapText: true, vertical: "top", horizontal: "left", readingOrder: "ltr" };

const fmt = (x: number, y: number) => `${fixed6(x)} ${fixed6(y)}`;
const join = (coords: number[][]) => coords.map(([x, y]) => fmt(x, y)).join(", ");
const coordsOf = (g: Geometry) => g.getCoordinates().map((c) => [c.x, c.y]);

/** Closed LINESTRING of the exterior ring (the format of the original boundary rows). */
function boundaryWkt(poly: Geometry): string {
  return `LINESTRING(${join(coordsOf(poly.getExteriorRing()))})`;
}

/** Coordinates rounded like `wkt.loads(wkt.dumps(g, rounding_precision=6))`. */
const r6 = (v: number) => Number(fixed6(v));

/** Point / line / polygon examples strictly inside the boundary (after 6-decimal rounding). */
export function sampleObjects(boundary: Geometry): [string, string][] {
  const c = representativePoint(boundary);
  const cx = c.getX();
  const cy = c.getY();
  const [minx, miny, maxx, maxy] = bbox(boundary);
  let s = 0.08 * Math.min(maxx - minx, maxy - miny);
  for (let k = 0; k < 12; k++) {
    const pt = [[cx, cy]];
    const line = [[cx - s, cy - 0.5 * s], [cx - 0.3 * s, cy - 0.9 * s], [cx + 0.6 * s, cy - 0.6 * s]];
    const ring = [[cx - 0.8 * s, cy + 0.3 * s], [cx - 0.2 * s, cy + 0.2 * s], [cx - 0.1 * s, cy + 0.8 * s], [cx - 0.7 * s, cy + 0.9 * s]];
    const round = (cs: number[][]) => cs.map(([x, y]) => [r6(x), r6(y)]);
    const p0 = round(pt);
    const l0 = round(line);
    const g0 = round([...ring, ring[0]]);
    const geoms = [point(p0[0][0], p0[0][1]), lineString(l0), polygon(g0)];
    if (geoms.every((g) => boundary.contains(g))) {
      return [
        ["נקודת תצפית (דוגמה)", `POINT(${fmt(p0[0][0], p0[0][1])})`],
        ["ציר תנועה (דוגמה)", `LINESTRING(${join(l0)})`],
        ["שטח (דוגמה)", `POLYGON((${join(coordsOf(geoms[2].getExteriorRing()))}))`],
      ];
    }
    s /= 2;
  }
  return [["נקודת תצפית (דוגמה)", `POINT(${fmt(cx, cy)})`]];
}

function rowExplanation(kind: string, boundaryName: string): string {
  if (kind === "BOUNDARY") {
    return (
      `שורת התיחום – מגדירה את גבולות אזור הסימולציה. חובה שורה אחת בשם "${boundaryName}". ` +
      "קו סגור: הנקודה האחרונה זהה לראשונה."
    );
  }
  return (
    {
      POINT: "נקודה: POINT(אורך רוחב) – קואורדינטה אחת.",
      LINESTRING: "קו / ציר: LINESTRING(אורך רוחב, אורך רוחב, …) – לפחות שתי נקודות, מופרדות בפסיקים.",
      POLYGON: "שטח סגור: POLYGON((…)) – סוגריים כפולים, והנקודה האחרונה חוזרת על הראשונה.",
    } as Record<string, string>
  )[kind] ?? "";
}

/** Rows of the help sheet: a plain string is a section title, a tuple is (topic, explanation, example). */
function helpRows(boundaryName: string, fromArea: boolean): (string | [string, string, string])[] {
  return [
    "מה זה הקובץ",
    ["מטרה", 'קובץ דוגמה במבנה שהמערכת יודעת לייבא. מחליפים את שורות הדוגמה בנתונים שלכם ומייבאים ' +
      'דרך "ייבוא נתונים" בסרגל העליון.', ""],
    ["התיחום בקובץ", fromArea
      ? "זהו התיחום של האזור הפתוח במערכת – ייבוא הקובץ נוחת בדיוק על אותו שטח."
      : "תיחום לדוגמה בלבד – החליפו אותו בתיחום האזור שלכם.", ""],
    ['שורות "(דוגמה)"', "להמחשה בלבד – מחקו או החליפו אותן.", ""],
    `גיליון "${SHEET_OBJECTS}" – העמודות`,
    ["עמודה A – #", "מספור שורות לנוחות. לא נקרא בייבוא.", "1, 2, 3…"],
    ["עמודה B – שם האובייקט", "שם חופשי, עברית נתמכת. מוצג במפה וברשימת האובייקטים.", "נקודת תצפית צפונית"],
    ["עמודה C – גאומטריה (WKT)", "המיקום והצורה בפורמט WKT (ראו סוגים למטה). זו העמודה היחידה שקובעת מיקום.",
      "POINT(35.12 32.68)"],
    ["עמודות D–E – סוג, הסבר", "עזר לקריאה בלבד – לא נקראות בייבוא, אפשר להשאיר ריקות.", ""],
    ["שורה 1", "שורת כותרת. המערכת מזהה אותה אוטומטית ומדלגת עליה.", ""],
    ["שורות ריקות", "מדולגות. אפשר להוסיף כמה שורות שרוצים.", ""],
    "שורת התיחום (חובה)",
    ["שם", `שורה אחת שהשם שלה בדיוק "${boundaryName}" (אפשר לבחור שם אחר באשף הייבוא).`, boundaryName],
    ["צורה", "POLYGON תקין, או LINESTRING סגור – הנקודה האחרונה זהה לראשונה, והקו לא חותך את עצמו.",
      "LINESTRING(35.05 32.64, 35.13 32.64, 35.13 32.70, 35.05 32.64)"],
    ["קו פתוח", "לא נסגר אוטומטית – הייבוא ייחסם עד שתתקנו את הקובץ.", ""],
    "סוגי גאומטריה (עמודה C)",
    ["נקודה", "POINT(אורך רוחב)", "POINT(35.12 32.68)"],
    ["קו / ציר", "LINESTRING(נקודה, נקודה, …) – לפחות שתי נקודות.",
      "LINESTRING(35.10 32.66, 35.11 32.65, 35.09 32.65)"],
    ["שטח (פוליגון)", "POLYGON((נקודה, נקודה, …, נקודה ראשונה)) – סוגריים כפולים, טבעת סגורה.",
      "POLYGON((35.06 32.68, 35.07 32.68, 35.07 32.69, 35.06 32.68))"],
    ["ריבוי", "MULTIPOINT / MULTILINESTRING / MULTIPOLYGON נתמכים גם הם.",
      "MULTIPOINT((35.1 32.6), (35.2 32.7))"],
    "קואורדינטות",
    ["סדר", "קודם אורך (מזרח, ~35) ואז רוחב (צפון, ~32), מופרדים ברווח. בין נקודות – פסיק.", "35.12 32.68"],
    ["מערכת", "בדוגמה: WGS84 (EPSG:4326) במעלות עשרוניות. המערכת לא מנחשת – בוחרים ומאשרים באשף.", "EPSG:4326"],
    ["רשת ישראל", "אפשר גם ITM (EPSG:2039) במטרים – בוחרים אותה באשף.", "POINT(200000 700000)"],
    "שלבי הייבוא",
    ["1", "שמרו את הקובץ (xlsx).", ""],
    ["2", '"ייבוא נתונים" בסרגל העליון ← בחירת הקובץ.', ""],
    ["3", "בדקו גיליון ועמודות (ברירת מחדל: B = שם, C = גאומטריה), בחרו ואשרו מערכת קואורדינטות.", ""],
    ["4", '"בדיקה ותצוגה מקדימה" – רואים כל שורה: תקינה / לא תקינה / מחוץ לתיחום.', ""],
    ["5", '"אישור וייבוא" – האזור והאובייקטים מוצגים על המפה.', ""],
    "חשוב לדעת",
    ["שורות לא תקינות", "נשמרות ומסומנות כלא תקינות – לא נמחקות ולא מתוקנות אוטומטית.", ""],
    ["מחוץ לתיחום", "אובייקט מחוץ לתיחום (או חוצה אותו) נשמר ומסומן.", ""],
  ];
}

function writeObjectsSheet(ws: ExcelJS.Worksheet, rows: [string, string][], boundaryName: string): void {
  ws.views = [{ state: "frozen", xSplit: 1, ySplit: 1, topLeftCell: "B2", rightToLeft: true }];
  const head = ws.addRow(HEADERS);
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: ACCENT } };
    cell.fill = HEAD_FILL;
    cell.border = BORDER;
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
  head.height = 24;
  rows.forEach(([name, wktText], k) => {
    const i = k + 1;
    const kind = i === 1 ? "BOUNDARY" : wktText.split("(")[0].trim().toUpperCase();
    const typeLabel = kind === "BOUNDARY" ? "תיחום (חובה)" : (TYPE_LABEL[kind] ?? kind);
    ws.addRow([i, name, wktText, typeLabel, rowExplanation(kind, boundaryName)]);
  });
  for (let n = rows.length + 1; n < rows.length + 1 + EMPTY_ROWS; n++) ws.addRow([n, null, null, null, null]);
  const maxRow = ws.rowCount;
  for (let r = 2; r <= maxRow; r++) {
    const row = ws.getRow(r);
    for (let c = 1; c <= 5; c++) {
      const cell = row.getCell(c);
      cell.border = BORDER;
      cell.alignment = WRAP_TOP;
    }
    row.getCell(1).alignment = { horizontal: "center", vertical: "top" };
    row.getCell(1).font = { color: { argb: "FF808080" } };
    row.getCell(3).alignment = LTR_TOP;
    row.getCell(3).font = { name: "Consolas", size: 10 };
    row.getCell(5).font = { color: { argb: "FF555555" }, size: 10 };
  }
  for (let c = 1; c <= 5; c++) ws.getRow(2).getCell(c).fill = BOUNDARY_FILL;
  ws.getCell("B2").font = { bold: true };
  [5, 30, 70, 16, 60].forEach((w, i) => (ws.getColumn(i + 1).width = w));
  ws.autoFilter = `A1:E${maxRow}`;
}

function writeHelpSheet(ws: ExcelJS.Worksheet, boundaryName: string, fromArea: boolean): void {
  ws.views = [{ rightToLeft: true }];
  ws.addRow(["הוראות לקובץ הייבוא"]);
  ws.mergeCells("A1:C1");
  ws.getCell("A1").font = { bold: true, size: 15, color: { argb: ACCENT } };
  ws.getRow(1).height = 28;
  const head = ws.addRow(["נושא", "הסבר", "דוגמה"]);
  head.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: ACCENT } };
    cell.fill = HEAD_FILL;
    cell.border = BORDER;
    cell.alignment = { horizontal: "center", vertical: "middle" };
  });
  for (const item of helpRows(boundaryName, fromArea)) {
    if (typeof item === "string") {
      const row = ws.addRow([item]);
      const r = row.number;
      ws.mergeCells(r, 1, r, 3);
      ws.getCell(r, 1).font = { bold: true, size: 12 };
      ws.getCell(r, 1).fill = SECTION_FILL;
      row.height = 22;
      continue;
    }
    const row = ws.addRow(item.map((v) => (v === "" ? null : v)));
    for (let c = 1; c <= 3; c++) {
      const cell = row.getCell(c);
      cell.border = BORDER;
      cell.alignment = WRAP_TOP;
    }
    row.getCell(1).font = { bold: true };
    row.getCell(3).alignment = LTR_TOP;
    row.getCell(3).font = { name: "Consolas", size: 10 };
  }
  ws.getColumn(1).width = 26;
  ws.getColumn(2).width = 80;
  ws.getColumn(3).width = 55;
}

export async function buildTemplate(
  boundary: Geometry | null = null,
  { boundaryName = DEFAULT_BOUNDARY_NAME }: { boundaryName?: string } = {},
): Promise<Buffer> {
  const fromArea = boundary !== null && boundary.getGeometryType() === "Polygon" && !boundary.isEmpty();
  const poly = fromArea ? boundary! : GENERIC_BOUNDARY;
  const rows: [string, string][] = [[boundaryName, boundaryWkt(poly)], ...sampleObjects(poly)];

  const wb = new ExcelJS.Workbook();
  writeObjectsSheet(wb.addWorksheet(SHEET_OBJECTS), rows, boundaryName);
  writeHelpSheet(wb.addWorksheet(SHEET_HELP), boundaryName, fromArea);
  wb.views = [{ x: 0, y: 0, width: 10000, height: 20000, firstSheet: 0, activeTab: 0, visibility: "visible" }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}
