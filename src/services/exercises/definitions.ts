/**
 * Exercise definitions: schema-driven questions and answer validation – port of `services/exercises/definitions.py`.
 *
 * Question types (spec §11.2)
 * ---------------------------
 * open_text            value {"text": str}
 * dropdown             value {"option_id": str}
 * select_point         value {"feature_id": str}   student POINT (role student_answer)
 * point_on_line        value {"feature_id": str}   student line point on the question's line
 * draw_line            value {"feature_id": str}   student LINESTRING
 * draw_polygon         value {"feature_id": str}   student POLYGON
 *   (select_point / draw_line / draw_polygon with config "multiple": value {"feature_ids": [str, ...]})
 * classify_points      value {"classifications": {point_feature_id: option_id}}
 * classify_line_points value {"classifications": {line_point_id: option_id}}
 * draw_mixed           value {"feature_ids": [...]}   any mix of student POINTs / LINESTRINGs / POLYGONs
 * line_point_questions value {"answers": {line_point_id: option_id}}
 * numeric_measurement  value {"value": float, "unit": str}
 *
 * Drafts may be incomplete; CONFIRMED answers must be complete. Answers always reference stable ids (option ids,
 * feature ids, question ids) – never labels or positions.
 */
import { z } from "zod";
import type { AttemptDoc, ExerciseDoc, ExerciseVersionDoc, GeoFeatureDoc, QuestionDoc, SimulationAreaDoc } from "../../db/models.js";
import { find, get, ins } from "../../db/mongo.js";
import * as gradingEngine from "../grading/engine.js";

export const QUESTION_TYPES = [
  "open_text", "dropdown", "select_point", "point_on_line", "draw_line", "draw_polygon",
  "classify_points", "classify_line_points", "numeric_measurement", "draw_mixed", "line_point_questions",
] as const;
export const MIXED_GEOMETRIES = new Set(["Point", "LineString", "Polygon"]);
export const MULTI_CAPABLE = new Set(["select_point", "draw_line", "draw_polygon", "point_on_line"]);
export const DRAW_TYPES: Record<string, string> = { select_point: "Point", draw_line: "LineString", draw_polygon: "Polygon" };
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UNITS = ["m", "percent", "degrees"] as const;
const MEASUREMENT_KINDS = [
  "distance_horizontal", "distance_surface", "distance_3d", "elevation", "elevation_difference", "slope",
] as const;

export class ExerciseError extends Error {
  constructor(
    public code: string,
    message: string,
    public details: unknown = null,
  ) {
    super(message);
  }
}

const dict = z.record(z.string(), z.any());

export const Option = z.object({
  id: z.string().regex(ID_PATTERN),
  label: z.string().min(1).max(255),
});

export const Target = z.object({
  lon: z.number().min(-180).max(180),
  lat: z.number().min(-90).max(90),
  label: z.string().nullish().transform((v) => v ?? null),
});

/** line_point_questions: the question asked on one point of the line. */
export const PointQuestion = z.object({
  point_id: z.string(),
  prompt: z.string().min(1).max(2000),
  options: z.array(Option).min(2),
});

const QuestionFields = z.object({
  key: z.string().regex(ID_PATTERN),
  type: z.enum(QUESTION_TYPES),
  title: z.string().min(1).max(512),
  prompt: z.string().min(1).max(10_000),
  instructions: z.string().max(10_000).default(""),
  points: z.number().min(0).default(1.0),
  options: z.array(Option).default([]),
  point_feature_ids: z.array(z.string()).default([]),
  line_feature_id: z.string().nullish().transform((v) => v ?? null),
  line_point_ids: z.array(z.string()).default([]),
  allow_student_line_points: z.boolean().default(false),
  max_student_line_points: z.number().int().min(1).max(1000).nullish().transform((v) => v ?? null),
  unit: z.enum(UNITS).nullish().transform((v) => v ?? null),
  measurement_kind: z.enum(MEASUREMENT_KINDS).nullish().transform((v) => v ?? null),
  /** Optional question-defined teleport target */
  target: Target.nullish().transform((v) => v ?? null),
  /** select_point / draw_line / draw_polygon / point_on_line: answer may have several objects */
  multiple: z.boolean().default(false),
  /** Objects of the area shown with the question (asked about) */
  given_feature_ids: z.array(z.string()).default([]),
  /** line_point_questions only */
  point_questions: z.array(PointQuestion).default([]),
  /** Grading definition (evaluated in M8) */
  grading: dict.default({}),
});

