/**
 * Submission: immutable snapshot → grading → stored results; manual review; reproducibility check
 * (port of `services/grading/submission.py`).
 */
import type { AnswerResultDoc, AttemptDoc, AttemptGradingDoc, ExerciseDoc, QuestionDoc } from "../../db/models.js";
import { find, findOne, get, ins, upd, withTransaction } from "../../db/mongo.js";
import { pyIsoUtc } from "../backup.js";
import { getHandle } from "../datasets/registry.js";
import { factory, point, readWkt, writeWkt } from "../geometry/core.js";
import * as me from "../measurement/engine.js";
import * as ge from "./engine.js";

type Dict = Record<string, any>;

export class SubmissionError extends Error {
  constructor(
    public code: string,
    message: string,
    public details: unknown = null,
  ) {
    super(message);
  }
}

export async function questionsOf(versionId: string): Promise<QuestionDoc[]> {
  return find("questions", { exercise_version_id: versionId }, { position: 1 });
}

async function featureWkt(fid: unknown): Promise<string | null> {
  if (typeof fid !== "string" || !fid) return null;
  const f = await get("geo_features", fid);
  return f !== null ? (f.geometry_wkt ?? null) : null;
}

/** Several reference features as one geometry (points → MULTIPOINT, lines → MULTILINESTRING, polygons → union). */
async function combinedWkt(fids: unknown[]): Promise<string | null> {
  const wkts: (string | null)[] = [];
  for (const fid of fids) wkts.push(await featureWkt(fid));
  if (!wkts.length || wkts.some((w) => w === null)) return null;
  const geoms = wkts.map((w) => readWkt(w!));
  if (geoms.every((g) => g.getGeometryType() === "Point" || g.getGeometryType() === "MultiPoint")) {
    return writeWkt(factory.createMultiPoint(geoms.flatMap(ge.pointsOf)));
  }
  return writeWkt(ge.combine(geoms));
}

async function measureCtx(exercise: ExerciseDoc): Promise<me.Context> {
  const area = await get("simulation_areas", exercise.simulation_area_id);
  if (area === null || !area.dataset_id) return new me.Context(null, null);
  const ds = await get("datasets", area.dataset_id);
  return new me.Context(ds, ds ? await getHandle(ds, "elevation") : null);
}

async function referenceMeasurement(ctx: me.Context, spec: Dict): Promise<Dict> {
  const kind = ge.req(spec, "kind");
  const lonlat = (p: Dict): me.LonLat => [ge.req(p, "lon"), ge.req(p, "lat")];
  if (kind === "elevation") {
    const [lon, lat] = lonlat(ge.req(spec, "point"));
    const r = await me.elevation(ctx, lon, lat);
    return { ...r.toDict(), expected_value: r.value };
  }
  if (kind === "distance_horizontal") {
    const pts = ge.req(spec, "points");
    if (!Array.isArray(pts)) throw new TypeError("points must be a list");
    const r = await me.distance(ctx, pts.map(lonlat), "horizontal");
    return { ...r.toDict(), expected_value: r.value };
  }
  const a = ge.req(spec, "a");
  const b = ge.req(spec, "b");
  const r = await me.slope(ctx, lonlat(a), lonlat(b));
  const value = kind === "slope_degrees" ? (r.details as Dict).slope_degrees : r.value;
  return { ...r.toDict(), expected_value: value };
}

