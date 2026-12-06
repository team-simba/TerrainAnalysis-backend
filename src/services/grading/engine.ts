/**
 * Deterministic grading engine (M8) – port of `services/grading/engine.py`.
 *
 * Grading runs ONLY on an immutable snapshot taken at submission (question definitions, answer values, student
 * geometries as WKT, authoritative reference measurements). The same snapshot always yields the same result, which
 * `verify` re-checks.
 *
 * No default professional thresholds are invented: when a definition lacks a tolerance / threshold the question is
 * reported as NOT_GRADABLE instead of guessing.
 *
 * Grading definitions (`question.grading`)
 * -----------------------------------------
 * open_text            {"mode": "manual"} | {"mode": "exact"|"normalized", "accepted": [str, ...]}
 * dropdown             {"correct_option_id": id} | {"correct_option_ids": [id, ...]}
 * select_point,        {"accepted_point": {lon, lat}} or {"accepted_feature_id": id} or {"accepted_feature_ids": [..]}
 * point_on_line          or {"accepted_points": [{lon, lat}, ..]}
 *                        + pass/fail {"tolerance_m": > 0}  or graded {"full_m": >= 0, "zero_m": > full_m}
 * draw_line            {"reference_wkt" | "reference_feature_id" | "reference_feature_ids"}
 *                        + pass/fail {"buffer_m": > 0, "min_coverage": 0..1, "min_precision"?: 0..1}
 *                        or graded on the mean deviation between the lines {"full_m": >= 0, "zero_m": > full_m}
 * draw_polygon         {"reference_wkt" | "reference_feature_id" | "reference_feature_ids"}
 *                        + pass/fail {"min_iou": 0..1, "max_area_ratio_error"?: >= 0}
 *                        or graded on IoU {"full_iou": 0..1, "zero_iou": 0..full_iou}
 * draw_mixed           {"reference_wkt" (GEOMETRYCOLLECTION) | "reference_feature_ids"} + thresholds per kind
 * line_point_questions {"correct": {point_id: option_id}, "scoring": "all_or_nothing" | "per_point"}
 * classify_*           {"correct": {point_id: option_id}, "scoring": "all_or_nothing" | "per_point"}
 * numeric_measurement  {"correct_value": x | "reference_measurement": {...}, "tolerance_abs"? >= 0,
 *                       "tolerance_rel"? >= 0}   (at least one tolerance)
 *
 * Accuracy per object (1.4.0): points {"tolerance_m"}, lines {"max_deviation_m"} (mean deviation), polygons
 * {"min_iou"}; draw_mixed {"points_tolerance_m", "lines_max_deviation_m", "polygons_min_iou"}. With several objects
 * every object is judged on its own and the score is (correct objects) / max(expected, drawn).
 */
import DiscreteHausdorffDistance from "jsts/org/locationtech/jts/algorithm/distance/DiscreteHausdorffDistance.js";
import UnaryUnionOp from "jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js";
import {
  GEOD,
  computable,
  factory,
  lineInterpolate,
  readWkt,
  representativePoint,
  transformGeometry,
  type Geometry,
} from "../geometry/core.js";
import { geodesicDistance } from "../measurement/engine.js";

// 1.1.0: graded closeness scoring, point_on_line · 1.2.0: multi-object answers, self-intersecting polygons
// 1.3.0: draw_mixed, line_point_questions · 1.4.0: accuracy per object – several objects score an equal share each
export const ENGINE_VERSION = "1.4.0";

export const CORRECT = "CORRECT";
export const PARTIAL = "PARTIAL";
export const INCORRECT = "INCORRECT";
export const PENDING_MANUAL = "PENDING_MANUAL";
export const UNANSWERED = "UNANSWERED";
export const NOT_GRADABLE = "NOT_GRADABLE";

type Dict = Record<string, any>;

export class GradeResult {
  constructor(
    public status: string,
    public score: number,
    public max_score: number,
    public method: string,
    public details: Dict = {},
    public message = "",
  ) {}

  toDict(): Dict {
    return {
      status: this.status, score: this.score, max_score: this.max_score,
      method: this.method, details: this.details, message: this.message,
    };
  }
}

export class GradingDefinitionError extends Error {}

/** Python `KeyError` (a missing key in a definition): `str(exc)` is the quoted key. */
export class KeyErr extends Error {
  constructor(key: string) {
    super(`'${key}'`);
  }
}

// --- python helpers --------------------------------------------------------------------

export const has = (o: unknown, k: string): boolean =>
  o !== null && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);

/** `d[k]` – KeyErr when missing. */
export function req(o: any, k: string): any {
  if (o === null || o === undefined || typeof o !== "object") throw new TypeError("object expected");
  if (!has(o, k)) throw new KeyErr(k);
  return o[k];
}

/** `d.get(k, dflt)`. */
export function pget(o: any, k: string, dflt: any = null): any {
  if (o === null || o === undefined || typeof o !== "object") throw new TypeError("object expected");
  return has(o, k) ? o[k] : dflt;
}

export const isDict = (v: unknown): v is Dict => v !== null && typeof v === "object" && !Array.isArray(v);

/** Python truthiness of a JSON value. */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v as object).length > 0;
  return true;
}

/** Python `float(v)` for JSON values. */
export function pyFloat(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const t = v.trim().replaceAll("_", "");
    if (/^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)$/.test(t)) return Number(t);
    const l = t.toLowerCase();
    if (/^[+-]?(inf|infinity)$/.test(l)) return l.startsWith("-") ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(l)) return NaN;
    throw new TypeError(`could not convert string to float: '${v}'`);
  }
  throw new TypeError("float() argument must be a string or a real number");
}

