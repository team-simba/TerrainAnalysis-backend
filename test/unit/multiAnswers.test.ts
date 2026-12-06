/** Answers made of several objects (question config "multiple") and self-intersecting polygons (engine 1.2.0). */
import { expect, it } from "vitest";

import { factory, isValidGeometry, lineString, point, polygon, writeWkt, type Geometry } from "../../src/services/geometry/core.js";
import * as ge from "../../src/services/grading/engine.js";

const M = 1 / 111_320; // ~1 m in degrees of latitude

function approx(actual: number, expected: number, abs?: number): void {
  const tol = abs !== undefined ? abs : Math.max(1e-6 * Math.abs(expected), 1e-12);
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected} ± ${tol}`).toBeLessThanOrEqual(tol);
}

function _q(qtype: string, grading: Record<string, any>, ref: Geometry, points = 10.0): Record<string, any> {
  return { type: qtype, config: { multiple: true }, grading, points, resolved: { reference_wkt: writeWkt(ref) } };
}

function _a(...geoms: Geometry[]) {
  const ids = geoms.map((_, i) => `f${i}`);
  return { status: "CONFIRMED", value: { feature_ids: ids }, geometries: Object.fromEntries(ids.map((id, i) => [id, writeWkt(geoms[i])])) };
}

const multiPoint = (pts: [number, number][]) => factory.createMultiPoint(pts.map(([x, y]) => point(x, y)));
const multiLine = (lines: [number, number][][]) => factory.createMultiLineString(lines.map((l) => lineString(l)));

const REFS = multiPoint([[35.0, 32.6], [35.01, 32.6], [35.02, 32.6]]);

it("points accuracy: each point an equal share", () => {
  // 1.4.0: every expected point is judged on its own (within the tolerance) – an equal share each
  const q = _q("select_point", { accepted_feature_ids: ["a", "b", "c"], tolerance_m: 10 }, REFS);
  const near = [35.02, 35.0, 35.01].map((x) => point(x, 32.6 + 3 * M)); // any order
  expect(ge.grade(q, _a(...near)).status).toBe(ge.CORRECT);
  let r = ge.grade(q, _a(...near.slice(0, 2))); // one missing → 2 of 3
  expect(r.status === ge.PARTIAL && r.details.missing_points === 1).toBe(true);
  approx(r.score, (10 * 2) / 3);
  r = ge.grade(q, _a(...near, point(35.03, 32.6))); // one extra → 3 of 4
  expect(r.status === ge.PARTIAL && r.details.extra_points === 1).toBe(true);
  approx(r.score, (10 * 3) / 4);
  // two answers at the same reference point cover only one reference
  r = ge.grade(q, _a(point(35.0, 32.6), point(35.0, 32.6 + M), point(35.01, 32.6)));
  expect(r.details.correct_objects === 2 && r.status === ge.PARTIAL).toBe(true);
  const far = [35.0, 35.01, 35.02].map((x) => point(x, 32.65));
  expect(ge.grade(q, _a(...far)).status).toBe(ge.INCORRECT);
});

it("points graded: share per point", () => {
  const q = _q("select_point", { accepted_feature_ids: ["a", "b", "c"], full_m: 10, zero_m: 50 }, REFS);
  let r = ge.grade(q, _a(point(35.0, 32.6), point(35.01, 32.6))); // 2 of 3 exact
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.score, (10 * 2) / 3);
  r = ge.grade(q, _a(point(35.0, 32.6), point(35.01, 32.6), point(35.02, 32.6), point(35.05, 32.6)));
  approx(r.score, (10 * 3) / 4); // an extra point dilutes the score
});

it("lines compared together", () => {
  const ref = multiLine([[[35.0, 32.6], [35.01, 32.6]], [[35.0, 32.61], [35.01, 32.61]]]);
  const q = _q("draw_line", { reference_wkt: writeWkt(ref), buffer_m: 10, min_coverage: 0.9 }, ref);
  const a = lineString([[35.0, 32.6 + 2 * M], [35.01, 32.6]]);
  const b = lineString([[35.0, 32.61], [35.01, 32.61 + 2 * M]]);
  expect(ge.grade(q, _a(a, b)).status).toBe(ge.CORRECT);
  expect(ge.grade(q, _a(a)).status).toBe(ge.INCORRECT); // half the reference is not covered
});

it("polygons: each an equal share", () => {
  const left = polygon([[35.0, 32.6], [35.01, 32.6], [35.01, 32.61], [35.0, 32.61]]);
  const right = polygon([[35.02, 32.6], [35.03, 32.6], [35.03, 32.61], [35.02, 32.61]]);
  const ref = left.union(right);
  const q = _q("draw_polygon", { reference_wkt: writeWkt(ref), min_iou: 0.9 }, ref);
  expect(ge.grade(q, _a(left, right)).status).toBe(ge.CORRECT);
  const r = ge.grade(q, _a(left)); // one of two areas
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.score, 5.0);
});

it("lines accuracy by mean deviation", () => {
  const ref = multiLine([[[35.0, 32.6], [35.01, 32.6]], [[35.0, 32.61], [35.01, 32.61]]]);
  const q = _q("draw_line", { reference_wkt: writeWkt(ref), max_deviation_m: 10 }, ref);
  const a = lineString([[35.0, 32.6 + 3 * M], [35.01, 32.6 + 3 * M]]);
  const b = lineString([[35.0, 32.61], [35.01, 32.61]]);
  expect(ge.grade(q, _a(a, b)).status).toBe(ge.CORRECT);
  const off = lineString([[35.0, 32.61 + 50 * M], [35.01, 32.61 + 50 * M]]); // 50 m off
  const r = ge.grade(q, _a(a, off));
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.score, 5.0);
});

it("mixed accuracy per object", () => {
  const ref = factory.createGeometryCollection([point(35.0, 32.6), lineString([[35.0, 32.6], [35.01, 32.6]])]);
  const q = { type: "draw_mixed", config: {}, points: 10.0, resolved: { reference_wkt: writeWkt(ref) },
    grading: { reference_wkt: writeWkt(ref), points_tolerance_m: 10, lines_max_deviation_m: 10 } as Record<string, any> };
  const full = ge.grade(q, _a(point(35.0, 32.6), lineString([[35.0, 32.6], [35.01, 32.6]])));
  expect(full.status).toBe(ge.CORRECT);
  const half = ge.grade(q, _a(point(35.0, 32.6))); // the line is missing
  expect(half.status).toBe(ge.PARTIAL);
  approx(half.score, 5.0);
  const q2 = { ...q, grading: { reference_wkt: writeWkt(ref), points_tolerance_m: 10 } }; // no accuracy for lines
  expect(ge.grade(q2, _a(point(35.0, 32.6), lineString([[35.0, 32.6], [35.01, 32.6]]))).status).toBe(ge.NOT_GRADABLE);
});

it("self-intersecting polygon graded by enclosed area", () => {
  const bowtie = polygon([[35.0, 32.6], [35.01, 32.61], [35.01, 32.6], [35.0, 32.61]]);
  expect(isValidGeometry(bowtie)).toBe(false);
  const ref = polygon([[35.0, 32.6], [35.01, 32.6], [35.01, 32.61], [35.0, 32.61]]);
  const q = _q("draw_polygon", { reference_wkt: writeWkt(ref), full_iou: 1.0, zero_iou: 0.0 }, ref);
  const r = ge.grade({ ...q, config: {} }, { status: "CONFIRMED", value: { feature_id: "f" }, geometries: { f: writeWkt(bowtie) } });
  expect(r.status).toBe(ge.PARTIAL);
  approx(r.details.iou, 0.5, 0.01); // the two triangles
});

it("single answers unchanged", () => {
  const ref = point(35.0, 32.6);
  const q = { type: "select_point", config: {}, grading: { accepted_point: { lon: 35.0, lat: 32.6 }, tolerance_m: 10 },
    points: 1.0, resolved: { reference_wkt: writeWkt(ref) } };
  const r = ge.grade(q, { status: "CONFIRMED", value: { feature_id: "f" }, geometries: { f: writeWkt(ref) } });
  expect(r.status === ge.CORRECT && r.method === "geodesic_distance_wgs84").toBe(true);
});
