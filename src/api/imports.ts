/** Excel import endpoints (template, upload, preview, commit) – the "imports" part of `api/routes.py`. */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";

import { dirs, getSettings } from "../config.js";
import { count } from "../db/mongo.js";
import { ApiError, h, parse } from "../http/errors.js";
import { log } from "../log.js";
import { autoAssignDataset } from "../services/datasets/registry.js";
import * as core from "../services/geometry/core.js";
import * as excel from "../services/imports/excel.js";
import { buildTemplate } from "../services/imports/template.js";
import { areaOut, ensureAreasUnlocked, getAreaOr404, q } from "./common.js";

export const router = Router();

// --- schemas (models/schemas.py) -------------------------------------------------

const ImportOptions = z.object({
  token: z.string().regex(/^[0-9a-f]{32}$/),
  sheet: z.string().nullish().default(null),
  name_column: z.string().regex(/^[A-Za-z]{1,3}$/).default("B"),
  geometry_column: z.string().regex(/^[A-Za-z]{1,3}$/).default("C"),
  header_rows: z.number().int().min(0).max(1000).nullish().default(null),
  source_crs: z.string(),
  crs_confirmed: z.boolean().default(false),
  boundary_name: z.string().nullish().default(null),
});
type ImportOptionsT = z.infer<typeof ImportOptions>;

const ImportCommit = ImportOptions.extend({
  area_name: z.string().nullish().default(null),
  coverage_buffer_m: z.number().min(0).max(50_000).nullish().default(null),
  activate: z.boolean().default(true),
});

// --- template ----------------------------------------------------------------------