const pyEq = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  return stableStringify(a) === stableStringify(b);
};

/** `json.dumps(v, sort_keys=True)`-like canonical text (non-finite numbers kept apart). */
export function stableStringify(v: unknown): string {
  if (v === undefined || v === null) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : v > 0 ? "Infinity" : v < 0 ? "-Infinity" : "NaN";
  if (typeof v !== "object") return JSON.stringify(v);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v as object).filter((k) => (v as Dict)[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((v as Dict)[k])}`).join(",")}}`;
}

/** `json.loads(json.dumps(v))` – a deep copy of plain data; Infinity / NaN survive like in Python. */
export function jsonRoundTrip<T>(v: T): T {
  if (v === undefined) return null as T;
  if (v === null || typeof v !== "object") return v;
  if (v instanceof Date) return v.toISOString() as T;
  if (Array.isArray(v)) return v.map((x) => jsonRoundTrip(x)) as T;
  const out: Dict = {};
  for (const [k, x] of Object.entries(v as Dict)) if (x !== undefined) out[k] = jsonRoundTrip(x);
  return out as T;
}

// --- helpers --------------------------------------------------------------------------

/** NFC, case-fold, strip Hebrew niqqud/cantillation and punctuation, collapse whitespace. */
export function normalizeText(s: string): string {
  s = s.normalize("NFD");
  s = s.replace(/\p{Mn}/gu, ""); // niqqud & combining marks
  s = s.replace(/\p{P}/gu, " ");
  s = s.normalize("NFC");
  s = casefold(s);
  return s.split(/\s+/u).filter(Boolean).join(" ");
}

/** Python `str.casefold()` (full case folding; close approximation). */
function casefold(s: string): string {
  return s.toUpperCase().toLowerCase().replace(/ς/g, "σ");
}

const EPS10_DEG = (1e-10 * 180) / Math.PI;

type ToLocal = (g: Geometry) => Geometry;

/** Local azimuthal-equidistant projection centred on the union of the geometries. */
function local(geoms: Geometry[]): ToLocal {
  const xs = geoms.map((g) => representativePoint(g));
  if (xs.length === 0) throw new Error("division by zero");
  let lon = 0;
  let lat = 0;
  for (const p of xs) lon += p.getX();
  for (const p of xs) lat += p.getY();
  lon /= xs.length;
  lat /= xs.length;
  // PROJ's ellipsoidal aeqd is the geodesic (distance, azimuth) from the centre (geod_inverse) – computed directly
  // with GeographicLib (proj4js's aeqd differs from PROJ).
  const fwd = (x: number, y: number): [number, number] => {
    if (Math.abs(y - lat) < EPS10_DEG && Math.abs(x - lon) < EPS10_DEG) return [0, 0];
    const r = GEOD.Inverse(lat, lon, y, x);
    const s12 = r.s12;
    const azi = r.azi1;
    if (s12 === undefined || azi === undefined || !Number.isFinite(s12) || !Number.isFinite(azi)) return [Infinity, Infinity];
    const a = (azi * Math.PI) / 180;
    return [s12 * Math.sin(a), s12 * Math.cos(a)];
  };
  return (g) => transformGeometry(g, fwd);
}

function num(defn: Dict, key: string, lo: number | null = null, hi: number | null = null): number | null {
  const v = has(defn, key) ? defn[key] : null;
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new GradingDefinitionError(`${key} חייב להיות מספר`);
  if ((lo !== null && v < lo) || (hi !== null && v > hi)) throw new GradingDefinitionError(`${key} מחוץ לטווח`);
  return v;
}

const zeroOrNull = (v: number | null): boolean => v === null || v === 0;

function result(ok: boolean, points: number, method: string, details: Dict, msgOk = "", msgBad = ""): GradeResult {
  return new GradeResult(ok ? CORRECT : INCORRECT, ok ? points : 0.0, points, method, details, ok ? msgOk : msgBad);
}

/** 1 at/better than `full`, 0 at/worse than `zero`, linear in between (either direction). */
export function closenessFraction(metric: number, full: number, zero: number): number {
  if (full === zero) return metric === full ? 1.0 : 0.0;
  const f = (zero - metric) / (zero - full);
  return Math.max(0.0, Math.min(1.0, f));
}

function graded(fraction: number, points: number, method: string, details: Dict): GradeResult {
  const score = points * fraction;
  const status = fraction >= 1.0 ? CORRECT : fraction > 0.0 ? PARTIAL : INCORRECT;
  return new GradeResult(status, score, points, method, { ...details, fraction });
}

const isGraded = (defn: Dict, full: string, zero: string): boolean => has(defn, full) || has(defn, zero);

function checkGraded(defn: Dict, full: string, zero: string, lo: number | null, hi: number | null, higherIsBetter: boolean): void {
  const f = num(defn, full, lo, hi);
  const z = num(defn, zero, lo, hi);
  if (f === null || z === null) throw new GradingDefinitionError(`ניקוד לפי קרבה מחייב גם ${full} וגם ${zero}`);
  if ((higherIsBetter && !(z < f)) || (!higherIsBetter && !(z > f))) {
    throw new GradingDefinitionError(`${zero} חייב להיות ${higherIsBetter ? "נמוך" : "גבוה"} מ-${full}`);
  }
}

const list = (v: unknown): any[] => {
  if (Array.isArray(v)) return v;
  if (isDict(v)) return Object.keys(v);
  if (typeof v === "string") return [...v];
  throw new TypeError("object is not iterable");
};

const optionIds = (config: Dict): Set<any> => new Set(list(pget(config, "options", [])).map((o) => req(o, "id")));

