/** Excel (XLSX) + WKT import: preview (no DB writes) and transactional commit – port of `services/imports/excel.py`. */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ImportBatchDoc, SimulationAreaDoc } from "../../db/models.js";
import { findOne, ins, insMany, updMany, withTransaction } from "../../db/mongo.js";
import * as core from "../geometry/core.js";
import { Issue, type Geometry } from "../geometry/core.js";
import { type CellText, XlsxError, type XlsxWorkbook, columnIndexFromString, openWorkbook } from "./xlsxReader.js";

const WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Python `\s` / `str.isspace()` characters. */
const PY_SPACE = `[${WS}]`;

const WKT_PREFIX = new RegExp(
  `^${PY_SPACE}*(SRID=\\d+;${PY_SPACE}*)?(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)(?![\\p{L}\\p{N}_])`,
  "iu",
);
const SRID_RE = new RegExp(`^${PY_SPACE}*SRID=(\\d+);`, "iu");
const TOKEN_RE = /^[0-9a-f]{32}$/;
export const MAX_HEADER_SCAN = 10;

/** Raised for user-facing import errors (message is Hebrew). */
export class ImportError_ extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Python `str.strip()`. */
export function pyStrip(s: string): string {
  return s.replace(new RegExp(`^${PY_SPACE}+|${PY_SPACE}+$`, "gu"), "");
}

/** NFC + collapse whitespace (`" ".join(text.split())`). */
export function normalizeName(name: string | null | undefined): string {
  if (name === null || name === undefined) return "";
  const text = String(name).normalize("NFC");
  return text.split(new RegExp(`${PY_SPACE}+`, "u")).filter((p) => p !== "").join(" ");
}

export async function fileSha256(file: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1 << 20 })) h.update(chunk as Buffer);
  return h.digest("hex");
}

export function storedUploadPath(importsDir: string, token: string): string {
  if (!TOKEN_RE.test(token)) throw new ImportError_("invalid_token", "מזהה קובץ ייבוא לא תקין");
  const file = path.resolve(importsDir, `${token}.xlsx`);
  if (path.dirname(file) !== path.resolve(importsDir)) throw new ImportError_("invalid_token", "מזהה קובץ ייבוא לא תקין");
  if (!fs.existsSync(file)) throw new ImportError_("upload_not_found", "קובץ הייבוא לא נמצא. יש להעלות אותו מחדש");
  return file;
}

async function open(file: string): Promise<XlsxWorkbook> {
  try {
    return await openWorkbook(file);
  } catch (exc) {
    const msg = exc instanceof XlsxError ? exc.message : exc instanceof Error ? exc.message : String(exc);
    throw new ImportError_("unreadable_xlsx", `לא ניתן לקרוא את קובץ ה-Excel: ${msg}`);
  }
}

/** Python `len()` / slicing by code points. */
function cellPreview(value: CellText): string | null {
  if (value === null) return null;
  const cps = Array.from(value);
  return cps.length <= 120 ? value : cps.slice(0, 117).join("") + "...";
}

export interface SheetInfo {
  name: string;
  max_row: number | null;
  max_column: number | null;
  sample: (string | null)[][];
}

export async function listSheets(file: string): Promise<SheetInfo[]> {
  const wb = await open(file);
  return wb.worksheets.map((ws) => {
    const rows = ws
      .rows()
      .slice(0, 5)
      .map((row) => row.slice(0, 10).map(cellPreview));
    return { name: ws.title, max_row: ws.maxRow, max_column: ws.maxColumn, sample: rows };
  });
}

function colIndex(col: string): number {
  try {
    return columnIndexFromString(pyStrip(col).toUpperCase()) - 1;
  } catch {
    throw new ImportError_("invalid_column", `עמודה לא תקינה: ${col}`);
  }
}

export class RowResult {
  isBoundary = false;
  containment: string = "UNKNOWN";

  constructor(
    public sheet: string,
    /** 1-based Excel row number */
    public rowNumber: number,
    public name: string,
    public originalWkt: string,
    public parsed: core.ParsedGeometry,
    public issues: Issue[] = [],
  ) {}

  get validity(): string {
    return this.parsed.isValid ? "VALID" : "INVALID";
  }

  // Python attribute names
  get row_number(): number {
    return this.rowNumber;
  }
  get original_wkt(): string {
    return this.originalWkt;
  }
  get is_boundary(): boolean {
    return this.isBoundary;
  }
  all_issues() {
    return this.allIssues();
  }

