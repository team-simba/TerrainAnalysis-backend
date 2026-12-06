/**
 * DEMO exercise for the synthetic DEMO area – exercises every question type (port of `services/exercises/demo.py`).
 *
 * Grading definitions here are written by the DEMO "author" for software testing only; they are not professional
 * thresholds.
 */
import type { ExerciseDoc, GeoFeatureDoc, SimulationAreaDoc } from "../../db/models.js";
import { find, get, ins } from "../../db/mongo.js";
import { getHandle } from "../datasets/registry.js";
import {
  classifyContainment,
  lineInterpolate,
  lineProject,
  readWkt,
  snapToLine,
  toGeojson,
  writeWkt,
  type Geometry,
} from "../geometry/core.js";
import { Context, slope } from "../measurement/engine.js";
import * as d from "./definitions.js";

export const LINE_LABEL = "ציר תנועה ראשי";
export const LINE_POINTS: [string, number, number][] = [
  ["נקודת ציון א", 0.02, 0.02],
  ["נקודת ציון ב", 0.0325, 0.0275],
  ["נקודת ציון ג", 0.05, 0.0375],
];

async function byLabel(areaId: string): Promise<Record<string, GeoFeatureDoc>> {
  const out: Record<string, GeoFeatureDoc> = {};
  for (const f of await find("geo_features", { simulation_area_id: areaId })) out[f.label] = f;
  return out;
}

/** Correct uphill/downhill/flat answers derived from the DEMO DEM along the line direction. */
async function linePointTruth(area: SimulationAreaDoc, line: Geometry, lpIds: string[]): Promise<Record<string, string>> {
  const ds = area.dataset_id ? await get("datasets", area.dataset_id) : null;
  const handle = ds ? await getHandle(ds, "elevation") : null;
  if (handle === null) return {};
  const ctx = new Context(ds, handle);
  const delta = 25.0 / 111_320.0; // ~25 m in degrees along the line (DEMO near the equator)
  const truth: Record<string, string> = {};
  const length = line.getLength();
  for (const fid of lpIds) {
    const p = readWkt((await get("geo_features", fid))!.geometry_wkt!);
    const t = lineProject(line, p);
    const a = lineInterpolate(line, Math.max(t - delta, 0));
    const b = lineInterpolate(line, Math.min(t + delta, length));
    const pct = (await slope(ctx, [a.getX(), a.getY()], [b.getX(), b.getY()])).value!;
    truth[fid] = pct > 2 ? "uphill" : pct < -2 ? "downhill" : "flat";
  }
  return truth;
}

const need = (feats: Record<string, GeoFeatureDoc>, label: string): GeoFeatureDoc => {
  const f = feats[label];
  if (!f) throw new Error(`KeyError: '${label}'`);
  return f;
};