// --- definition validation (used at exercise creation) ------------------------------------

/** Throws GradingDefinitionError for malformed definitions. Empty = not auto-gradable (allowed). */
export function validateDefinition(qtype: string, defn: Dict, config: Dict): void {
  if (!truthy(defn)) return;
  if (qtype === "open_text") {
    const mode = pget(defn, "mode");
    if (!["manual", "exact", "normalized"].includes(mode)) throw new GradingDefinitionError("mode חייב להיות manual / exact / normalized");
    const acc = pget(defn, "accepted");
    if (mode !== "manual" && !(Array.isArray(acc) && acc.length && acc.every((a) => typeof a === "string" && a.trim()))) {
      throw new GradingDefinitionError("נדרשת רשימת תשובות מקובלות (accepted)");
    }
  } else if (qtype === "dropdown") {
    const many = pget(defn, "correct_option_ids");
    const ids: any[] = truthy(many) ? list(many) : has(defn, "correct_option_id") ? [defn.correct_option_id] : [];
    const opts = optionIds(config);
    if (!ids.length || ids.some((i) => !opts.has(i))) throw new GradingDefinitionError("התשובה הנכונה חייבת להיות אחת מהאפשרויות");
  } else if (qtype === "select_point" || qtype === "point_on_line") {
    if (!has(defn, "accepted_point") && !has(defn, "accepted_feature_id") && !truthy(pget(defn, "accepted_feature_ids"))
      && !truthy(pget(defn, "accepted_points"))) {
      throw new GradingDefinitionError("נדרש accepted_point או accepted_feature_id");
    }
    if (isGraded(defn, "full_m", "zero_m")) checkGraded(defn, "full_m", "zero_m", 0, null, false);
    else if (zeroOrNull(num(defn, "tolerance_m", 0))) throw new GradingDefinitionError("נדרש tolerance_m חיובי (או full_m + zero_m)");
  } else if (qtype === "draw_line") {
    if (!has(defn, "reference_wkt") && !has(defn, "reference_feature_id") && !truthy(pget(defn, "reference_feature_ids"))) {
      throw new GradingDefinitionError("נדרש קו ייחוס");
    }
    if (isGraded(defn, "full_m", "zero_m")) checkGraded(defn, "full_m", "zero_m", 0, null, false);
    else if (has(defn, "max_deviation_m")) {
      if (zeroOrNull(num(defn, "max_deviation_m", 0))) throw new GradingDefinitionError("נדרשת סטייה מותרת חיובית (max_deviation_m)");
    } else {
      if (zeroOrNull(num(defn, "buffer_m", 0)) || num(defn, "min_coverage", 0, 1) === null) {
        throw new GradingDefinitionError("נדרשים buffer_m ו-min_coverage (או full_m + zero_m)");
      }
      num(defn, "min_precision", 0, 1);
    }
  } else if (qtype === "draw_polygon") {
    if (!has(defn, "reference_wkt") && !has(defn, "reference_feature_id") && !truthy(pget(defn, "reference_feature_ids"))) {
      throw new GradingDefinitionError("נדרש פוליגון ייחוס");
    }
    if (isGraded(defn, "full_iou", "zero_iou")) checkGraded(defn, "full_iou", "zero_iou", 0, 1, true);
    else if (num(defn, "min_iou", 0, 1) === null) throw new GradingDefinitionError("נדרש min_iou (או full_iou + zero_iou)");
    num(defn, "max_area_ratio_error", 0);
  } else if (qtype === "classify_points" || qtype === "classify_line_points") {
    const correct = pget(defn, "correct");
    const opts = optionIds(config);
    if (!isDict(correct) || !truthy(correct) || Object.values(correct).some((v) => !opts.has(v))) {
      throw new GradingDefinitionError("correct חייב למפות נקודות לאפשרויות קיימות");
    }
    const allowed = new Set([...list(pget(config, "point_feature_ids", [])), ...list(pget(config, "line_point_ids", []))]);
    if (Object.keys(correct).some((k) => !allowed.has(k))) throw new GradingDefinitionError("correct מפנה לנקודה שאינה בשאלה");
    if (!["all_or_nothing", "per_point"].includes(pget(defn, "scoring", "all_or_nothing"))) throw new GradingDefinitionError("scoring לא חוקי");
  } else if (qtype === "line_point_questions") {
    const correct = pget(defn, "correct");
    const pqs = new Map<any, Set<any>>();
    for (const p of list(pget(config, "point_questions", []))) pqs.set(req(p, "point_id"), new Set(list(req(p, "options")).map((o) => req(o, "id"))));
    const sameKeys = isDict(correct)
      && Object.keys(correct).length === pqs.size && Object.keys(correct).every((k) => pqs.has(k));
    if (!sameKeys) throw new GradingDefinitionError("יש לקבוע תשובה נכונה לכל נקודה");
    if (Object.entries(correct as Dict).some(([k, v]) => !pqs.get(k)!.has(v))) throw new GradingDefinitionError("תשובה נכונה שאינה מבין האפשרויות");
    if (!["all_or_nothing", "per_point"].includes(pget(defn, "scoring", "all_or_nothing"))) throw new GradingDefinitionError("scoring לא חוקי");
  } else if (qtype === "draw_mixed") {
    if (!has(defn, "reference_wkt") && !truthy(pget(defn, "reference_feature_ids"))) throw new GradingDefinitionError("נדרשת תשובה צפויה");
    let kinds = 0;
    for (const [key, lo, hi] of [["points_tolerance_m", 0, null], ["lines_max_deviation_m", 0, null], ["polygons_min_iou", 0, 1]] as const) {
      if (has(defn, key)) {
        if (zeroOrNull(num(defn, key, lo, hi))) throw new GradingDefinitionError(`${key} חייב להיות חיובי`);
        kinds += 1;
      }
    }
    for (const [kind, lo, hi, better] of [["points", 0, null, false], ["lines", 0, null, false], ["polygons", 0, 1, true]] as const) {
      const [full, zero] = kind === "polygons" ? [`${kind}_full_iou`, `${kind}_zero_iou`] : [`${kind}_full_m`, `${kind}_zero_m`];
      if (has(defn, full) || has(defn, zero)) {
        checkGraded(defn, full, zero, lo, hi, better);
        kinds += 1;
      }
    }
    if (!kinds) throw new GradingDefinitionError("יש להגדיר ספי ניקוד לפחות לסוג אחד (נקודות / קווים / פוליגונים)");
  } else if (qtype === "numeric_measurement") {
    if (!has(defn, "correct_value") && !has(defn, "reference_measurement")) throw new GradingDefinitionError("נדרש correct_value או reference_measurement");
    num(defn, "correct_value");
    const ta = num(defn, "tolerance_abs", 0);
    const tr = num(defn, "tolerance_rel", 0);
    if (ta === null && tr === null) throw new GradingDefinitionError("נדרשת סבילות (tolerance_abs או tolerance_rel)");
    const rm = pget(defn, "reference_measurement");
    if (rm !== null && !["elevation", "distance_horizontal", "slope_percent", "slope_degrees"].includes(pget(rm, "kind"))) {
      throw new GradingDefinitionError("reference_measurement.kind לא נתמך");
    }
  }
}