type QuestionData = z.infer<typeof QuestionFields>;

/** The pydantic `_type_rules` model validator: the first broken rule's message (or null). */
function typeRules(q: QuestionData): string | null {
  const t = q.type;
  const needsOptions = t === "dropdown" || t === "classify_points" || t === "classify_line_points";
  if (needsOptions && q.options.length < 2) return `${q.key}: נדרשות לפחות שתי אפשרויות בחירה`;
  if (new Set(q.options.map((o) => o.id)).size !== q.options.length) return `${q.key}: מזהי אפשרויות כפולים`;
  if (t === "classify_points" && !q.point_feature_ids.length) return `${q.key}: יש להגדיר נקודות לסיווג`;
  if (t === "classify_line_points") {
    if (!q.line_feature_id) return `${q.key}: יש להגדיר קו`;
    if (!q.line_point_ids.length && !q.allow_student_line_points) {
      return `${q.key}: יש להגדיר נקודות על הקו או לאפשר לנבחן להוסיף נקודות`;
    }
  }
  if (t === "point_on_line" && !q.line_feature_id) return `${q.key}: יש לבחור את הקו שעליו יסומן הנקודה`;
  if (q.multiple && !MULTI_CAPABLE.has(t)) return `${q.key}: תשובה מרובת אובייקטים אפשרית רק בשאלות סימון נקודה / קו / פוליגון`;
  if (t === "line_point_questions") {
    if (!q.line_feature_id) return `${q.key}: יש לבחור קו`;
    if (!q.point_questions.length) return `${q.key}: יש להגדיר לפחות נקודה אחת על הקו ושאלה עליה`;
    if (new Set(q.point_questions.map((p) => p.point_id)).size !== q.point_questions.length) return `${q.key}: נקודה מופיעה פעמיים`;
    for (const p of q.point_questions) {
      if (new Set(p.options.map((o) => o.id)).size !== p.options.length) return `${q.key}: מזהי אפשרויות כפולים`;
    }
  }
  if (t === "numeric_measurement" && !q.unit) return `${q.key}: יש להגדיר יחידת מידה`;
  return null;
}

export const QuestionIn = QuestionFields.superRefine((q, ctx) => {
  const msg = typeRules(q);
  if (msg) ctx.addIssue({ code: "custom", message: `Value error, ${msg}` });
});
export type QuestionIn = z.infer<typeof QuestionIn>;

/** `QuestionIn.config()`: everything but key/type/title/prompt/instructions/points/grading (pydantic field order). */
export function questionConfig(q: QuestionIn): Record<string, any> {
  return {
    options: q.options.map((o) => ({ id: o.id, label: o.label })),
    point_feature_ids: [...q.point_feature_ids],
    line_feature_id: q.line_feature_id,
    line_point_ids: [...q.line_point_ids],
    allow_student_line_points: q.allow_student_line_points,
    max_student_line_points: q.max_student_line_points,
    unit: q.unit,
    measurement_kind: q.measurement_kind,
    target: q.target ? { lon: q.target.lon, lat: q.target.lat, label: q.target.label } : null,
    multiple: q.multiple,
    given_feature_ids: [...q.given_feature_ids],
    point_questions: q.point_questions.map((p) => ({
      point_id: p.point_id, prompt: p.prompt, options: p.options.map((o) => ({ id: o.id, label: o.label })),
    })),
  };
}

