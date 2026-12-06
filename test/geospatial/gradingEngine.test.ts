/**
 * Grading engine unit tests with independently derived expectations (port of tests/geospatial/test_grading_engine.py).
 *
 * Near the equator 1e-4 deg of longitude = a*pi/180*1e-4 = 11.1319 m (WGS84 a = 6378137 m).
 */
import { describe, expect, it } from "vitest";

import * as ge from "../../src/services/grading/engine.js";

const DEG = (6378137 * Math.PI) / 180; // metres per degree of longitude on the equator

/** pytest.approx: relative 1e-6 (or the given absolute tolerance). */
function approx(actual: number, expected: number, abs?: number): void {
  const tol = abs !== undefined ? abs : Math.max(1e-6 * Math.abs(expected), 1e-12);
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected} ± ${tol}`).toBeLessThanOrEqual(tol);
}

function q(type: string, grading: Record<string, any>, config?: Record<string, any> | null, resolved?: Record<string, any> | null, points = 2.0) {
  return { type, grading, config: config ?? {}, resolved: resolved ?? {}, points };
}

function ans(value: Record<string, any>, geoms?: Record<string, string> | null, status = "CONFIRMED") {
  return { status, value, geometries: geoms ?? {} };
}

const OPTS = { options: [{ id: "a", label: "A" }, { id: "b", label: "B" }, { id: "c", label: "C" }] };

it("text normalization hebrew", () => {
  expect(ge.normalizeText("  שָׁלוֹם,  עוֹלָם! ")).toBe("שלום עולם");
  expect(ge.normalizeText("Hello   WORLD.")).toBe("hello world");
});

it("open text modes", () => {
  let r = ge.grade(q("open_text", { mode: "normalized", accepted: ["עמק יזרעאל"] }), ans({ text: "עֵמֶק  יזרעאל." }));
  expect(r.status === ge.CORRECT && r.score === 2.0).toBe(true);
  r = ge.grade(q("open_text", { mode: "exact", accepted: ["עמק יזרעאל"] }), ans({ text: "עמק  יזרעאל" }));
  expect(r.status).toBe(ge.INCORRECT);
  r = ge.grade(q("open_text", { mode: "manual" }), ans({ text: "x" }));
  expect(r.status === ge.PENDING_MANUAL && r.score === 0).toBe(true);
});

it("dropdown by stable id", () => {
  const g = { correct_option_id: "b" };
  expect(ge.grade(q("dropdown", g, OPTS), ans({ option_id: "b" })).status).toBe(ge.CORRECT);
  expect(ge.grade(q("dropdown", g, OPTS), ans({ option_id: "a" })).status).toBe(ge.INCORRECT);
  expect(ge.grade(q("dropdown", { correct_option_ids: ["a", "c"] }, OPTS), ans({ option_id: "c" })).status).toBe(ge.CORRECT);
});

describe.each([
  [50, ge.CORRECT],
  [40, ge.INCORRECT],
])("point geodesic tolerance %s", (tol, expected) => {
  it("grades", () => {
    const r = ge.grade(
      q("select_point", { accepted_point: { lon: 0, lat: 0 }, tolerance_m: tol }, null, { reference_wkt: "POINT (0 0)" }),
      ans({ feature_id: "f" }, { f: "POINT (0.0004 0)" }),
    );
    expect(r.status).toBe(expected);
    approx(r.details.distance_m, DEG * 0.0004, 1e-6); // 44.5278 m
  });
});

const REF_LINE = "LINESTRING (0 0, 0.01 0)";

describe.each([
  [REF_LINE, 10, 1.0],
  ["LINESTRING (0 0.0005, 0.01 0.0005)", 50, 0.0], // ~55.3 m away
  ["LINESTRING (0 0.0005, 0.01 0.0005)", 60, 1.0],
  ["LINESTRING (0 0, 0.005 0)", 10, 0.5], // covers half of the reference
])("line coverage %s buffer %s", (student, buffer, cov) => {
  it("grades", () => {
    const g = { reference_wkt: REF_LINE, buffer_m: buffer, min_coverage: 0.9 };
    const r = ge.grade(q("draw_line", g, null, { reference_wkt: REF_LINE }), ans({ feature_id: "f" }, { f: student }));
    approx(r.details.coverage, cov, 0.01);
    expect(r.status).toBe(cov >= 0.9 ? ge.CORRECT : ge.INCORRECT);
  });
});

it("line precision rejects long detours", () => {
  const student = "LINESTRING (0 0, 0.01 0, 0.01 0.01)"; // covers the reference, then wanders off
  const g = { reference_wkt: REF_LINE, buffer_m: 20, min_coverage: 0.9, min_precision: 0.9 };
  const r = ge.grade(q("draw_line", g, null, { reference_wkt: REF_LINE }), ans({ feature_id: "f" }, { f: student }));
  approx(r.details.coverage, 1.0, 1e-3);
  // inside = whole first leg (equator, 0.01 deg) + 20 m of the meridian leg; total = both legs
  const east = DEG * 0.01;
  const north = 110574.389 * 0.01;
  approx(r.details.precision, (east + 20) / (east + north), 1e-3);
  expect(r.status).toBe(ge.INCORRECT);
});

it("polygon iou", () => {
  const ref = "POLYGON ((0 0, 0.01 0, 0.01 0.01, 0 0.01, 0 0))";
  const half = "POLYGON ((0.005 0, 0.015 0, 0.015 0.01, 0.005 0.01, 0.005 0))"; // shifted by half: IoU = 1/3
  const g = { reference_wkt: ref, min_iou: 0.3 };
  const r = ge.grade(q("draw_polygon", g, null, { reference_wkt: ref }), ans({ feature_id: "f" }, { f: half }));
  approx(r.details.iou, 1 / 3, 1e-3);
  expect(r.status).toBe(ge.CORRECT);
  const g2 = { reference_wkt: ref, min_iou: 0.3, max_area_ratio_error: 0.1 };
  const big = "POLYGON ((0 0, 0.02 0, 0.02 0.01, 0 0.01, 0 0))"; // IoU 0.5, area ratio 2
  const r2 = ge.grade(q("draw_polygon", g2, null, { reference_wkt: ref }), ans({ feature_id: "f" }, { f: big }));
  approx(r2.details.area_ratio, 2.0, 1e-3);
  expect(r2.status).toBe(ge.INCORRECT);
});

it("classification scoring", () => {
  const cfg = { ...OPTS, point_feature_ids: ["p1", "p2", "p3"] };
  const g: Record<string, any> = { correct: { p1: "a", p2: "b", p3: "c" }, scoring: "per_point" };
  const given = { classifications: { p1: "a", p2: "b", p3: "a" } };
  let r = ge.grade(q("classify_points", g, cfg, null, 3), ans(given));
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.score, 2.0);
  g.scoring = "all_or_nothing";
  r = ge.grade(q("classify_points", g, cfg, null, 3), ans(given));
  expect(r.status === ge.INCORRECT && r.score === 0).toBe(true);
});

it("line points student added reported ungraded", () => {
  const cfg = { ...OPTS, line_point_ids: ["l1"] };
  const r = ge.grade(q("classify_line_points", { correct: { l1: "a" } }, cfg), ans({ classifications: { l1: "a", student_pt: "b" } }));
  expect(r.status).toBe(ge.CORRECT);
  expect(r.details.ungraded_point_ids).toEqual(["student_pt"]);
});

it("numeric tolerances and unit", () => {
  const cfg = { unit: "m" };
  const g = { correct_value: 100.0, tolerance_abs: 2 };
  const res = { expected_value: 100.0 };
  expect(ge.grade(q("numeric_measurement", g, cfg, res), ans({ value: 101.9, unit: "m" })).status).toBe(ge.CORRECT);
  expect(ge.grade(q("numeric_measurement", g, cfg, res), ans({ value: 102.1, unit: "m" })).status).toBe(ge.INCORRECT);
  const gRel = { correct_value: 100.0, tolerance_rel: 0.05 };
  expect(ge.grade(q("numeric_measurement", gRel, cfg, res), ans({ value: 104.9, unit: "m" })).status).toBe(ge.CORRECT);
  expect(ge.grade(q("numeric_measurement", g, cfg, res), ans({ value: 100, unit: "percent" })).status).toBe(ge.INCORRECT);
});

it("no invented thresholds", () => {
  // missing tolerance / buffer / definition → NOT_GRADABLE, never guessed
  expect(ge.grade(q("select_point", { accepted_point: { lon: 0, lat: 0 } }, null, { reference_wkt: "POINT (0 0)" }),
    ans({ feature_id: "f" }, { f: "POINT (0 0)" })).status).toBe(ge.NOT_GRADABLE);
  expect(ge.grade(q("numeric_measurement", { correct_value: 1 }, { unit: "m" }, { expected_value: 1 }),
    ans({ value: 1, unit: "m" })).status).toBe(ge.NOT_GRADABLE);
  expect(ge.grade(q("draw_line", { reference_wkt: REF_LINE, min_coverage: 0.5 }, null, { reference_wkt: REF_LINE }),
    ans({ feature_id: "f" }, { f: REF_LINE })).status).toBe(ge.NOT_GRADABLE);
  expect(ge.grade(q("dropdown", {}, OPTS), ans({ option_id: "a" })).status).toBe(ge.NOT_GRADABLE);
});

it("unconfirmed is unanswered", () => {
  const r = ge.grade(q("dropdown", { correct_option_id: "a" }, OPTS), ans({ option_id: "a" }, null, "DRAFT"));
  expect(r.status === ge.UNANSWERED && r.score === 0).toBe(true);
  expect(ge.grade(q("dropdown", { correct_option_id: "a" }, OPTS), null).status).toBe(ge.UNANSWERED);
});

it("definition validation", () => {
  expect(() => ge.validateDefinition("dropdown", { correct_option_id: "zz" }, OPTS)).toThrow(ge.GradingDefinitionError);
  expect(() => ge.validateDefinition("classify_points", { correct: { p9: "a" } }, { ...OPTS, point_feature_ids: ["p1"] }))
    .toThrow(ge.GradingDefinitionError);
  expect(() => ge.validateDefinition("draw_polygon", { reference_wkt: "POLYGON EMPTY", min_iou: 1.5 }, {}))
    .toThrow(ge.GradingDefinitionError);
  ge.validateDefinition("open_text", {}, {}); // empty = not auto-gradable (allowed)
});

it("determinism", () => {
  const ref = "POLYGON ((0 0, 0.01 0, 0.01 0.01, 0 0))";
  const qq = q("draw_polygon", { reference_wkt: ref, min_iou: 0.5 }, null, { reference_wkt: ref });
  const a = ans({ feature_id: "f" }, { f: "POLYGON ((0 0, 0.011 0, 0.011 0.01, 0 0))" });
  expect(ge.grade(qq, a).toDict()).toEqual(ge.grade(qq, a).toDict());
});