// --- grading ---------------------------------------------------------------------------

type Grader = (q: Dict, defn: Dict, points: number, answer: Dict) => GradeResult;

/**
 * Grade one question from its snapshot entry.
 *
 * `q`: {type, config, grading, points, resolved: {...}}  (resolved = reference geometries / values)
 * `answer`: {status, value, geometries: {feature_id: wkt}} or null
 */
export function grade(q: Dict, answer: Dict | null | undefined): GradeResult {
  const qtype = req(q, "type");
  const defn: Dict = truthy(pget(q, "grading")) ? q.grading : {};
  const points = pyFloat(pget(q, "points", 1.0));
  if (answer === null || answer === undefined || pget(answer, "status") !== "CONFIRMED" || !truthy(pget(answer, "value"))) {
    return new GradeResult(UNANSWERED, 0.0, points, "none", {}, "השאלה לא נענתה (או לא אושרה)");
  }
  if (!truthy(defn)) return new GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "לא הוגדרה בדיקה אוטומטית לשאלה זו");
  try {
    validateDefinition(qtype, defn, pget(q, "config", {}));
    const grader = GRADERS[qtype];
    if (!grader) throw new KeyErr(qtype);
    return grader(q, defn, points, answer);
  } catch (exc) {
    if (exc instanceof GradingDefinitionError || exc instanceof KeyErr) {
      return new GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, `הגדרת הבדיקה אינה שלמה: ${exc.message}`);
    }
    throw exc;
  }
}

const pyStrip = (s: unknown): string => {
  if (typeof s !== "string") throw new TypeError("'strip' requires a str");
  return s.trim();
};

const openText: Grader = (_q, defn, points, answer) => {
  if (defn.mode === "manual") return new GradeResult(PENDING_MANUAL, 0.0, points, "manual_review", {}, "ממתין לבדיקה ידנית");
  const text = pget(answer.value, "text", "");
  if (defn.mode === "exact") {
    const ok = (req(defn, "accepted") as string[]).map(pyStrip).includes(pyStrip(text));
    return result(ok, points, "text_exact", { given: text });
  }
  if (typeof text !== "string") throw new TypeError("text must be a string");
  const norm = normalizeText(text);
  const ok = new Set((req(defn, "accepted") as string[]).map(normalizeText)).has(norm);
  return result(ok, points, "text_normalized", { given_normalized: norm });
};

const dropdown: Grader = (_q, defn, points, answer) => {
  const many = pget(defn, "correct_option_ids");
  const ids: any[] = truthy(many) ? many : [req(defn, "correct_option_id")];
  const given = pget(answer.value, "option_id");
  return result(ids.some((i) => pyEq(i, given)), points, "option_id_match", { given, correct: ids });
};

function studentParts(answer: Dict): Geometry[] | null {
  const v = req(answer, "value");
  const ids = has(v, "feature_ids") ? v.feature_ids : [pget(v, "feature_id")];
  const geoms: Dict = truthy(pget(answer, "geometries")) ? answer.geometries : {};
  const parts = (truthy(ids) ? list(ids) : []).map((fid) => (typeof fid === "string" && has(geoms, fid) ? geoms[fid] : null));
  if (!parts.length || parts.some((w) => !truthy(w))) return null;
  return parts.map((w) => readWkt(w));
}

function unaryUnion(geoms: Geometry[]): Geometry {
  return (UnaryUnionOp as unknown as { union(g: Geometry): Geometry }).union(factory.createGeometryCollection(geoms));
}

function linesOfAny(p: Geometry): Geometry[] {
  if (p.getGeometryType() === "MultiLineString") {
    const out: Geometry[] = [];
    for (let i = 0; i < p.getNumGeometries(); i++) out.push(p.getGeometryN(i));
    return out;
  }
  return [p];
}

/** One geometry for comparison: a single part as is, several lines as MULTILINESTRING, polygons as their union. */
export function combine(parts: Geometry[]): Geometry {
  if (parts.length === 1) return computable(parts[0]);
  if (parts.every((p) => p.getGeometryType() === "LineString" || p.getGeometryType() === "MultiLineString")) {
    return factory.createMultiLineString(parts.flatMap(linesOfAny));
  }
  return unaryUnion(parts.map(computable));
}