router.get(
  "/imports/template",
  h(async (req, res) => {
    let boundary: core.Geometry | null = null;
    const areaId = q(req, "area_id");
    if (areaId) boundary = core.readWkt((await getAreaOr404(areaId)).geometry_wkt);
    const name = "דוגמה_ייבוא_אזור_סימולציה.xlsx";
    const body = await buildTemplate(boundary, { boundaryName: getSettings().defaultBoundaryName });
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="example.xlsx"; filename*=UTF-8''${pyQuote(name)}`);
    res.send(body);
  }),
);

/** Python `urllib.parse.quote(s)` (safe "/"). */
function pyQuote(s: string): string {
  return Array.from(Buffer.from(s, "utf8"))
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[A-Za-z0-9_.~\-/]/.test(c) ? c : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

// --- upload --------------------------------------------------------------------------

const UPLOAD_NAME = Symbol("uploadName");

function uploadMiddleware(req: Request, res: Response, next: NextFunction): void {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: getSettings().maxUploadBytes },
    defParamCharset: "utf8",
    fileFilter: (r, file, cb) => {
      if (file.fieldname === "file" && (r as any)[UPLOAD_NAME] === undefined) (r as any)[UPLOAD_NAME] = file.originalname;
      cb(null, true);
    },
  } as multer.Options).any();
  upload(req, res, (err?: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      const name = path.basename(((req as any)[UPLOAD_NAME] as string | undefined) || "upload.xlsx");
      if (!name.toLowerCase().endsWith(".xlsx")) return next(new ApiError(400, "not_xlsx", "יש להעלות קובץ XLSX בלבד"));
      return next(new ApiError(400, "file_too_large", "הקובץ גדול מהמותר"));
    }
    if (err instanceof multer.MulterError || (err as Error)?.message?.includes("Multipart")) {
      return next(new ApiError(422, "validation_error", "בקשה לא תקינה", String((err as Error).message)));
    }
    next(err);
  });
}

router.post(
  "/imports/upload",
  uploadMiddleware,
  h(async (req) => {
    const files = (req.files as Express.Multer.File[] | undefined) ?? [];
    const file = files.find((f) => f.fieldname === "file");
    if (!file) {
      throw new ApiError(422, "validation_error", "בקשה לא תקינה", [
        { loc: ["body", "file"], msg: "Field required", type: "missing" },
      ]);
    }
    const name = path.basename(file.originalname || "upload.xlsx");
    if (!name.toLowerCase().endsWith(".xlsx")) throw new ApiError(400, "not_xlsx", "יש להעלות קובץ XLSX בלבד");
    const importsDir = dirs.imports();
    fs.mkdirSync(importsDir, { recursive: true });
    const token = randomUUID().replaceAll("-", "");
    const dest = path.join(importsDir, `${token}.xlsx`);
    if (file.buffer.length > getSettings().maxUploadBytes) throw new ApiError(400, "file_too_large", "הקובץ גדול מהמותר");
    fs.writeFileSync(dest, file.buffer);
    fs.writeFileSync(path.join(importsDir, `${token}.name`), name, "utf8");
    let sheets;
    try {
      sheets = await excel.listSheets(dest);
    } catch (exc) {
      if (exc instanceof excel.ImportError_) {
        fs.rmSync(dest, { force: true });
        throw new ApiError(400, exc.code, exc.message);
      }
      throw exc;
    }
    return { token, file_name: name, file_sha256: await excel.fileSha256(dest), sheets };
  }),
);

// --- preview / commit -----------------------------------------------------------------

async function runPreview(opts: ImportOptionsT): Promise<[excel.PreviewResult, string]> {
  const settings = getSettings();
  if (!opts.crs_confirmed) {
    throw new ApiError(422, "crs_not_confirmed", "יש לאשר במפורש את מערכת הקואורדינטות של קובץ המקור");
  }
  try {
    const file = excel.storedUploadPath(dirs.imports(), opts.token);
    const p = await excel.previewImport(file, {
      sheet: opts.sheet ?? null,
      nameColumn: opts.name_column,
      geometryColumn: opts.geometry_column,
      headerRows: opts.header_rows ?? null,
      sourceCrs: opts.source_crs,
      boundaryName: opts.boundary_name || settings.defaultBoundaryName,
      maxVertices: settings.maxVerticesPerGeometry,
      checkDuplicates: true,
    });
    return [p, file];
  } catch (exc) {
    if (exc instanceof excel.ImportError_) throw new ApiError(400, exc.code, exc.message);
    throw exc;
  }
}

export function previewOut(p: excel.PreviewResult) {
  const rows = p.rows.map((r) => {
    const norm = r.parsed.normalized;
    return {
      sheet: r.sheet,
      row_number: r.rowNumber,
      name: r.name,
      original_wkt: r.originalWkt,
      geometry_type: r.parsed.geometryType,
      vertex_count: r.parsed.geometry !== null ? r.parsed.geometry.getNumPoints() : null,
      validity: r.validity,
      is_boundary: r.isBoundary,
      containment: r.containment,
      issues: r.allIssues(),
      geometry_geojson: norm !== null && r.parsed.isValid ? core.toGeojson(norm) : null,
    };
  });
  const summary = {
    total_rows: p.rows.length,
    valid: p.rows.filter((r) => r.validity === "VALID").length,
    invalid: p.rows.filter((r) => r.validity === "INVALID").length,
    containment: excel.containmentCounts(p.rows),
  };
  const b = p.boundary;
  return {
    sheet: p.sheet,
    header_rows: p.headerRows,
    source_crs: p.sourceCrs,
    boundary_name: p.boundaryName,
    can_commit: p.canCommit,
    file_issues: p.fileIssues.map((i) => i.toDict()),
    boundary_issues: b ? b.issues.map((i) => i.toDict()) : [],
    boundary_geojson: b && b.isValid ? core.toGeojson(b.polygon!) : null,
    boundary_converted_from_linestring: Boolean(b && b.convertedFromLinestring),
    summary,
    rows,
  };
}

router.post(
  "/imports/preview",
  h(async (req) => {
    const opts = parse(ImportOptions, req.body);
    const [p] = await runPreview(opts);
    return previewOut(p);
  }),
);

router.post(
  "/imports/commit",
  h(async (req) => {
    const opts = parse(ImportCommit, req.body);
    ensureAreasUnlocked(); // every import creates a new area
    const settings = getSettings();
    const [p, file] = await runPreview(opts);
    if (!p.canCommit) {
      const out = previewOut(p);
      throw new ApiError(409, "cannot_commit", "לא ניתן לבצע ייבוא: תיחום אזור הסימולציה אינו תקין", {
        file_issues: out.file_issues,
        boundary_issues: out.boundary_issues,
      });
    }
    const nameFile = path.join(dirs.imports(), `${opts.token}.name`);
    const fileName = fs.existsSync(nameFile) ? fs.readFileSync(nameFile, "utf8") : path.basename(file);
    const bufferM = opts.coverage_buffer_m ?? settings.coverageBufferM;
    const { batch, area } = await excel.commitImport(p, {
      fileName,
      mapping: {
        sheet: opts.sheet,
        name_column: opts.name_column,
        geometry_column: opts.geometry_column,
        header_rows: opts.header_rows,
        boundary_name: opts.boundary_name,
      },
      coverageBufferM: bufferM,
      areaName: opts.area_name,
      activate: opts.activate,
    });
    const ds = await autoAssignDataset(area);
    const featureCount = await count("geo_features", { import_batch_id: batch._id });
    log.info("import committed", { batch: batch._id, area: area._id, features: featureCount });
    return {
      import_batch_id: batch._id,
      simulation_area: areaOut(area),
      feature_count: featureCount,
      dataset_assigned: ds ? ds._id : null,
    };
  }),
);