export async function buildDemoExercise(area: SimulationAreaDoc): Promise<ExerciseDoc> {
  const feats = await byLabel(area._id);
  const line = need(feats, LINE_LABEL);
  const shape = readWkt(line.geometry_wkt!);
  const areaGeom = readWkt(area.geometry_wkt);
  const lpIds: string[] = [];
  for (const [i, [label, lon, lat]] of LINE_POINTS.entries()) {
    const snap = snapToLine(shape, lon, lat);
    const wkt = writeWkt(snap.point);
    const f = await ins("geo_features", {
      role: "reference", label, geometry_type: "Point", original_wkt: wkt, source_crs: "EPSG:4326",
      geometry_wkt: wkt, geometry_geojson: toGeojson(snap.point), validity: "VALID",
      validation_messages: [], containment: classifyContainment(areaGeom, snap.point),
      parent_feature_id: line._id, simulation_area_id: area._id,
      properties: { kind: "line_point", sequence: i + 1, distance_along_m: snap.along_m, snap_offset_m: 0.0,
        question_id: null, answer_state: null, source: "DEMO exercise author" },
    });
    lpIds.push(f._id);
  }

  const truth = await linePointTruth(area, shape, lpIds);
  const terrainOpts = [{ id: "uphill", label: "עלייה" }, { id: "downhill", label: "ירידה" }, { id: "flat", label: "מישורי" }];
  const spring = need(feats, "מעיין");
  const north = need(feats, "נקודת תצפית צפונית");
  const south = need(feats, "נקודת תצפית דרומית");
  const ex = d.ExerciseIn.parse({
    name: "[DEMO] תרגיל היכרות עם כלי השטח",
    description: "תרגיל הדגמה סינתטי המכסה את כל סוגי השאלות. אינו מבוסס על שטח אמיתי.",
    simulation_area_id: area._id,
    reference_feature_ids: [spring._id, line._id],
    questions: [
      { key: "q_text", type: "open_text", title: "תיאור השטח",
        prompt: "תארו במילים את אופי השטח בין נקודת התצפית הצפונית לדרומית.",
        grading: { mode: "manual" } },
      { key: "q_dropdown", type: "dropdown", title: "אובייקט מחוץ לתיחום",
        prompt: "איזה מהאובייקטים הבאים נמצא מחוץ לתיחום אזור הסימולציה?",
        options: [{ id: "spring", label: "מעיין" }, { id: "outside_point", label: "נקודה מחוץ לתיחום" },
          { id: "grove", label: "חורשה" }],
        grading: { correct_option_id: "outside_point" } },
      { key: "q_point", type: "select_point", title: "סימון המעיין",
        prompt: "סמנו על המפה את מיקום המעיין.",
        instructions: "הפעילו את כלי הנקודה ולחצו על המיקום. ניתן לגרור את הנקודה לתיקון.",
        target: { lon: 0.025, lat: 0.03, label: "אזור המעיין" },
        grading: { accepted_feature_id: spring._id, tolerance_m: 50, source: "DEMO author" } },
      { key: "q_line", type: "draw_line", title: "ציר תנועה מוצע",
        prompt: "שרטטו ציר תנועה מהמעיין אל נקודת התצפית הצפונית.",
        grading: { reference_wkt: "LINESTRING (0.025 0.03, 0.03 0.05)", buffer_m: 100,
          min_coverage: 0.8, source: "DEMO author" } },
      { key: "q_polygon", type: "draw_polygon", title: "תיחום החורשה",
        prompt: "סמנו פוליגון סביב שטח החורשה.",
        grading: { reference_feature_id: need(feats, "חורשה")._id, min_iou: 0.5, source: "DEMO author" } },
      { key: "q_classify", type: "classify_points", title: "סיווג נקודות",
        prompt: "סווגו כל נקודה לפי סוג השטח שבו היא נמצאת.",
        options: [{ id: "ridge", label: "רכס" }, { id: "valley", label: "עמק" }, { id: "slope", label: "מדרון" }],
        point_feature_ids: [north._id, south._id, spring._id],
        grading: { correct: { [north._id]: "ridge", [south._id]: "slope", [spring._id]: "valley" },
          scoring: "per_point", source: "DEMO author" } },
      { key: "q_line_points", type: "classify_line_points", title: "שיפוע לאורך הציר",
        prompt: "לכל נקודה על ציר התנועה הראשי – האם הציר עולה, יורד או מישורי בכיוון ההתקדמות?",
        instructions: "ניתן להוסיף נקודות נוספות על הציר ולסווג גם אותן.",
        options: terrainOpts, line_feature_id: line._id, line_point_ids: lpIds,
        allow_student_line_points: true, max_student_line_points: 5,
        grading: { correct: truth, scoring: "per_point",
          source: "DEMO DEM, slope ±25 m around each point, |slope| < 2 % = flat" } },
      { key: "q_numeric", type: "numeric_measurement", title: "גובה נקודת התצפית",
        prompt: "מהו גובה נקודת התצפית הצפונית (במטרים)?",
        instructions: "השתמשו בכלי המדידה. ערך המדידה ניתן להעתקה לתשובה.",
        unit: "m", measurement_kind: "elevation",
        target: { lon: 0.03, lat: 0.05, label: "נקודת התצפית הצפונית" },
        grading: { reference_measurement: { kind: "elevation", point: { lon: 0.03, lat: 0.05 } },
          tolerance_abs: 5, source: "DEMO author" } },
    ],
  });
  await d.validateDefinition(ex);
  const e = await ins("exercises", {
    name: ex.name, description: ex.description, simulation_area_id: area._id,
    dataset_id: area.dataset_id ?? null, status: "PUBLISHED", current_version: 1,
  });
  await d.createVersion(e, ex, area);
  return e;
}
