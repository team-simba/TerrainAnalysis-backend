/** Exercises, attempts and answers (M7); submission / grading (M8) – port of `api/exercises.py`. */
import { Router, type Request } from "express";
import { z } from "zod";
import type { AnswerDoc, AttemptDoc, ExerciseDoc, ExerciseVersionDoc, QuestionDoc } from "../db/models.js";
import { del, find, findOne, get, ins, upd, withTransaction } from "../db/mongo.js";
import { ApiError, h, parse } from "../http/errors.js";
import * as adminAuth from "../services/adminAuth.js";
import { createBackup } from "../services/backup.js";
import * as d from "../services/exercises/definitions.js";
import * as sub from "../services/grading/submission.js";
import { videoInfo } from "./examVideo.js";
import { ensureAdmin, isAdmin, q as qs, requireAdmin } from "./common.js";

export const router = Router();

type Dict = Record<string, any>;

// --- query / body helpers (FastAPI semantics) -----------------------------------------

const queryError = (name: string, msg: string, type: string) =>
  new ApiError(422, "validation_error", "בקשה לא תקינה", [{ loc: ["query", name], msg, type }]);

/** FastAPI `bool` query parameter. */
export function qBool(req: Request, name: string, dflt = false): boolean {
  const v = qs(req, name);
  if (v === undefined) return dflt;
  const l = v.toLowerCase();
  if (["true", "1", "yes", "on", "t", "y"].includes(l)) return true;
  if (["false", "0", "no", "off", "f", "n"].includes(l)) return false;
  throw queryError(name, "Input should be a valid boolean, unable to interpret input", "bool_parsing");
}

/** FastAPI `int | None` query parameter. */
export function qInt(req: Request, name: string): number | null {
  const v = qs(req, name);
  if (v === undefined) return null;
  if (!/^\s*[+-]?\d+\s*$/.test(v)) throw queryError(name, "Input should be a valid integer, unable to parse string as an integer", "int_parsing");
  return Number(v);
}

/** A required JSON body (FastAPI answers 422 when it is missing, even if every field has a default). */
export function body<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  if (req.body === undefined || req.body === null) {
    throw new ApiError(422, "validation_error", "בקשה לא תקינה", [{ loc: ["body"], msg: "Field required", type: "missing" }]);
  }
  return parse(schema, req.body);
}

const param = (req: Request, name: string): string => String(req.params[name]);

// --- helpers -----------------------------------------------------------------------

export const questionsOf = sub.questionsOf;

async function versionOf(exerciseId: string, version: number): Promise<ExerciseVersionDoc> {
  const v = await findOne("exercise_versions", { exercise_id: exerciseId, version });
  if (v === null) throw new ApiError(404, "version_not_found", "גרסת התרגיל לא נמצאה");
  return v;
}

function questionOut(q: QuestionDoc, includeGrading: boolean) {
  return {
    id: q._id, key: q.question_key, position: q.position, type: q.type, title: q.title, prompt: q.prompt,
    instructions: q.instructions, config: q.config, points: q.points,
    grading: includeGrading ? q.grading : null,
  };
}

export async function versionOut(v: ExerciseVersionDoc, includeGrading = false) {
  return {
    id: v._id, exercise_id: v.exercise_id, version: v.version, name: v.name, description: v.description,
    dataset_id: v.dataset_id ?? null, dataset_version: v.dataset_version ?? null,
    reference_feature_ids: v.reference_feature_ids ?? [], initial_camera: v.initial_camera ?? null,
    allow_measure: v.allow_measure !== false,
    questions: (await questionsOf(v._id)).map((q) => questionOut(q, includeGrading)),
    created_at: v.created_at,
  };
}

export async function exerciseOut(e: ExerciseDoc, admin = false) {
  const v = await versionOf(e._id, e.current_version);
  return {
    id: e._id, name: e.name, description: e.description, simulation_area_id: e.simulation_area_id,
    dataset_id: e.dataset_id ?? null, status: e.status, current_version: e.current_version,
    question_count: (await questionsOf(v._id)).length, results_policy: e.results_policy,
    results_released: e.results_released_at !== null && e.results_released_at !== undefined,
    intro_video: videoInfo(e),
    locked: e.access_password !== null && e.access_password !== undefined,
    access_password: admin ? ((e.access_password ?? {}).plain ?? null) : null,
    created_at: e.created_at, updated_at: e.updated_at,
  };
}

const answersOf = (attemptId: string) => find("answers", { attempt_id: attemptId });

function answerOut(a: AnswerDoc, q: QuestionDoc) {
  return {
    id: a._id, question_id: a.question_id, question_key: q.question_key, status: a.status,
    value: a.value, feature_ids: a.feature_ids, revision: a.revision, updated_at: a.updated_at,
  };
}

