/**
 * Instructor (admin) mode: local password, exam management, results, reference answers and grading trials
 * (port of `api/instructor.py`; paths under `/admin`).
 */
import fs from "node:fs";
import path from "node:path";
import { Router, type Request } from "express";
import { z } from "zod";
import { dirs, getSettings } from "../config.js";
import type { ExerciseDoc } from "../db/models.js";
import { find, findOne, get, ins, upd, withTransaction } from "../db/mongo.js";
import { ApiError, h } from "../http/errors.js";
import * as adminAuth from "../services/adminAuth.js";
import * as adminDelete from "../services/adminDelete.js";
import * as bnd from "../services/geometry/boundary.js";
import { readWkt, toGeojson, writeWkt } from "../services/geometry/core.js";
import * as ge from "../services/grading/engine.js";
import * as sub from "../services/grading/submission.js";
import * as excel from "../services/imports/excel.js";
import { Context } from "../services/measurement/engine.js";
import { adminToken, featureOut, getAreaOr404, isAdmin, requireAdmin } from "./common.js";
import { body, exerciseOut } from "./exercises.js";

export const router = Router();

const authError = (exc: adminAuth.AuthError) => new ApiError(exc.status, exc.code, exc.message);

async function withAuth<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (exc) {
    if (exc instanceof adminAuth.AuthError) throw authError(exc);
    throw exc;
  }
}

// --- password ---------------------------------------------------------------------------

const PasswordIn = z.object({ password: z.string().min(1).max(256) });
const ChangePasswordIn = z.object({ current: z.string().min(1).max(256), new: z.string().min(1).max(256) });

router.get("/admin/auth/status", h(async (req) => ({ configured: await adminAuth.isConfigured(), authenticated: isAdmin(req) })));

router.post(
  "/admin/auth/setup",
  h(async (req) => {
    const b = body(PasswordIn, req);
    return { token: await withAuth(() => adminAuth.setup(b.password)) };
  }),
);

router.post(
  "/admin/auth/login",
  h(async (req) => {
    const b = body(PasswordIn, req);
    return { token: await withAuth(() => adminAuth.login(b.password)) };
  }),
);

router.post(
  "/admin/auth/logout",
  h(async (req) => {
    adminAuth.logout(adminToken(req));
    return { ok: true };
  }),
);

router.post(
  "/admin/auth/change",
  requireAdmin,
  h(async (req) => {
    const b = body(ChangePasswordIn, req);
    await withAuth(() => adminAuth.change(b.current, b.new));
    return { ok: true, token: await withAuth(() => adminAuth.login(b.new)) };
  }),
);

// --- exam management ----------------------------------------------------------------------

const ExercisePatch = z.object({
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).nullish(),
  results_policy: z.enum(["immediate", "after_release"]).nullish(),
  results_released: z.boolean().nullish(),
  /** lock the exam with a password (trainees need it to start / resume); "" removes the lock */
  access_password: z.string().max(128).nullish(),
});

async function exerciseOr404(exerciseId: string): Promise<ExerciseDoc> {
  const e = await get("exercises", exerciseId);
  if (e === null) throw new ApiError(404, "exercise_not_found", "המבחן לא נמצא");
  return e;
}

/** Status / results policy / release – no new version (questions are unchanged). */
router.patch(
  "/admin/exercises/:exercise_id",
  requireAdmin,
  h(async (req) => {
    const b = body(ExercisePatch, req);
    const e = await exerciseOr404(String(req.params.exercise_id));
    const changes: Partial<ExerciseDoc> = {};
    if (b.status != null) changes.status = b.status;
    if (b.results_policy != null) changes.results_policy = b.results_policy;
    if (b.results_released != null) changes.results_released_at = b.results_released ? new Date() : null;
    if (b.access_password != null) {
      const pw = b.access_password.trim();
      if (pw && Array.from(pw).length < 4) throw new ApiError(422, "weak_exam_password", "סיסמת המבחן חייבת לכלול לפחות 4 תווים");
      changes.access_password = pw ? { ...adminAuth.hashSecret(pw), plain: pw } : null;
    }
    await upd("exercises", e, changes);
    return exerciseOut(e, true);
  }),
);

router.get(
  "/admin/attempts",
  requireAdmin,
  h(async (req) => {
    const exerciseId = typeof req.query.exercise_id === "string" ? req.query.exercise_id : undefined;
    const out = [];
    for (const at of await find("attempts", exerciseId ? { exercise_id: exerciseId } : {}, { started_at: -1 })) {
      const v = (await get("exercise_versions", at.exercise_version_id))!;
      const g = await get("attempt_gradings", at._id);
      out.push({
        id: at._id, exercise_id: at.exercise_id, version: v.version, participant_name: at.participant_name,
        participant_number: at.participant_number ?? "", status: at.status, started_at: at.started_at,
        submitted_at: at.submitted_at ?? null, score: g ? g.score : null, max_score: g ? g.max_score : null,
        grading_status: g ? g.status : null,
      });
    }
    return out;
  }),
);