function studentGeom(answer: Dict): Geometry | null {
  const parts = studentParts(answer);
  return parts && parts.length ? combine(parts) : null;
}

const MULTI = new Set(["GeometryCollection", "MultiPoint", "MultiLineString", "MultiPolygon"]);

/** `getattr(g, "geoms", [g])`. */
export function pointsOf(g: Geometry): Geometry[] {
  if (!MULTI.has(g.getGeometryType())) return [g];
  const out: Geometry[] = [];
  for (let i = 0; i < g.getNumGeometries(); i++) out.push(g.getGeometryN(i));
  return out;
}

const xy = (p: Geometry): [number, number] => {
  if (p.getGeometryType() !== "Point") throw new TypeError(`'${p.getGeometryType()}' object has no attribute 'x'`);
  if (p.isEmpty()) throw new Error("Point is empty");
  return [p.getX(), p.getY()];
};

const geodesic = (g: Geometry, r: Geometry): number => geodesicDistance([xy(g), xy(r)])[0];

/** Several points: closest pairs first, each reference point paired with at most one student point. */
function selectPointsMulti(defn: Dict, points: number, given: Geometry[], refs: Geometry[]): GradeResult {
  const pairs: [number, number, number][] = [];
  given.forEach((g, gi) => refs.forEach((r, ri) => pairs.push([geodesic(g, r), gi, ri])));
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  const usedG = new Set<number>();
  const usedR = new Set<number>();
  const matched: Dict[] = [];
  for (const [d, gi, ri] of pairs) {
    if (!usedG.has(gi) && !usedR.has(ri)) {
      usedG.add(gi);
      usedR.add(ri);
      matched.push({ reference: xy(refs[ri]), given: xy(given[gi]), distance_m: d });
    }
  }
  const extra = given.length - matched.length;
  const missing = refs.length - matched.length;
  const base = { pairs: matched, extra_points: extra, missing_points: missing, given_count: given.length, reference_count: refs.length };
  if (isGraded(defn, "full_m", "zero_m")) {
    const full = pyFloat(req(defn, "full_m"));
    const zero = pyFloat(req(defn, "zero_m"));
    let s = 0;
    for (const m of matched) s += closenessFraction(m.distance_m, full, zero);
    const fraction = s / Math.max(refs.length, given.length);
    return graded(fraction, points, "geodesic_distance_graded_multi", { ...base, full_m: full, zero_m: zero });
  }
  const tol = pyFloat(req(defn, "tolerance_m"));
  for (const m of matched) m.ok = m.distance_m <= tol;
  const nOk = matched.filter((m) => m.ok).length;
  return shareResult(nOk, refs.length, given.length, points, "points_within_tolerance_share",
    { ...base, tolerance_m: tol, correct_objects: nOk });
}

const resolved = (q: Dict): Dict => req(q, "resolved");

const selectPoint: Grader = (q, defn, points, answer) => {
  const parts = studentParts(answer);
  const ref = pget(resolved(q), "reference_wkt");
  if (!parts || !parts.length || ref === null) return new GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה");
  const refs = pointsOf(readWkt(ref));
  const given = parts.flatMap(pointsOf);
  if (given.length > 1 || refs.length > 1) return selectPointsMulti(defn, points, given, refs);
  if (!given.length || !refs.length) throw new RangeError("list index out of range");
  const g = given[0];
  const r = refs[0];
  const d = geodesic(g, r);
  const base = { distance_m: d, metric: "distance_m", metric_value: d, accepted_point: xy(r), given_point: xy(g) };
  if (isGraded(defn, "full_m", "zero_m")) {
    const full = pyFloat(req(defn, "full_m"));
    const zero = pyFloat(req(defn, "zero_m"));
    return graded(closenessFraction(d, full, zero), points, "geodesic_distance_graded", { ...base, full_m: full, zero_m: zero });
  }
  const tol = pyFloat(req(defn, "tolerance_m"));
  return result(d <= tol, points, "geodesic_distance_wgs84", { ...base, tolerance_m: tol });
};

/** shapely `hausdorff_distance` (GEOS DiscreteHausdorffDistance, no densification). */
function hausdorff(a: Geometry, b: Geometry): number {
  return (DiscreteHausdorffDistance as unknown as { distance(a: Geometry, b: Geometry): number }).distance(a, b);
}

/** shapely `buffer(d)` (16 segments per quarter circle, round caps and joins). */
const buffer = (g: Geometry, d: number): Geometry => g.buffer(d, 16);

const drawLine: Grader = (q, defn, points, answer) => {
  const g = studentGeom(answer);
  const ref = pget(resolved(q), "reference_wkt");
  if (g === null || ref === null) return new GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה");
  const r = readWkt(ref);
  if (has(defn, "max_deviation_m")) return linesPerObject(answer, r, defn, points, ref);
  const toLocal = local([g, r]);
  const gl = toLocal(g);
  const rl = toLocal(r);
  if (isGraded(defn, "full_m", "zero_m")) {
    const meanD = meanLineDeviationM(gl, rl);
    const hd = hausdorff(gl, rl);
    const full = pyFloat(req(defn, "full_m"));
    const zero = pyFloat(req(defn, "zero_m"));
    return graded(closenessFraction(meanD, full, zero), points, "mean_deviation_local_aeqd", {
      mean_deviation_m: meanD, hausdorff_m: hd, metric: "mean_deviation_m",
      metric_value: meanD, full_m: full, zero_m: zero, reference_wkt: ref,
      length_given_m: gl.getLength(), length_reference_m: rl.getLength(),
    });
  }
  const buf = pyFloat(req(defn, "buffer_m"));
  const coverage = rl.getLength() ? rl.intersection(buffer(gl, buf)).getLength() / rl.getLength() : 0.0;
  const precision = gl.getLength() ? gl.intersection(buffer(rl, buf)).getLength() / gl.getLength() : 0.0;
  const minCov = pyFloat(req(defn, "min_coverage"));
  const minPrec = pget(defn, "min_precision");
  const ok = coverage >= minCov && (minPrec === null || precision >= pyFloat(minPrec));
  return result(ok, points, "buffer_coverage_local_aeqd", {
    coverage, precision, buffer_m: buf, min_coverage: minCov, min_precision: minPrec, reference_wkt: ref,
  });
};