export async function attemptSummary(at: AttemptDoc) {
  const v = (await get("exercise_versions", at.exercise_version_id))!;
  const answers = await answersOf(at._id);
  return {
    id: at._id, exercise_id: at.exercise_id, exercise_version_id: at.exercise_version_id, version: v.version,
    participant_name: at.participant_name, participant_number: at.participant_number ?? "", status: at.status,
    answered: answers.filter((a) => a.value && Object.keys(a.value).length).length,
    confirmed: answers.filter((a) => a.status === "CONFIRMED").length,
    question_count: (await questionsOf(v._id)).length, started_at: at.started_at, updated_at: at.updated_at,
    submitted_at: at.submitted_at ?? null,
  };
}

async function attemptOut(at: AttemptDoc, resumed = false) {
  const v = (await get("exercise_versions", at.exercise_version_id))!;
  const qmap = new Map((await questionsOf(v._id)).map((q) => [q._id, q]));
  return {
    ...(await attemptSummary(at)),
    exercise_version: await versionOut(v),
    answers: (await answersOf(at._id)).map((a) => {
      const q = qmap.get(a.question_id);
      if (!q) throw new Error(`KeyError: '${a.question_id}'`);
      return answerOut(a, q);
    }),
    resumed,
  };
}

const definitionError = (exc: d.ExerciseError) => new ApiError(422, exc.code, exc.message, exc.details);

async function validated(ex: d.ExerciseIn) {
  try {
    return await d.validateDefinition(ex);
  } catch (exc) {
    if (exc instanceof d.ExerciseError) throw definitionError(exc);
    throw exc;
  }
}

// --- exercises -----------------------------------------------------------------------

router.get(
  "/exercises",
  h(async (req) => {
    const filter: Dict = { status: { $ne: "ARCHIVED" } };
    const status = qs(req, "status");
    const areaId = qs(req, "simulation_area_id");
    if (status) filter.status = { $ne: "ARCHIVED", $eq: status };
    else if (!isAdmin(req)) filter.status = "PUBLISHED"; // drafts are visible to the instructor only
    if (areaId) filter.simulation_area_id = areaId;
    const admin = isAdmin(req);
    const out = [];
    for (const e of await find("exercises", filter, { created_at: 1 })) out.push(await exerciseOut(e, admin));
    return out;
  }),
);

router.get(
  "/exercises/:exercise_id",
  h(async (req) => {
    const includeGrading = qBool(req, "include_grading");
    const version = qInt(req, "version");
    if (includeGrading) ensureAdmin(req);
    const e = await get("exercises", param(req, "exercise_id"));
    if (e === null) throw new ApiError(404, "exercise_not_found", "התרגיל לא נמצא");
    const v = await versionOf(e._id, version || e.current_version);
    return { ...(await exerciseOut(e, isAdmin(req))), version: await versionOut(v, includeGrading) };
  }),
);

router.post(
  "/exercises",
  requireAdmin,
  h(async (req, res) => {
    const ex = body(d.ExerciseIn, req);
    const area = await validated(ex);
    const [e, v] = await withTransaction(async () => {
      const e = await ins("exercises", {
        name: ex.name, description: ex.description, simulation_area_id: area._id,
        dataset_id: area.dataset_id ?? null, status: ex.status, current_version: 1, results_policy: ex.results_policy,
      });
      return [e, await d.createVersion(e, ex, area)] as const;
    });
    res.status(201);
    return { ...(await exerciseOut(e, true)), version: await versionOut(v, true) };
  }),
);

/** Publish a new immutable version. Existing attempts stay bound to their version. */
router.post(
  "/exercises/:exercise_id/versions",
  requireAdmin,
  h(async (req, res) => {
    const ex = body(d.ExerciseIn, req);
    const e = await get("exercises", param(req, "exercise_id"));
    if (e === null) throw new ApiError(404, "exercise_not_found", "התרגיל לא נמצא");
    if (ex.simulation_area_id !== e.simulation_area_id) {
      throw new ApiError(422, "area_change", "לא ניתן להעביר תרגיל לאזור סימולציה אחר");
    }
    const area = await validated(ex);
    const v = await withTransaction(async () => {
      await upd("exercises", e, {
        current_version: e.current_version + 1, name: ex.name, description: ex.description, status: ex.status,
        results_policy: ex.results_policy,
      });
      return d.createVersion(e, ex, area);
    });
    res.status(201);
    return { ...(await exerciseOut(e, true)), version: await versionOut(v, true) };
  }),
);

// --- attempts ------------------------------------------------------------------------

const AttemptCreate = z.object({
  exercise_id: z.string(),
  participant_name: z.string().min(1).max(255),
  participant_number: z.string().max(64).default(""),
  /** a locked exam's password */
  password: z.string().max(128).nullish().transform((v) => v ?? null),
});

