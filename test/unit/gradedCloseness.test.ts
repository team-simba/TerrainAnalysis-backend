/** Graded ("by closeness") scoring: full / zero thresholds, linear in between, never defaulted. */
import { describe, expect, it } from "vitest";

import { lineString, point, polygon, writeWkt, type Geometry } from "../../src/services/geometry/core.js";
import * as ge from "../../src/services/grading/engine.js";

const M = 1 / 111_320; // ~1 m in degrees of latitude

function approx(actual: number, expected: number, abs?: number): void {
  const tol = abs !== undefined ? abs : Math.max(1e-6 * Math.abs(expected), 1e-12);
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected} ± ${tol}`).toBeLessThanOrEqual(tol);
}

function _q(qtype: string, grading: Record<string, any>, ref: Geometry, points = 10.0) {
  return { type: qtype, config: {}, grading, points, resolved: { reference_wkt: writeWkt(ref) } };
}

function _a(geom: Geometry) {
  return { status: "CONFIRMED", value: { feature_id: "f" }, geometries: { f: writeWkt(geom) } };
}

it("closeness fraction", () => {
  expect(ge.closenessFraction(5, 10, 50)).toBe(1.0);
  approx(ge.closenessFraction(30, 10, 50), 0.5);
  expect(ge.closenessFraction(60, 10, 50)).toBe(0.0);
  approx(ge.closenessFraction(0.8, 0.9, 0.5), 0.75); // higher is better (IoU)
});

describe.each(["select_point", "point_on_line"])("point graded %s", (qtype) => {
  it("grades by distance", () => {
    const ref = point(35.0, 32.6);
    const g = { accepted_point: { lon: 35.0, lat: 32.6 }, full_m: 10, zero_m: 50 };
    const q = _q(qtype, g, ref);
    expect(ge.grade(q, _a(point(35.0, 32.6 + 5 * M))).status).toBe(ge.CORRECT);
    const r = ge.grade(q, _a(point(35.0, 32.6 + 30 * M)));
    expect(r.status).toBe(ge.PARTIAL);
    approx(r.score, 5.0, 0.1);
    expect(r.details.metric).toBe("distance_m");
    expect(ge.grade(q, _a(point(35.0, 32.6 + 80 * M))).score).toBe(0.0);
  });
});

it("line graded mean deviation", () => {
  const ref = lineString([[35.0, 32.6], [35.01, 32.6]]);
  const g = { reference_wkt: writeWkt(ref), full_m: 5, zero_m: 45 };
  const q = _q("draw_line", g, ref);
  const near = lineString([[35.0, 32.6 + 2 * M], [35.01, 32.6 + 2 * M]]);
  const mid = lineString([[35.0, 32.6 + 25 * M], [35.01, 32.6 + 25 * M]]);
  expect(ge.grade(q, _a(near)).status).toBe(ge.CORRECT);
  const r = ge.grade(q, _a(mid));
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.details.mean_deviation_m, 25, 0.5);
  approx(r.score, 5.0, 0.2);
});

it("polygon graded iou", () => {
  const ref = polygon([[35.0, 32.6], [35.01, 32.6], [35.01, 32.61], [35.0, 32.61]]);
  const g = { reference_wkt: writeWkt(ref), full_iou: 0.9, zero_iou: 0.5 };
  const q = _q("draw_polygon", g, ref);
  expect(ge.grade(q, _a(ref)).status).toBe(ge.CORRECT);
  const half = polygon([[35.0, 32.6], [35.007, 32.6], [35.007, 32.61], [35.0, 32.61]]); // IoU ≈ 0.7
  const r = ge.grade(q, _a(half));
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.details.iou, 0.7, 0.01);
  approx(r.score, 5.0, 0.3);
});

describe.each([
  ["select_point", { accepted_point: { lon: 0, lat: 0 }, full_m: 10 }], // zero missing
  ["select_point", { accepted_point: { lon: 0, lat: 0 }, full_m: 50, zero_m: 10 }], // inverted
  ["draw_polygon", { reference_wkt: "POINT(0 0)", full_iou: 0.5, zero_iou: 0.9 }],
  ["draw_line", { reference_wkt: "POINT(0 0)", zero_m: 9 }],
] as [string, Record<string, any>][])("incomplete graded definition %s", (qtype, defn) => {
  it("is refused", () => {
    expect(() => ge.validateDefinition(qtype, defn, {})).toThrow(ge.GradingDefinitionError);
  });
});

it("pass/fail definitions still work", () => {
  const ref = point(35.0, 32.6);
  const q = _q("select_point", { accepted_point: { lon: 35.0, lat: 32.6 }, tolerance_m: 20 }, ref);
  expect(ge.grade(q, _a(point(35.0, 32.6 + 10 * M))).status).toBe(ge.CORRECT);
  expect(ge.grade(q, _a(point(35.0, 32.6 + 30 * M))).status).toBe(ge.INCORRECT);
});