export const ExerciseIn = z
  .object({
    name: z.string().min(1).max(255),
    description: z.string().max(20_000).default(""),
    simulation_area_id: z.string(),
    questions: z.array(QuestionIn).min(1).max(500),
    reference_feature_ids: z.array(z.string()).default([]),
    initial_camera: dict.nullish().transform((v) => v ?? null),
    grading: dict.default({}),
    status: z.enum(["DRAFT", "PUBLISHED"]).default("PUBLISHED"),
    /** Trainees may use the measuring tool in this exam */
    allow_measure: z.boolean().default(true),
    /** When trainees see score and correct answers */
    results_policy: z.enum(["immediate", "after_release"]).default("immediate"),
  })
  .superRefine((ex, ctx) => {
    const keys = ex.questions.map((q) => q.key);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "Value error, מזהי שאלות (key) כפולים" });
  });
export type ExerciseIn = z.infer<typeof ExerciseIn>;

const feature = (fid: unknown): Promise<GeoFeatureDoc | null> =>
  typeof fid === "string" ? get("geo_features", fid) : Promise.resolve(null);

/** Check all referenced features exist, belong to the area and have the right geometry. */
export async function validateDefinition(ex: ExerciseIn): Promise<SimulationAreaDoc> {
  const area = await get("simulation_areas", ex.simulation_area_id);
  if (area === null) throw new ExerciseError("area_not_found", "אזור הסימולציה לא נמצא");
  if (area.validation_status !== "VALID") throw new ExerciseError("area_invalid", "אזור הסימולציה אינו תקין");
  const problems: string[] = [];

  const need = async (fid: string, geomType: string | null, where: string): Promise<GeoFeatureDoc | null> => {
    const f = await feature(fid);
    if (f === null || f.simulation_area_id !== area._id) {
      problems.push(`${where}: אובייקט ${fid} לא נמצא באזור`);
      return null;
    }
    if (f.validity !== "VALID") problems.push(`${where}: אובייקט "${f.label}" אינו תקין`);
    if (geomType && f.geometry_type !== geomType) problems.push(`${where}: "${f.label}" אינו מסוג ${geomType}`);
    if (f.role === "student_answer") problems.push(`${where}: לא ניתן להשתמש בתשובת נבחן כאובייקט תרגיל`);
    return f;
  };

  for (const fid of ex.reference_feature_ids) await need(fid, null, "reference_feature_ids");
  for (const q of ex.questions) {
    for (const fid of q.given_feature_ids) await need(fid, null, q.key);
    for (const fid of q.point_feature_ids) await need(fid, "Point", q.key);
    if (q.line_feature_id) {
      const line = await need(q.line_feature_id, "LineString", q.key);
      for (const lp of [...q.line_point_ids, ...q.point_questions.map((p) => p.point_id)]) {
        const f = await need(lp, "Point", q.key);
        if (f && line && (f.parent_feature_id !== line._id || (f.properties ?? {}).kind !== "line_point")) {
          problems.push(`${q.key}: "${f.label}" אינה נקודה על הקו שהוגדר`);
        }
      }
    }
    const g: Record<string, any> = q.grading ?? {};
    for (const key of ["accepted_feature_id", "reference_feature_id"]) {
      if (gradingEngine.truthy(g[key])) await need(g[key], null, `${q.key}.grading`);
    }
    for (const key of ["accepted_feature_ids", "reference_feature_ids"]) {
      const ids = gradingEngine.truthy(g[key]) ? g[key] : [];
      for (const fid of Array.isArray(ids) ? ids : Object.keys(ids)) await need(fid, null, `${q.key}.grading`);
    }
    try {
      gradingEngine.validateDefinition(q.type, g, questionConfig(q));
    } catch (exc) {
      if (!(exc instanceof gradingEngine.GradingDefinitionError)) throw exc;
      problems.push(`${q.key}: הגדרת בדיקה לא תקינה – ${exc.message}`);
    }
  }
  if (problems.length) throw new ExerciseError("invalid_exercise_definition", "הגדרת התרגיל אינה תקינה", problems);
  return area;
}