const drawPolygon: Grader = (q, defn, points, answer) => {
  const g = studentGeom(answer);
  const ref = pget(resolved(q), "reference_wkt");
  if (g === null || ref === null) return new GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה");
  const r = computable(readWkt(ref));
  const parts = studentParts(answer) ?? [];
  if (has(defn, "min_iou") && !isGraded(defn, "full_iou", "zero_iou") && (parts.length > 1 || polysOf(r).length > 1)) {
    return polygonsPerObject(parts, r, defn, points, ref);
  }
  const toLocal = local([g, r]);
  const gl = toLocal(g);
  const rl = toLocal(r);
  const inter = gl.intersection(rl).getArea();
  const union = gl.union(rl).getArea();
  const iou = union ? inter / union : 0.0;
  const areaRatio = rl.getArea() ? gl.getArea() / rl.getArea() : Infinity;
  if (isGraded(defn, "full_iou", "zero_iou")) {
    const full = pyFloat(req(defn, "full_iou"));
    const zero = pyFloat(req(defn, "zero_iou"));
    return graded(closenessFraction(iou, full, zero), points, "iou_graded_local_aeqd", {
      iou, metric: "iou", metric_value: iou, full_iou: full, zero_iou: zero,
      area_given_m2: gl.getArea(), area_reference_m2: rl.getArea(), area_ratio: areaRatio,
      reference_wkt: ref,
    });
  }
  const minIou = pyFloat(req(defn, "min_iou"));
  const maxErr = pget(defn, "max_area_ratio_error");
  const ok = iou >= minIou && (maxErr === null || Math.abs(areaRatio - 1) <= pyFloat(maxErr));
  return result(ok, points, "iou_local_aeqd", {
    iou, min_iou: minIou, area_given_m2: gl.getArea(), area_reference_m2: rl.getArea(),
    area_ratio: areaRatio, max_area_ratio_error: maxErr, reference_wkt: ref,
  });
};

const classify: Grader = (_q, defn, points, answer) => {
  const correct: Dict = req(defn, "correct");
  const given: Dict = pget(answer.value, "classifications", {});
  if (!isDict(given)) throw new TypeError("classifications must be an object");
  const per: Dict = {};
  for (const [pid, cid] of Object.entries(correct)) {
    const g = has(given, pid) ? given[pid] : null;
    per[pid] = { given: g, correct: cid, ok: pyEq(g, cid) };
  }
  const ungraded = Object.keys(given).filter((k) => !has(correct, k)).sort(); // e.g. student-added line points
  const nOk = Object.values(per).filter((v: Dict) => v.ok).length;
  const n = Object.keys(correct).length;
  const details = { points: per, correct_count: nOk, total: n, ungraded_point_ids: ungraded };
  const note = ungraded.length ? "נקודות שהוסיפו הנבחנים אינן נבדקות" : "";
  if (pget(defn, "scoring", "all_or_nothing") === "per_point") {
    const score = (points * nOk) / n;
    const status = nOk === n ? CORRECT : nOk ? PARTIAL : INCORRECT;
    return new GradeResult(status, score, points, "classification_per_point", details, note);
  }
  const ok = nOk === n;
  return new GradeResult(ok ? CORRECT : INCORRECT, ok ? points : 0.0, points, "classification_all_or_nothing", details, note);
};

const numeric: Grader = (q, defn, points, answer) => {
  const v = answer.value;
  const unit = pget(req(q, "config"), "unit");
  const givenUnit = pget(v, "unit");
  if (!pyEq(givenUnit, unit)) {
    return new GradeResult(INCORRECT, 0.0, points, "unit_check", { given_unit: givenUnit, unit }, "יחידת מידה שגויה");
  }
  const expected = pget(resolved(q), "expected_value");
  if (expected === null) {
    const err = pget(q.resolved, "reference_error");
    return new GradeResult(NOT_GRADABLE, 0.0, points, "none", truthy(err) ? err : {}, "ערך הייחוס אינו זמין (למשל חסר מודל גובה)");
  }
  const given = pyFloat(req(v, "value"));
  const diff = Math.abs(given - expected);
  const ta = pget(defn, "tolerance_abs");
  const tr = pget(defn, "tolerance_rel");
  const allowed = Math.max(ta !== null ? pyFloat(ta) : 0.0, tr !== null ? Math.abs(expected) * pyFloat(tr) : 0.0);
  return result(diff <= allowed, points, "numeric_tolerance", {
    given, expected, difference: diff, allowed_difference: allowed,
    tolerance_abs: ta, tolerance_rel: tr, unit,
    reference: pget(q.resolved, "reference_measurement"),
  });
};

/**
 * Symmetric mean distance between two lines (metric CRS): average over points sampled evenly along each line of the
 * distance to the other line.
 */