  allIssues(): { code: string; severity: core.Severity; message: string }[] {
    return [...this.parsed.issues, ...this.issues].map((i) => i.toDict());
  }
}

export class PreviewResult {
  constructor(
    public sheet: string,
    public headerRows: number,
    public sourceCrs: string,
    public boundaryName: string,
    public rows: RowResult[],
    public boundary: core.BoundaryResult | null,
    public boundaryRow: RowResult | null,
    public fileIssues: Issue[],
    public fileSha256: string,
  ) {}

  get canCommit(): boolean {
    return this.boundary !== null && this.boundary.isValid && !this.fileIssues.some((i) => i.severity === "error");
  }

  // Python attribute names
  get can_commit(): boolean {
    return this.canCommit;
  }
  get header_rows(): number {
    return this.headerRows;
  }
  get source_crs(): string {
    return this.sourceCrs;
  }
  get boundary_name(): string {
    return this.boundaryName;
  }
  get boundary_row(): RowResult | null {
    return this.boundaryRow;
  }
  get file_issues(): Issue[] {
    return this.fileIssues;
  }
  get file_sha256(): string {
    return this.fileSha256;
  }
}

export function detectHeaderRows(rawRows: CellText[][], geomIdx: number): number {
  for (const [i, row] of rawRows.slice(0, MAX_HEADER_SCAN).entries()) {
    const value = geomIdx < row.length ? row[geomIdx] : null;
    if (value !== null && WKT_PREFIX.test(value)) return i;
  }
  return rawRows.length ? 1 : 0;
}

/** Identity of a geometry's exact coordinates and structure (shapely `wkb_hex` as a duplicate key). */
function geometryKey(g: Geometry): string {
  const f = new Float64Array(1);
  const hex = (v: number) => {
    f[0] = v;
    return Buffer.from(f.buffer).toString("hex");
  };
  const seq = (x: Geometry) => x.getCoordinates().map((c) => hex(c.x) + hex(c.y)).join("");
  const t = g.getGeometryType();
  if (t === "Point" || t === "LineString" || t === "LinearRing") return `${t}(${seq(g)})`;
  if (t === "Polygon") {
    const rings = [g.getExteriorRing()];
    for (let i = 0; i < g.getNumInteriorRing(); i++) rings.push(g.getInteriorRingN(i));
    return `${t}(${rings.map((r) => `(${seq(r)})`).join("")})`;
  }
  const parts: string[] = [];
  for (let i = 0; i < g.getNumGeometries(); i++) parts.push(geometryKey(g.getGeometryN(i)));
  return `${t}(${parts.join("")})`;
}

const pad2 = (v: number) => String(v).padStart(2, "0");

export interface PreviewOptions {
  sheet: string | null;
  nameColumn?: string;
  geometryColumn?: string;
  headerRows?: number | null;
  sourceCrs: string;
  boundaryName: string;
  maxVertices?: number;
  /** Python `session`: when true, the database is checked for an earlier import of the same file. */
  checkDuplicates?: boolean;
}