export async function createVersion(exercise: ExerciseDoc, ex: ExerciseIn, area: SimulationAreaDoc): Promise<ExerciseVersionDoc> {
  const version = await ins("exercise_versions", {
    exercise_id: exercise._id,
    version: exercise.current_version,
    name: ex.name,
    description: ex.description,
    dataset_id: area.dataset_id ?? null,
    dataset_version: area.dataset_version ?? null,
    reference_feature_ids: ex.reference_feature_ids,
    initial_camera: ex.initial_camera,
    grading: ex.grading,
    allow_measure: ex.allow_measure,
  });
  for (const [i, q] of ex.questions.entries()) {
    await ins("questions", {
      exercise_version_id: version._id, question_key: q.key, position: i, type: q.type, title: q.title,
      prompt: q.prompt, instructions: q.instructions, config: questionConfig(q), grading: q.grading, points: q.points,
    });
  }
  return version;
}

// --- answers -----------------------------------------------------------------------

export async function studentLinePoints(attempt: AttemptDoc, q: QuestionDoc): Promise<GeoFeatureDoc[]> {
  const lineId = (q.config ?? {}).line_feature_id ?? null;
  return (await find("geo_features", { parent_feature_id: lineId })).filter(
    (f) => f.role === "student_answer" && (f.properties ?? {}).attempt_id === attempt._id
      && (f.properties ?? {}).question_key === q.question_key,
  );
}

export async function classifiableIds(attempt: AttemptDoc, q: QuestionDoc): Promise<string[]> {
  const cfg = q.config ?? {};
  if (q.type === "classify_points") return [...(cfg.point_feature_ids ?? [])];
  const ids: string[] = [...(cfg.line_point_ids ?? [])];
  if (cfg.allow_student_line_points) ids.push(...(await studentLinePoints(attempt, q)).map((f) => f._id));
  return ids;
}

const isDict = gradingEngine.isDict;
const has = gradingEngine.has;

function fail(msg: string): never {
  throw new ExerciseError("invalid_answer", msg);
}

const validIdList = (ids: unknown): ids is string[] =>
  Array.isArray(ids) && ids.every((i) => typeof i === "string") && new Set(ids).size === ids.length;

async function ownAnswerFeature(attempt: AttemptDoc, q: QuestionDoc, fid: unknown): Promise<GeoFeatureDoc> {
  const f = await feature(fid);
  if (f === null) fail("אובייקט התשובה לא נמצא");
  const p = f.properties ?? {};
  if (f.role !== "student_answer" || p.attempt_id !== attempt._id || p.question_key !== q.question_key) {
    fail("האובייקט אינו שייך לתשובה זו");
  }
  return f;
}