// --- reference answers from Excel ------------------------------------------------------------

const RowsIn = z.object({
  token: z.string().regex(/^[0-9a-f]{32}$/),
  sheet: z.string().nullish().transform((v) => v ?? null),
  name_column: z.string().regex(/^[A-Za-z]{1,3}$/).default("B"),
  geometry_column: z.string().regex(/^[A-Za-z]{1,3}$/).default("C"),
  header_rows: z.number().int().min(0).max(1000).nullish().transform((v) => v ?? null),
  source_crs: z.string(),
  crs_confirmed: z.boolean().default(false),
});
type RowsInT = z.infer<typeof RowsIn>;

async function readRows(b: RowsInT): Promise<excel.PreviewResult> {
  if (!b.crs_confirmed) throw new ApiError(422, "crs_not_confirmed", "יש לאשר את מערכת הקואורדינטות של הקובץ");
  const file = path.join(dirs.imports(), `${b.token}.xlsx`);
  if (!fs.existsSync(file)) throw new ApiError(404, "upload_not_found", "הקובץ שהועלה לא נמצא – יש להעלות שוב");
  try {
    // No boundary row is expected in a reference-answer file: rows are only parsed and validated.
    return await excel.previewImport(file, {
      sheet: b.sheet, nameColumn: b.name_column, geometryColumn: b.geometry_column, headerRows: b.header_rows,
      sourceCrs: b.source_crs, boundaryName: "\u0000", maxVertices: getSettings().maxVerticesPerGeometry,
    });
  } catch (exc) {
    if (exc instanceof excel.ImportError_) throw new ApiError(422, exc.code, exc.message);
    throw exc;
  }
}

/** Parse an uploaded workbook into validated geometries to pick a question's reference answer from. */
router.post(
  "/admin/references/rows",
  requireAdmin,
  h(async (req) => {
    const p = await readRows(body(RowsIn, req));
    return p.rows.map((r) => {
      const g = r.parsed.isValid ? r.parsed.normalized : null;
      return {
        row_number: r.rowNumber, name: r.name, original_wkt: r.originalWkt,
        geometry_type: g ? g.getGeometryType() : (r.parsed.geometryType ?? null),
        wkt: g ? writeWkt(g) : null, geojson: g ? toGeojson(g) : null,
        validity: r.validity, issues: r.allIssues(),
      };
    });
  }),
);

/**
 * Add the rows of a workbook to an existing area as reference objects (e.g. lines / points used by exam questions).
 * Invalid rows are kept and flagged, never repaired.
 */
router.post(
  "/admin/areas/:area_id/features/import",
  requireAdmin,
  h(async (req) => {
    const b = body(RowsIn, req);
    const area = await getAreaOr404(String(req.params.area_id));
    const p = await readRows(b);
    const nameFile = path.join(dirs.imports(), `${b.token}.name`);
    const fileName = fs.existsSync(nameFile) ? fs.readFileSync(nameFile, "utf-8") : `${b.token}.xlsx`;
    const containments = await Promise.all(p.rows.map((r) => {
      const g = r.parsed.isValid ? r.parsed.normalized : null;
      return g ? bnd.containment(area._id, g) : Promise.resolve("UNKNOWN");
    }));
    const created = await withTransaction(async () => {
      const batch = await ins("import_batches", {
        file_name: fileName, file_sha256: p.fileSha256, worksheet: p.sheet,
        mapping: { name_column: b.name_column, geometry_column: b.geometry_column, target_area_id: area._id },
        source_crs: b.source_crs, report: { rows: p.rows.length },
      });
      const out = [];
      for (const [i, r] of p.rows.entries()) {
        const g = r.parsed.isValid ? r.parsed.normalized : null;
        out.push(await ins("geo_features", {
          role: "reference", label: r.name || `שורה ${r.rowNumber}`, geometry_type: r.parsed.geometryType ?? "",
          original_wkt: r.originalWkt, source_crs: b.source_crs,
          geometry_wkt: g ? writeWkt(g) : null, geometry_geojson: g ? toGeojson(g) : null,
          validity: r.validity, validation_messages: r.allIssues() as any,
          containment: containments[i],
          simulation_area_id: area._id, dataset_id: area.dataset_id ?? null, import_batch_id: batch._id,
          source_sheet: p.sheet, source_row: r.rowNumber, properties: {},
        }));
      }
      return out;
    });
    return created.map(featureOut);
  }),
);