/** Reference data needed to grade a question, frozen into the snapshot. */
export async function resolve(q: { type: string; grading: Dict | null }, ctxFactory: () => Promise<me.Context>): Promise<Dict> {
  const g: Dict = q.grading ?? {};
  const out: Dict = {};
  const truthy = ge.truthy;
  if (q.type === "select_point" || q.type === "point_on_line") {
    if (ge.has(g, "accepted_point")) {
      const p = g.accepted_point;
      out.reference_wkt = writeWkt(point(ge.req(p, "lon"), ge.req(p, "lat")));
    } else if (truthy(g.accepted_points)) {
      out.reference_wkt = writeWkt(factory.createMultiPoint(
        (g.accepted_points as Dict[]).map((p) => point(ge.req(p, "lon"), ge.req(p, "lat")))));
    } else if (truthy(g.accepted_feature_ids)) {
      out.reference_wkt = await combinedWkt(g.accepted_feature_ids);
    } else {
      out.reference_wkt = await featureWkt(g.accepted_feature_id ?? null);
    }
  } else if (q.type === "draw_mixed") {
    if (truthy(g.reference_wkt)) {
      out.reference_wkt = g.reference_wkt;
    } else if (truthy(g.reference_feature_ids)) {
      const wkts: (string | null)[] = [];
      for (const fid of g.reference_feature_ids) wkts.push(await featureWkt(fid));
      out.reference_wkt = wkts.length && wkts.every((w) => truthy(w))
        ? writeWkt(factory.createGeometryCollection(wkts.map((w) => readWkt(w!))))
        : null;
    }
  } else if (q.type === "draw_line" || q.type === "draw_polygon") {
    if (truthy(g.reference_wkt)) out.reference_wkt = g.reference_wkt;
    else if (truthy(g.reference_feature_ids)) out.reference_wkt = await combinedWkt(g.reference_feature_ids);
    else out.reference_wkt = await featureWkt(g.reference_feature_id ?? null);
  } else if (q.type === "numeric_measurement") {
    if (g.correct_value !== null && g.correct_value !== undefined) {
      out.expected_value = ge.pyFloat(g.correct_value);
    } else if (truthy(g.reference_measurement)) {
      try {
        const ref = await referenceMeasurement(await ctxFactory(), g.reference_measurement);
        out.expected_value = ref.expected_value;
        out.reference_measurement = ref;
      } catch (exc) {
        if (exc instanceof me.MeasurementError || exc instanceof ge.KeyErr || exc instanceof TypeError) {
          out.reference_error = { error: exc.message };
        } else throw exc;
      }
    }
  }
  return out;
}

async function answersOf(attemptId: string) {
  return find("answers", { attempt_id: attemptId });
}

export async function buildSnapshot(attempt: AttemptDoc): Promise<Dict> {
  const exercise = (await get("exercises", attempt.exercise_id))!;
  const version = (await get("exercise_versions", attempt.exercise_version_id))!;
  let ctx: Promise<me.Context> | null = null;
  const ctxFactory = () => (ctx ??= measureCtx(exercise));

  const answers = new Map((await answersOf(attempt._id)).map((a) => [a.question_id, a]));
  const qs: Dict = {};
  const ans: Dict = {};
  for (const q of await questionsOf(version._id)) {
    qs[q._id] = {
      key: q.question_key, type: q.type, title: q.title, config: q.config,
      grading: q.grading, points: q.points, resolved: await resolve(q, ctxFactory),
    };
    const a = answers.get(q._id);
    if (a !== undefined) {
      const geometries: Dict = {};
      for (const fid of a.feature_ids ?? []) geometries[fid] = await featureWkt(fid);
      ans[q._id] = { status: a.status, value: a.value, revision: a.revision, geometries };
    }
  }
  const snapshot = {
    engine_version: ge.ENGINE_VERSION,
    attempt_id: attempt._id,
    exercise_id: exercise._id,
    exercise_version: version.version,
    dataset: { id: version.dataset_id ?? null, version: version.dataset_version ?? null },
    taken_at: pyIsoUtc(new Date()),
    questions: qs,
    answers: ans,
  };
  // JSON round-trip: what is stored is exactly what is graded.
  return ge.jsonRoundTrip(snapshot);
}

function totals(results: { status: string; score: number; max_score: number }[]): [number, number, string] {
  let score = 0;
  let maxScore = 0;
  for (const r of results) score += r.score;
  for (const r of results) maxScore += r.max_score;
  const pending = results.some((r) => r.status === ge.PENDING_MANUAL);
  return [score, maxScore, pending ? "PENDING_REVIEW" : "COMPLETE"];
}