export function meanLineDeviationM(a: Geometry, b: Geometry, samples = 200): number {
  const oneWay = (src: Geometry, dst: Geometry): number => {
    const length = src.getLength();
    if (length === 0) return src.distance(dst);
    const n = Math.max(2, samples);
    let s = 0;
    for (let i = 0; i < n; i++) s += lineInterpolate(src, (i / (n - 1)) * length).distance(dst);
    return s / n;
  };
  return (oneWay(a, b) + oneWay(b, a)) / 2;
}

// --- accuracy per object (engine 1.4.0) -------------------------------------------------------------

/** Each object an equal share: (correct objects) / max(expected, drawn). */
function shareResult(nOk: number, nRef: number, nGiven: number, points: number, method: string, details: Dict): GradeResult {
  const total = Math.max(nRef, nGiven, 1);
  const fraction = nOk / total;
  const status = fraction >= 1.0 ? CORRECT : fraction > 0 ? PARTIAL : INCORRECT;
  return new GradeResult(status, points * fraction, points, method,
    { ...details, fraction, correct_objects: nOk, expected_count: nRef, given_count: nGiven });
}

/** Pair drawn and expected objects one-to-one, best match first. */
function pairBest(given: Geometry[], refs: Geometry[], metric: (a: Geometry, b: Geometry) => number, lowerIsBetter: boolean): [number, number, number][] {
  const cands: [number, number, number][] = [];
  given.forEach((g, gi) => refs.forEach((r, ri) => cands.push([metric(g, r), gi, ri])));
  const key = (t: [number, number, number]) => (lowerIsBetter ? t[0] : -t[0]);
  cands.sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const usedG = new Set<number>();
  const usedR = new Set<number>();
  const out: [number, number, number][] = [];
  for (const [v, gi, ri] of cands) {
    if (!usedG.has(gi) && !usedR.has(ri)) {
      usedG.add(gi);
      usedR.add(ri);
      out.push([gi, ri, v]);
    }
  }
  return out;
}

const linesOf = (g: Geometry): Geometry[] => splitKinds([g])[1];
const polysOf = (g: Geometry): Geometry[] => splitKinds([computable(g)])[2];

function lineObjects(given: Geometry[], refs: Geometry[], maxDev: number): [number, Dict[]] {
  const toLocal = local([...given, ...refs]);
  const gl = given.map(toLocal);
  const rl = refs.map(toLocal);
  const pairs = pairBest(gl, rl, (a, b) => meanLineDeviationM(a, b), true);
  const rows = pairs.map(([, , v]) => ({ mean_deviation_m: v, ok: v <= maxDev }));
  return [rows.filter((r) => r.ok).length, rows];
}

function polygonIou(a: Geometry, b: Geometry): number {
  const union = a.union(b).getArea();
  return union ? a.intersection(b).getArea() / union : 0.0;
}

function polygonObjects(given: Geometry[], refs: Geometry[], minIou: number): [number, Dict[]] {
  const toLocal = local([...given, ...refs]);
  const gl = given.map((x) => toLocal(computable(x)));
  const rl = refs.map(toLocal);
  const pairs = pairBest(gl, rl, polygonIou, false);
  const rows = pairs.map(([, , v]) => ({ iou: v, ok: v >= minIou }));
  return [rows.filter((r) => r.ok).length, rows];
}

function linesPerObject(answer: Dict, r: Geometry, defn: Dict, points: number, ref: string): GradeResult {
  const given = (studentParts(answer) ?? []).flatMap(linesOf);
  const refs = linesOf(r);
  const maxDev = pyFloat(req(defn, "max_deviation_m"));
  const [nOk, rows] = lineObjects(given, refs, maxDev);
  return shareResult(nOk, refs.length, given.length, points, "lines_within_deviation_share",
    { pairs: rows, max_deviation_m: maxDev, reference_wkt: ref });
}

function polygonsPerObject(parts: Geometry[], r: Geometry, defn: Dict, points: number, ref: string): GradeResult {
  const given = parts.flatMap(polysOf);
  const refs = polysOf(r);
  const minIou = pyFloat(req(defn, "min_iou"));
  const [nOk, rows] = polygonObjects(given, refs, minIou);
  return shareResult(nOk, refs.length, given.length, points, "polygons_overlap_share",
    { pairs: rows, min_iou: minIou, reference_wkt: ref });
}

const KIND_NAMES: Dict = { points: "נקודות", lines: "קווים", polygons: "פוליגונים" };

function mixedPerObject(defn: Dict, points: number, gp: Geometry[], gl: Geometry[], ga: Geometry[],
  rp: Geometry[], rl: Geometry[], ra: Geometry[], ref: string): GradeResult {
  const kinds: Dict = {};
  let nOk = 0;
  let denom = 0;
  const need: Dict = { points: "points_tolerance_m", lines: "lines_max_deviation_m", polygons: "polygons_min_iou" };
  for (const [kind, given, refs] of [["points", gp, rp], ["lines", gl, rl], ["polygons", ga, ra]] as const) {
    if (!given.length && !refs.length) continue;
    denom += Math.max(given.length, refs.length);
    if (!refs.length || !given.length) {
      kinds[kind] = { correct: 0, expected: refs.length, given: given.length };
      continue;
    }
    if (pget(defn, need[kind]) === null) {
      return new GradeResult(NOT_GRADABLE, 0.0, points, "none", { kinds }, `לא הוגדר הדיוק הנדרש ל${KIND_NAMES[kind]}`);
    }
    let ok: number;
    if (kind === "points") {
      const r = selectPointsMulti({ tolerance_m: pyFloat(defn.points_tolerance_m) }, 1.0, [...given], [...refs]);
      ok = r.details.correct_objects;
    } else if (kind === "lines") {
      ok = lineObjects([...given], [...refs], pyFloat(defn.lines_max_deviation_m))[0];
    } else {
      ok = polygonObjects(given.map(computable), [...refs], pyFloat(defn.polygons_min_iou))[0];
    }
    nOk += ok;
    kinds[kind] = { correct: ok, expected: refs.length, given: given.length };
  }
  const fraction = denom ? nOk / denom : 0.0;
  const status = fraction >= 1.0 ? CORRECT : fraction > 0 ? PARTIAL : INCORRECT;
  return new GradeResult(status, points * fraction, points, "mixed_objects_share",
    { kinds, fraction, correct_objects: nOk, objects_total: denom, reference_wkt: ref });
}