export async function previewImport(file: string, opts: PreviewOptions): Promise<PreviewResult> {
  const { sheet, sourceCrs, boundaryName } = opts;
  const maxVertices = opts.maxVertices ?? 200_000;
  try {
    core.resolveCrs(sourceCrs);
  } catch (exc) {
    if (exc instanceof core.CrsValidationError) throw new ImportError_("invalid_crs", exc.message);
    throw exc;
  }

  const nameIdx = colIndex(opts.nameColumn ?? "B");
  const geomIdx = colIndex(opts.geometryColumn ?? "C");
  const wb = await open(file);
  let ws;
  if (sheet === null || sheet === undefined) ws = wb.worksheets[0];
  else if (wb.sheetnames.includes(sheet)) ws = wb.get(sheet);
  else throw new ImportError_("sheet_not_found", `גיליון לא נמצא: ${sheet}`);
  if (!ws) throw new Error(sheet === null ? "list index out of range" : `'${sheet}' is not a worksheet`);
  let rawRows: CellText[][];
  try {
    rawRows = ws.rows();
  } catch (exc) {
    throw new ImportError_("unreadable_xlsx", `לא ניתן לקרוא את קובץ ה-Excel: ${(exc as Error).message}`);
  }
  const sheetName = ws.title;

  let headerRows = opts.headerRows ?? null;
  if (headerRows === null) headerRows = detectHeaderRows(rawRows, geomIdx);

  const sha = await fileSha256(file);
  const fileIssues: Issue[] = [];
  const rows: RowResult[] = [];
  for (const [offset, row] of rawRows.slice(headerRows).entries()) {
    const rowNumber = headerRows + offset + 1;
    const nameVal = nameIdx < row.length ? row[nameIdx] : null;
    const geomVal = geomIdx < row.length ? row[geomIdx] : null;
    if ((nameVal === null || pyStrip(nameVal) === "") && (geomVal === null || pyStrip(geomVal) === "")) {
      continue; // fully empty row
    }
    const wktText = geomVal === null ? "" : geomVal;
    // Strip an optional EWKT SRID prefix but report it; CRS comes from the user.
    const sridMatch = SRID_RE.exec(wktText);
    const rowIssues: Issue[] = [];
    let wktForParse = wktText;
    if (sridMatch) {
      const srid = `EPSG:${sridMatch[1]}`;
      wktForParse = wktText.slice(sridMatch[0].length);
      if (core.resolveCrs(srid) !== core.resolveCrs(sourceCrs)) {
        rowIssues.push(new Issue("srid_mismatch", "error", `ה-SRID בתא (${srid}) שונה מה-CRS שנבחר (${sourceCrs})`));
      }
    }
    const parsed = core.parseWkt(wktForParse, sourceCrs, maxVertices);
    let name = normalizeName(nameVal);
    if (!name) {
      rowIssues.push(new Issue("missing_name", "warning", "לשורה אין שם אובייקט"));
      name = `שורה ${rowNumber}`;
    }
    rows.push(new RowResult(sheetName, rowNumber, name, wktText, parsed, rowIssues));
  }

  if (rows.length === 0) fileIssues.push(new Issue("no_rows", "error", "לא נמצאו שורות נתונים בגיליון"));

  // Duplicate names / geometries inside the file.
  const seenNames = new Map<string, number>();
  const seenGeoms = new Map<string, number>();
  for (const r of rows) {
    if (seenNames.has(r.name)) {
      r.issues.push(new Issue("duplicate_name", "warning", `שם כפול – מופיע גם בשורה ${seenNames.get(r.name)}`));
    } else seenNames.set(r.name, r.rowNumber);
    if (r.parsed.normalized !== null) {
      const key = geometryKey(r.parsed.normalized);
      if (seenGeoms.has(key)) {
        r.issues.push(new Issue("duplicate_geometry", "warning", `גאומטריה זהה לשורה ${seenGeoms.get(key)}`));
      } else seenGeoms.set(key, r.rowNumber);
    }
  }

  // Duplicate import detection (same file content already imported).
  if (opts.checkDuplicates) {
    const prev = await findOne("import_batches", { file_sha256: sha });
    if (prev !== null) {
      const d = new Date(prev.created_at);
      const stamp =
        `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ` +
        `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
      fileIssues.push(
        new Issue(
          "duplicate_import",
          "warning",
          `קובץ זהה כבר יובא בעבר (אצוות ${prev._id.slice(0, 8)}, ${stamp}). ` + "אישור ייצור אזור סימולציה נוסף",
        ),
      );
    }
  }

  // Boundary detection.
  const target = normalizeName(boundaryName);
  const matches = rows.filter((r) => r.name === target);
  let boundary: core.BoundaryResult | null = null;
  let boundaryRow: RowResult | null = null;
  if (matches.length === 0) {
    fileIssues.push(new Issue("boundary_not_found", "error", `לא נמצאה שורת תיחום בשם "${target}"`));
  } else if (matches.length > 1) {
    fileIssues.push(
      new Issue(
        "boundary_ambiguous",
        "error",
        `נמצאו ${matches.length} שורות בשם "${target}" (שורות ` + matches.map((m) => String(m.rowNumber)).join(", ") + ")",
      ),
    );
  } else {
    boundaryRow = matches[0];
    boundaryRow.isBoundary = true;
    boundary = core.normalizeBoundary(boundaryRow.parsed);
  }

  // Containment of every other valid row.
  if (boundary !== null && boundary.isValid) {
    const labels: Record<string, string> = {
      TOUCHES_BOUNDARY: "נוגע בקו התיחום",
      PARTIALLY_OUTSIDE: "חורג חלקית מהתיחום",
      OUTSIDE: "נמצא מחוץ לתיחום",
    };
    for (const r of rows) {
      if (r.isBoundary || r.parsed.normalized === null || !r.parsed.isValid) continue;
      r.containment = core.classifyContainment(boundary.polygon!, r.parsed.normalized);
      if (r.containment !== "INSIDE") {
        r.issues.push(new Issue(`containment_${r.containment.toLowerCase()}`, "warning", labels[r.containment]));
      }
    }
  }

  return new PreviewResult(sheetName, headerRows, sourceCrs, target, rows, boundary, boundaryRow, fileIssues, sha);
}

export interface CommitOptions {
  fileName: string;
  mapping: Record<string, unknown>;
  coverageBufferM: number;
  areaName?: string | null;
  activate?: boolean;
}

/** `{ batch, area }` – also destructurable as `[batch, area]` like the Python tuple. */
export type CommitResult = [ImportBatchDoc, SimulationAreaDoc] & { batch: ImportBatchDoc; area: SimulationAreaDoc };

/** Persist a validated preview in a single transaction. */
export async function commitImport(
  preview: PreviewResult,
  opts: CommitOptions,
): Promise<CommitResult> {
  const activate = opts.activate ?? true;
  if (!preview.canCommit) {
    throw new ImportError_("cannot_commit", "לא ניתן לבצע ייבוא: תיחום אזור הסימולציה אינו תקין");
  }
  const b = preview.boundary!;
  const br = preview.boundaryRow!;
  const poly = b.polygon!;
  const coverage = core.metricBuffer(poly, opts.coverageBufferM);
  const rp = core.representativePoint(poly);

  const summary = {
    total_rows: preview.rows.length,
    valid: preview.rows.filter((r) => r.validity === "VALID").length,
    invalid: preview.rows.filter((r) => r.validity === "INVALID").length,
    containment: containmentCounts(preview.rows),
    file_issues: preview.fileIssues.map((i) => i.toDict()),
    boundary_issues: b.issues.map((i) => i.toDict()),
  };

  return withTransaction(async () => {
    const batch = await ins("import_batches", {
      file_name: opts.fileName,
      file_sha256: preview.fileSha256,
      worksheet: preview.sheet,
      mapping: opts.mapping,
      source_crs: preview.sourceCrs,
      report: summary,
    });

    if (activate) await updMany("simulation_areas", { is_active: true }, { is_active: false });

    const polyWkt = core.writeWkt(poly);
    const polyGeojson = core.toGeojson(poly);
    const area = await ins("simulation_areas", {
      name: opts.areaName || br.name,
      original_wkt: br.originalWkt,
      original_geometry_type: br.parsed.geometryType || "",
      source_crs: preview.sourceCrs,
      geometry_wkt: polyWkt,
      geometry_geojson: polyGeojson,
      bbox: core.bbox(poly),
      representative_point: [rp.getX(), rp.getY()],
      area_m2: core.geodesicAreaM2(poly),
      coverage_buffer_m: opts.coverageBufferM,
      coverage_wkt: core.writeWkt(coverage),
      validation_status: "VALID",
      validation_messages: b.issues.map((i) => i.toDict()),
      import_batch_id: batch._id,
      is_active: activate,
    });

    await insMany(
      "geo_features",
      preview.rows.map((r) => {
        const norm = r.parsed.isValid ? r.parsed.normalized : null;
        return {
          role: r.isBoundary ? "simulation_boundary" : "reference",
          label: r.name,
          geometry_type: r.isBoundary ? "Polygon" : r.parsed.geometryType || "Unknown",
          original_wkt: r.originalWkt,
          source_crs: preview.sourceCrs,
          geometry_wkt: r.isBoundary ? polyWkt : norm !== null ? core.writeWkt(norm) : null,
          geometry_geojson: r.isBoundary ? core.toGeojson(poly) : norm !== null ? core.toGeojson(norm) : null,
          validity: r.isBoundary || norm !== null ? "VALID" : "INVALID",
          validation_messages: r.allIssues(),
          containment: r.isBoundary ? "INSIDE" : r.containment,
          simulation_area_id: area._id,
          import_batch_id: batch._id,
          source_sheet: r.sheet,
          source_row: r.rowNumber,
          properties: { original_geometry_type: r.parsed.geometryType },
        };
      }),
    );
    return Object.assign([batch, area] as [ImportBatchDoc, SimulationAreaDoc], { batch, area });
  });
}

export function containmentCounts(rows: RowResult[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of rows) {
    if (r.isBoundary) continue;
    counts[r.containment] = (counts[r.containment] ?? 0) + 1;
  }
  return counts;
}