export async function submit(attempt: AttemptDoc, allowUnconfirmed: boolean): Promise<AttemptGradingDoc> {
  if (attempt.status !== "IN_PROGRESS") throw new SubmissionError("already_submitted", "הניסיון כבר הוגש");
  const versionQs = await questionsOf(attempt.exercise_version_id);
  const answers = new Map((await answersOf(attempt._id)).map((a) => [a.question_id, a]));
  const unconfirmed = versionQs.filter((q) => answers.get(q._id)?.status !== "CONFIRMED").map((q) => q.title);
  if (unconfirmed.length && !allowUnconfirmed) {
    throw new SubmissionError("unconfirmed_answers", `${unconfirmed.length} שאלות טרם אושרו`, unconfirmed);
  }
  const snapshot = await buildSnapshot(attempt);
  const graded = ge.gradeSnapshot(snapshot);
  return withTransaction(async () => {
    const results: AnswerResultDoc[] = [];
    for (const q of versionQs) {
      const r = graded[q._id];
      results.push(await ins("answer_results", {
        attempt_id: attempt._id, question_id: q._id, auto: r, status: r.status, score: r.score, max_score: r.max_score,
      }));
    }
    const [score, maxScore, status] = totals(results);
    const grading = await ins("attempt_gradings", {
      _id: attempt._id, engine_version: ge.ENGINE_VERSION, snapshot, score, max_score: maxScore, status,
    });
    await upd("attempts", attempt, { status: "SUBMITTED", submitted_at: new Date() });
    // Lock the student's answer geometries.
    for (const f of await find("geo_features", { role: "student_answer" })) {
      if ((f.properties ?? {}).attempt_id === attempt._id) {
        await upd("geo_features", f, { properties: { ...f.properties, locked: true } });
      }
    }
    return grading;
  });
}

export async function review(attempt: AttemptDoc, questionId: string, score: number, comment: string, reviewer: string): Promise<AnswerResultDoc> {
  const row = await findOne("answer_results", { attempt_id: attempt._id, question_id: questionId });
  if (row === null) throw new SubmissionError("result_not_found", "תוצאת השאלה לא נמצאה");
  if (row.auto.status !== ge.PENDING_MANUAL && row.auto.status !== ge.NOT_GRADABLE) {
    throw new SubmissionError("not_reviewable", "רק שאלות לבדיקה ידנית או שאינן ניתנות לבדיקה אוטומטית ניתנות לציון ידני");
  }
  if (!(score >= 0 && score <= row.max_score)) {
    throw new SubmissionError("score_out_of_range", `הציון חייב להיות בין 0 ל-${pyFloatStr(row.max_score)}`);
  }
  return withTransaction(async () => {
    await upd("answer_results", row, {
      review: { score, comment, reviewer, at: pyIsoUtc(new Date()) }, score, status: "REVIEWED",
    });
    const rows = await find("answer_results", { attempt_id: attempt._id });
    const [total, maxScore, status] = totals(rows);
    await upd("attempt_gradings", attempt._id, { score: total, max_score: maxScore, status });
    return row;
  });
}

/** Python `str(float)`: `1.0`, `2.5`, `1e-05`. */
export function pyFloatStr(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return n.toFixed(1);
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "nan" : n > 0 ? "inf" : "-inf";
  const s = String(n);
  return s.replace(/e([+-])(\d)$/, "e$10$2");
}

/** Re-grade the stored snapshot and compare with the stored automatic results. */
export async function verify(attempt: AttemptDoc): Promise<Dict> {
  const grading = await get("attempt_gradings", attempt._id);
  if (grading === null) throw new SubmissionError("not_submitted", "הניסיון טרם הוגש");
  const regraded = ge.gradeSnapshot(grading.snapshot);
  const stored = new Map((await find("answer_results", { attempt_id: attempt._id })).map((r) => [r.question_id, r.auto]));
  const diffs = Object.entries(regraded)
    .filter(([qid, r]) => ge.stableStringify(r) !== ge.stableStringify(stored.get(qid) ?? null))
    .map(([qid]) => qid);
  return {
    reproducible: !diffs.length && grading.engine_version === ge.ENGINE_VERSION,
    engine_version_at_submission: grading.engine_version,
    engine_version_now: ge.ENGINE_VERSION,
    different_question_ids: diffs,
  };
}