export function splitKinds(geoms: Geometry[]): [Geometry[], Geometry[], Geometry[]] {
  const pts: Geometry[] = [];
  const lines: Geometry[] = [];
  const polys: Geometry[] = [];
  const walk = (g: Geometry): void => {
    const t = g.getGeometryType();
    if (MULTI.has(t)) {
      for (let i = 0; i < g.getNumGeometries(); i++) walk(g.getGeometryN(i));
    } else if (t === "Point") pts.push(g);
    else if (t === "LineString") lines.push(g);
    else if (t === "Polygon") polys.push(g);
  };
  for (const g of geoms) walk(g);
  return [pts, lines, polys];
}

const drawMixed: Grader = (q, defn, points, answer) => {
  const parts = studentParts(answer);
  const ref = pget(resolved(q), "reference_wkt");
  if (!parts || !parts.length || ref === null) return new GradeResult(NOT_GRADABLE, 0.0, points, "none", {}, "חסרה גאומטריה לבדיקה");
  const [gp, gl, ga] = splitKinds(parts);
  const [rp, rl, ra] = splitKinds([readWkt(ref)]);
  if (["points_tolerance_m", "lines_max_deviation_m", "polygons_min_iou"].some((k) => has(defn, k))) {
    return mixedPerObject(defn, points, gp, gl, ga, rp, rl, ra, ref);
  }
  const per: Dict = {};
  for (const [kind, given, refs] of [["points", gp, rp], ["lines", gl, rl], ["polygons", ga, ra]] as const) {
    if (!given.length && !refs.length) continue;
    if (!refs.length) {
      per[kind] = { fraction: 0.0, note: "בתשובה יש סוג שאינו בתשובה הצפויה" };
      continue;
    }
    if (!given.length) {
      per[kind] = { fraction: 0.0, note: "חסר בתשובה" };
      continue;
    }
    let fullV: unknown;
    let zeroV: unknown;
    if (kind === "polygons") {
      fullV = pget(defn, "polygons_full_iou");
      zeroV = pget(defn, "polygons_zero_iou");
    } else {
      fullV = pget(defn, `${kind}_full_m`);
      zeroV = pget(defn, `${kind}_zero_m`);
    }
    if (fullV === null || zeroV === null) {
      return new GradeResult(NOT_GRADABLE, 0.0, points, "none", { kinds: per }, `לא הוגדרו ספי ניקוד ל${KIND_NAMES[kind]}`);
    }
    const full = pyFloat(fullV);
    const zero = pyFloat(zeroV);
    if (kind === "points") {
      const r = selectPointsMulti({ full_m: full, zero_m: zero }, 1.0, [...given], [...refs]);
      per[kind] = { fraction: r.details.fraction, pairs: r.details.pairs,
        missing_points: r.details.missing_points, extra_points: r.details.extra_points };
    } else if (kind === "lines") {
      const g = factory.createMultiLineString([...given]);
      const rr = factory.createMultiLineString([...refs]);
      const toLocal = local([g, rr]);
      const meanD = meanLineDeviationM(toLocal(g), toLocal(rr));
      per[kind] = { fraction: closenessFraction(meanD, full, zero), mean_deviation_m: meanD };
    } else {
      const g = unaryUnion(given.map(computable));
      const rr = unaryUnion(refs.map(computable));
      const toLocal = local([g, rr]);
      const gl_ = toLocal(g);
      const rl_ = toLocal(rr);
      const union = gl_.union(rl_).getArea();
      const iou = union ? gl_.intersection(rl_).getArea() / union : 0.0;
      per[kind] = { fraction: closenessFraction(iou, full, zero), iou };
    }
  }
  const vals = Object.values(per) as Dict[];
  let s = 0;
  for (const v of vals) s += v.fraction;
  const fraction = vals.length ? s / vals.length : 0.0;
  return graded(fraction, points, "mixed_by_kind", { kinds: per, reference_wkt: ref });
};

const linePointQuestions: Grader = (q, defn, points, answer) => {
  const remapped = { ...answer, value: { classifications: pget(answer.value, "answers", {}) } };
  return classify(q, defn, points, remapped);
};

const GRADERS: Record<string, Grader> = {
  draw_mixed: drawMixed,
  line_point_questions: linePointQuestions,
  open_text: openText, dropdown, select_point: selectPoint, point_on_line: selectPoint,
  draw_line: drawLine,
  draw_polygon: drawPolygon, classify_points: classify, classify_line_points: classify,
  numeric_measurement: numeric,
};

/** Grade every question of a submission snapshot → {question_id: result dict}. */
export function gradeSnapshot(snapshot: Dict): Record<string, Dict> {
  const out: Record<string, Dict> = {};
  const answers: Dict = req(snapshot, "answers");
  for (const [qid, q] of Object.entries(req(snapshot, "questions") as Dict)) {
    out[qid] = grade(q, has(answers, qid) ? answers[qid] : null).toDict();
  }
  return out;
}