// --- grading trials (closeness tuning) -----------------------------------------------------------

const dict = z.record(z.string(), z.any());

const TrialQuestion = z.object({
  type: z.string(),
  config: dict.default({}),
  grading: dict,
  points: z.number().min(0).default(1.0),
});

const PreviewIn = TrialQuestion.extend({
  /** Trial answer geometry in EPSG:4326 */
  answer_wkt: z.string(),
});

const resolvedFor = (qtype: string, grading: Record<string, any>) =>
  sub.resolve({ type: qtype, grading }, async () => new Context(null, null));

function definitionCheck(qtype: string, grading: Record<string, any>, config: Record<string, any>): void {
  try {
    ge.validateDefinition(qtype, grading, config);
  } catch (exc) {
    if (exc instanceof ge.GradingDefinitionError) throw new ApiError(422, "invalid_grading", `הגדרת הבדיקה אינה תקינה: ${exc.message}`);
    throw exc;
  }
}

/** Grade a trial geometry against the (unsaved) definition – used to tune closeness thresholds. */
router.post(
  "/admin/grading/preview",
  requireAdmin,
  h(async (req) => {
    const b = body(PreviewIn, req);
    definitionCheck(b.type, b.grading, b.config);
    let wkt: string;
    try {
      wkt = writeWkt(readWkt(b.answer_wkt));
    } catch {
      throw new ApiError(422, "invalid_geometry", "גאומטריית הניסיון אינה תקינה");
    }
    const q = { type: b.type, config: b.config, grading: b.grading, points: b.points, resolved: await resolvedFor(b.type, b.grading) };
    const answer = { status: "CONFIRMED", value: { feature_id: "trial" }, geometries: { trial: wkt } };
    return ge.grade(q, answer).toDict();
  }),
);

const TrialIn = z.object({
  question_key: z.string(),
  grading: dict,
  points: z.number().min(0).nullish().transform((v) => v ?? null),
});

/**
 * How every submitted answer to this question WOULD score with the given definition.
 * Read-only: stored results are never changed (grades come from the immutable snapshot).
 */
router.post(
  "/admin/exercises/:exercise_id/trial",
  requireAdmin,
  h(async (req) => {
    const b = body(TrialIn, req);
    const exerciseId = String(req.params.exercise_id);
    await exerciseOr404(exerciseId);
    const rows = [];
    for (const at of await find("attempts", { exercise_id: exerciseId, status: "SUBMITTED" })) {
      const g = await get("attempt_gradings", at._id);
      if (g === null) continue;
      for (const [qid, sq] of Object.entries(g.snapshot.questions as Record<string, any>)) {
        if ((sq.key ?? null) !== b.question_key) continue;
        definitionCheck(sq.type, b.grading, sq.config ?? {});
        const q = { ...sq, grading: b.grading, points: b.points !== null ? b.points : sq.points,
          resolved: await resolvedFor(sq.type, b.grading) };
        const answer = g.snapshot.answers[qid] ?? null;
        const r = ge.grade(q, answer).toDict();
        const stored = await findOne("answer_results", { attempt_id: at._id, question_id: qid });
        const geoms: Record<string, any> = (answer ?? {}).geometries || {};
        const first = Object.values(geoms);
        rows.push({
          attempt_id: at._id, participant_name: at.participant_name,
          participant_number: at.participant_number ?? "", trial: r,
          stored_score: stored ? stored.score : null,
          answer_wkt: first.length ? first[0] : null,
        });
      }
    }
    return { question_key: b.question_key, rows };
  }),
);

// --- deleting areas and maps ----------------------------------------------------------------------

async function withDel<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (exc) {
    if (exc instanceof adminDelete.DeleteError) throw new ApiError(exc.status, exc.code, exc.message);
    throw exc;
  }
}

const p = (req: Request, name: string) => String(req.params[name]);

/** What deleting this area would remove (objects, exams, submissions). */
router.get("/admin/areas/:area_id/impact", requireAdmin, h((req) => withDel(() => adminDelete.areaImpact(p(req, "area_id")))));

/** Delete an area with its objects, exams and submissions (a safety backup is taken first). */
router.delete("/admin/areas/:area_id", requireAdmin, h((req) => withDel(() => adminDelete.deleteArea(p(req, "area_id")))));

router.get("/admin/datasets/:dataset_id/impact", requireAdmin,
  h((req) => withDel(() => adminDelete.datasetImpact(p(req, "dataset_id")))));

/** Remove a terrain dataset (map): areas keep their objects but lose terrain/imagery; files are moved aside. */
router.delete("/admin/datasets/:dataset_id", requireAdmin,
  h((req) => withDel(() => adminDelete.deleteDataset(p(req, "dataset_id")))));