/**
 * Start an exam – or, for a personal number that already has an open attempt, resume that one (200): one attempt per
 * personal number and exam, whatever name is typed. A submitted exam is not started again.
 */
router.post(
  "/attempts",
  h(async (req, res) => {
    const b = body(AttemptCreate, req);
    const e = await get("exercises", b.exercise_id);
    if (e === null || e.status === "ARCHIVED") throw new ApiError(404, "exercise_not_found", "התרגיל לא נמצא");
    if (e.status !== "PUBLISHED") throw new ApiError(409, "exercise_not_published", "התרגיל אינו פורסם");
    if (e.access_password !== null && e.access_password !== undefined) {
      if (!b.password) throw new ApiError(403, "exam_locked", "המבחן נעול – הזינו את סיסמת המבחן שקיבלתם מהמדריך");
      if (!adminAuth.verifySecret(e.access_password, b.password)) throw new ApiError(403, "wrong_exam_password", "סיסמת המבחן שגויה");
    }
    const number = b.participant_number.trim();
    if (number) {
      const mine = await find("attempts", { exercise_id: e._id, participant_number: number });
      const open = mine.find((a) => a.status === "IN_PROGRESS");
      if (open !== undefined) {
        res.status(200);
        return attemptOut(open, true);
      }
      if (mine.length) throw new ApiError(409, "already_submitted", "מבחן זה כבר הוגש עם המספר האישי הזה. לשאלות פנו למדריך.");
    }
    const v = await versionOf(e._id, e.current_version);
    const at = await ins("attempts", {
      exercise_id: e._id, exercise_version_id: v._id, participant_name: b.participant_name.trim(),
      participant_number: b.participant_number.trim(),
    });
    res.status(201);
    return attemptOut(at);
  }),
);

router.get(
  "/attempts",
  h(async (req) => {
    const filter: Dict = {};
    const exerciseId = qs(req, "exercise_id");
    const status = qs(req, "status");
    if (exerciseId) filter.exercise_id = exerciseId;
    if (status) filter.status = status;
    const out = [];
    for (const a of await find("attempts", filter, { updated_at: -1 })) out.push(await attemptSummary(a));
    return out;
  }),
);

async function attemptOr404(attemptId: string): Promise<AttemptDoc> {
  const at = await get("attempts", attemptId);
  if (at === null) throw new ApiError(404, "attempt_not_found", "הניסיון לא נמצא");
  return at;
}

router.get("/attempts/:attempt_id", h(async (req) => attemptOut(await attemptOr404(param(req, "attempt_id")))));

/**
 * Delete one trainee's attempt (instructor): its answers, results, grading and drawn answer objects.
 * A safety backup of the whole database is written first, so a mistake can be undone from the backups.
 */
router.delete(
  "/admin/attempts/:attempt_id",
  requireAdmin,
  h(async (req, res) => {
    const at = await attemptOr404(param(req, "attempt_id"));
    await createBackup("before-delete-attempt");
    await withTransaction(async () => {
      await del("answer_results", { attempt_id: at._id });
      await del("answers", { attempt_id: at._id });
      await del("attempt_gradings", { _id: at._id });
      const answers = (await find("geo_features", { role: "student_answer" }))
        .filter((f) => (f.properties ?? {}).attempt_id === at._id);
      answers.sort((a, b) => Number(a.parent_feature_id == null) - Number(b.parent_feature_id == null)); // line points first
      for (const f of answers) await del("geo_features", { _id: f._id });
      await del("attempts", { _id: at._id });
    });
    res.status(204).end();
  }),
);

const AnswerIn = z.object({
  value: z.record(z.string(), z.any()).default({}),
  status: z.enum(["DRAFT", "CONFIRMED"]).default("DRAFT"),
  expected_revision: z.number().int().nullish().transform((v) => v ?? null),
});

router.put(
  "/attempts/:attempt_id/answers/:question_id",
  h(async (req) => {
    const b = body(AnswerIn, req);
    const at = await attemptOr404(param(req, "attempt_id"));
    if (at.status !== "IN_PROGRESS") throw new ApiError(409, "attempt_closed", "הניסיון הוגש ואינו ניתן לעריכה");
    const q = await get("questions", param(req, "question_id"));
    if (q === null || q.exercise_version_id !== at.exercise_version_id) {
      throw new ApiError(404, "question_not_found", "השאלה אינה שייכת לגרסת התרגיל של ניסיון זה");
    }
    let featureIds: string[];
    try {
      featureIds = await d.validateAnswer(at, q, b.value, b.status === "CONFIRMED");
    } catch (exc) {
      if (exc instanceof d.ExerciseError) throw new ApiError(422, exc.code, exc.message);
      throw exc;
    }
    return withTransaction(async () => {
      let a = await findOne("answers", { attempt_id: at._id, question_id: q._id });
      if (a === null) {
        if (b.expected_revision !== null && b.expected_revision !== 0) {
          throw new ApiError(409, "revision_conflict", "התשובה עודכנה במקביל; יש לרענן");
        }
        a = await ins("answers", {
          attempt_id: at._id, question_id: q._id, status: b.status, value: b.value, feature_ids: featureIds, revision: 1,
        });
      } else {
        if (b.expected_revision !== null && b.expected_revision !== a.revision) {
          throw new ApiError(409, "revision_conflict", "התשובה עודכנה במקביל; יש לרענן");
        }
        await upd("answers", a, { value: b.value, status: b.status, feature_ids: featureIds, revision: a.revision + 1 });
      }
      await upd("attempts", at, { updated_at: new Date() });
      return answerOut(a, q);
    });
  }),
);