/** Validate an answer value; returns the feature ids it references. */
export async function validateAnswer(attempt: AttemptDoc, q: QuestionDoc, value: unknown, confirmed: boolean): Promise<string[]> {
  const t = q.type;
  const cfg: Record<string, any> = q.config ?? {};
  if (!isDict(value)) fail("ערך התשובה חייב להיות אובייקט");
  const v = value as Record<string, any>;
  const getv = (k: string, d: any = null) => (has(v, k) ? v[k] : d);
  if (t === "open_text") {
    const text = getv("text", "");
    if (typeof text !== "string" || text.length > 20_000) fail("טקסט לא תקין");
    if (confirmed && !text.trim()) fail("לא ניתן לאשר תשובה ריקה");
    return [];
  }
  if (t === "dropdown") {
    const oid = getv("option_id");
    if (oid === null) {
      if (confirmed) fail("יש לבחור אפשרות");
      return [];
    }
    if (!(cfg.options ?? []).some((o: any) => o.id === oid)) fail("אפשרות לא קיימת");
    return [];
  }
  if (t === "draw_mixed") {
    const raw = getv("feature_ids");
    const ids = gradingEngine.truthy(raw) ? raw : [];
    if (!validIdList(ids)) fail("רשימת אובייקטי התשובה אינה תקינה");
    if (!ids.length) {
      if (confirmed) fail("יש לשרטט תשובה על המפה");
      return [];
    }
    for (const fid of ids) {
      const f = await ownAnswerFeature(attempt, q, fid);
      if (!MIXED_GEOMETRIES.has(f.geometry_type)) fail("התשובה יכולה לכלול נקודות, קווים ופוליגונים בלבד");
    }
    return [...ids];
  }
  if (t === "line_point_questions") {
    const ans = getv("answers", {});
    if (!isDict(ans)) fail("תשובה לא תקינה");
    const pqs = new Map<string, Set<string>>();
    for (const p of cfg.point_questions ?? []) pqs.set(p.point_id, new Set((p.options ?? []).map((o: any) => o.id)));
    for (const [pid, oid] of Object.entries(ans)) {
      if (!pqs.has(pid)) fail(`נקודה ${pid} אינה חלק מהשאלה`);
      if (!pqs.get(pid)!.has(oid as string)) fail(`אפשרות ${oid} לא קיימת`);
    }
    if (confirmed) {
      const missing = [...pqs.keys()].filter((p) => !has(ans, p));
      if (missing.length) fail(`יש לענות על השאלה בכל הנקודות (חסרות ${missing.length})`);
    }
    return Object.keys(ans);
  }
  if (t in DRAW_TYPES) {
    let ids: string[];
    if (has(v, "feature_ids")) {
      const raw = v.feature_ids;
      if (!validIdList(raw)) fail("רשימת אובייקטי התשובה אינה תקינה");
      if (raw.length > 1 && !cfg.multiple) fail("בשאלה זו התשובה היא אובייקט אחד");
      ids = raw;
    } else {
      ids = getv("feature_id") !== null ? [v.feature_id] : [];
    }
    if (!ids.length) {
      if (confirmed) fail("יש לשרטט תשובה על המפה");
      return [];
    }
    for (const fid of ids) {
      const f = await ownAnswerFeature(attempt, q, fid);
      if (f.geometry_type !== DRAW_TYPES[t]) fail(`סוג הגאומטריה חייב להיות ${DRAW_TYPES[t]}`);
    }
    return [...ids];
  }
  if (t === "point_on_line") {
    let ids: string[];
    if (has(v, "feature_ids")) {
      const raw = v.feature_ids;
      if (!validIdList(raw)) fail("רשימת הנקודות אינה תקינה");
      if (raw.length > 1 && !cfg.multiple) fail("בשאלה זו מסמנים נקודה אחת");
      ids = raw;
    } else {
      ids = getv("feature_id") !== null ? [v.feature_id] : [];
    }
    if (!ids.length) {
      if (confirmed) fail("יש לסמן נקודה על הקו");
      return [];
    }
    for (const fid of ids) {
      const f = await ownAnswerFeature(attempt, q, fid);
      if ((f.parent_feature_id ?? null) !== (cfg.line_feature_id ?? null) || (f.properties ?? {}).kind !== "line_point") {
        fail("הנקודה חייבת להיות על הקו של השאלה");
      }
    }
    return [...ids];
  }
  if (t === "classify_points" || t === "classify_line_points") {
    const cls = getv("classifications", {});
    if (!isDict(cls)) fail("סיווג לא תקין");
    const allowed = await classifiableIds(attempt, q);
    const options = new Set((cfg.options ?? []).map((o: any) => o.id));
    for (const [pid, oid] of Object.entries(cls)) {
      if (!allowed.includes(pid)) fail(`נקודה ${pid} אינה חלק מהשאלה`);
      if (!options.has(oid)) fail(`אפשרות ${oid} לא קיימת`);
    }
    if (confirmed) {
      if (!allowed.length) fail("אין נקודות לסיווג");
      const missing = allowed.filter((p) => !has(cls, p));
      if (missing.length) fail(`יש לסווג את כל הנקודות (חסרות ${missing.length})`);
    }
    return Object.keys(cls);
  }
  if (t === "numeric_measurement") {
    const n = getv("value");
    if (n === null) {
      if (confirmed) fail("יש להזין ערך מספרי");
      return [];
    }
    if (typeof n !== "number" || !Number.isFinite(n)) fail("ערך מספרי לא תקין");
    if ((getv("unit") ?? null) !== (cfg.unit ?? null)) fail(`יחידת המידה חייבת להיות ${cfg.unit ?? "None"}`);
    return [];
  }
  fail("סוג שאלה לא נתמך");
}