// --- submission & results (M8) ---------------------------------------------------------

const SubmitIn = z.object({
  /** Grade unconfirmed questions as UNANSWERED */
  allow_unconfirmed: z.boolean().default(false),
});

const ReviewIn = z.object({
  score: z.number().min(0),
  comment: z.string().max(5000).default(""),
  reviewer: z.string().min(1).max(255),
});

function subError(exc: sub.SubmissionError): ApiError {
  const status = ["already_submitted", "unconfirmed_answers", "not_submitted"].includes(exc.code) ? 409 : 422;
  return new ApiError(status, exc.code, exc.message, exc.details);
}

async function withSub<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (exc) {
    if (exc instanceof sub.SubmissionError) throw subError(exc);
    throw exc;
  }
}

export async function resultsVisible(at: AttemptDoc, admin: boolean): Promise<boolean> {
  const e = (await get("exercises", at.exercise_id))!;
  return admin || e.results_policy === "immediate" || (e.results_released_at !== null && e.results_released_at !== undefined);
}

async function resultsOut(at: AttemptDoc, visible = true) {
  const g = await get("attempt_gradings", at._id);
  if (g === null) throw new ApiError(409, "not_submitted", "הניסיון טרם הוגש");
  if (!visible) {
    return {
      attempt: await attemptSummary(at), results_visible: false, score: null, max_score: null,
      grading_status: "HIDDEN", engine_version: g.engine_version, graded_at: g.graded_at, dataset: {}, questions: [],
    };
  }
  const rows = new Map((await find("answer_results", { attempt_id: at._id })).map((r) => [r.question_id, r]));
  const out = [];
  for (const [pos, q] of (await questionsOf(at.exercise_version_id)).entries()) {
    const r = rows.get(q._id);
    if (!r) throw new Error(`KeyError: '${q._id}'`);
    const snapQ = g.snapshot.questions[q._id];
    const snapA = g.snapshot.answers[q._id] ?? null;
    out.push({
      question_id: q._id, key: q.question_key, position: pos, title: q.title, type: q.type,
      status: r.status, score: r.score, max_score: r.max_score, method: r.auto.method,
      message: r.auto.message ?? "", details: r.auto.details ?? {}, auto_status: r.auto.status,
      review: r.review ?? null, answer_status: snapA ? snapA.status : null,
      answer_value: snapA ? snapA.value : null,
      reference: { grading: snapQ.grading, resolved: snapQ.resolved },
    });
  }
  return {
    attempt: await attemptSummary(at), results_visible: true, score: g.score, max_score: g.max_score,
    grading_status: g.status, engine_version: g.engine_version, graded_at: g.graded_at,
    dataset: g.snapshot.dataset ?? {}, questions: out,
  };
}

router.post(
  "/attempts/:attempt_id/submit",
  h(async (req) => {
    const b = body(SubmitIn, req);
    const at = await attemptOr404(param(req, "attempt_id"));
    await withSub(() => sub.submit(at, b.allow_unconfirmed));
    return resultsOut(at, await resultsVisible(at, isAdmin(req)));
  }),
);

router.get(
  "/attempts/:attempt_id/results",
  h(async (req) => {
    const at = await attemptOr404(param(req, "attempt_id"));
    return resultsOut(at, await resultsVisible(at, isAdmin(req)));
  }),
);

router.post(
  "/attempts/:attempt_id/results/:question_id/review",
  requireAdmin,
  h(async (req) => {
    const b = body(ReviewIn, req);
    const at = await attemptOr404(param(req, "attempt_id"));
    await withSub(() => sub.review(at, param(req, "question_id"), b.score, b.comment, b.reviewer));
    return resultsOut(at);
  }),
);

/** Re-grade the immutable snapshot and report whether the stored results are reproduced exactly. */
router.post(
  "/attempts/:attempt_id/results/verify",
  h(async (req) => {
    const at = await attemptOr404(param(req, "attempt_id"));
    return withSub(() => sub.verify(at));
  }),
);
