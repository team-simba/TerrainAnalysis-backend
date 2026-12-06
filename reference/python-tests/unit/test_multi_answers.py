"""Answers made of several objects (question config "multiple") and self-intersecting polygons (engine 1.2.0)."""

from __future__ import annotations

import pytest
from shapely import geometrycollections as shapely_gc
from shapely.geometry import LineString, MultiLineString, MultiPoint, Point, Polygon

from app.services.grading import engine as ge

M = 1 / 111_320  # ~1 m in degrees of latitude


def _q(qtype: str, grading: dict, ref, points: float = 10.0) -> dict:
    return {"type": qtype, "config": {"multiple": True}, "grading": grading, "points": points,
            "resolved": {"reference_wkt": ref.wkt}}


def _a(*geoms) -> dict:
    ids = [f"f{i}" for i in range(len(geoms))]
    return {"status": "CONFIRMED", "value": {"feature_ids": ids},
            "geometries": {i: g.wkt for i, g in zip(ids, geoms, strict=True)}}


REFS = MultiPoint([(35.0, 32.6), (35.01, 32.6), (35.02, 32.6)])


def test_points_accuracy_each_point_an_equal_share():
    """1.4.0: every expected point is judged on its own (within the tolerance) – an equal share each."""
    q = _q("select_point", {"accepted_feature_ids": ["a", "b", "c"], "tolerance_m": 10}, REFS)
    near = [Point(x, 32.6 + 3 * M) for x in (35.02, 35.0, 35.01)]  # any order
    assert ge.grade(q, _a(*near)).status == ge.CORRECT
    r = ge.grade(q, _a(*near[:2]))  # one missing → 2 of 3
    assert r.status == ge.PARTIAL and r.details["missing_points"] == 1 and r.score == pytest.approx(10 * 2 / 3)
    r = ge.grade(q, _a(*near, Point(35.03, 32.6)))  # one extra → 3 of 4
    assert r.status == ge.PARTIAL and r.details["extra_points"] == 1 and r.score == pytest.approx(10 * 3 / 4)
    # two answers at the same reference point cover only one reference
    r = ge.grade(q, _a(Point(35.0, 32.6), Point(35.0, 32.6 + M), Point(35.01, 32.6)))
    assert r.details["correct_objects"] == 2 and r.status == ge.PARTIAL
    far = [Point(x, 32.65) for x in (35.0, 35.01, 35.02)]
    assert ge.grade(q, _a(*far)).status == ge.INCORRECT


def test_points_graded_share_per_point():
    q = _q("select_point", {"accepted_feature_ids": ["a", "b", "c"], "full_m": 10, "zero_m": 50}, REFS)
    r = ge.grade(q, _a(Point(35.0, 32.6), Point(35.01, 32.6)))  # 2 of 3 exact
    assert r.status == ge.PARTIAL and r.score == pytest.approx(10 * 2 / 3)
    r = ge.grade(q, _a(Point(35.0, 32.6), Point(35.01, 32.6), Point(35.02, 32.6), Point(35.05, 32.6)))
    assert r.score == pytest.approx(10 * 3 / 4)  # an extra point dilutes the score


def test_lines_compared_together():
    ref = MultiLineString([[(35.0, 32.6), (35.01, 32.6)], [(35.0, 32.61), (35.01, 32.61)]])
    q = _q("draw_line", {"reference_wkt": ref.wkt, "buffer_m": 10, "min_coverage": 0.9}, ref)
    a, b = LineString([(35.0, 32.6 + 2 * M), (35.01, 32.6)]), LineString([(35.0, 32.61), (35.01, 32.61 + 2 * M)])
    assert ge.grade(q, _a(a, b)).status == ge.CORRECT
    assert ge.grade(q, _a(a)).status == ge.INCORRECT  # half the reference is not covered


def test_polygons_each_an_equal_share():
    left = Polygon([(35.0, 32.6), (35.01, 32.6), (35.01, 32.61), (35.0, 32.61)])
    right = Polygon([(35.02, 32.6), (35.03, 32.6), (35.03, 32.61), (35.02, 32.61)])
    ref = left.union(right)
    q = _q("draw_polygon", {"reference_wkt": ref.wkt, "min_iou": 0.9}, ref)
    assert ge.grade(q, _a(left, right)).status == ge.CORRECT
    r = ge.grade(q, _a(left))  # one of two areas
    assert r.status == ge.PARTIAL and r.score == pytest.approx(5.0)


def test_lines_accuracy_by_mean_deviation():
    ref = MultiLineString([[(35.0, 32.6), (35.01, 32.6)], [(35.0, 32.61), (35.01, 32.61)]])
    q = _q("draw_line", {"reference_wkt": ref.wkt, "max_deviation_m": 10}, ref)
    a, b = LineString([(35.0, 32.6 + 3 * M), (35.01, 32.6 + 3 * M)]), LineString([(35.0, 32.61), (35.01, 32.61)])
    assert ge.grade(q, _a(a, b)).status == ge.CORRECT
    off = LineString([(35.0, 32.61 + 50 * M), (35.01, 32.61 + 50 * M)])  # 50 m off
    r = ge.grade(q, _a(a, off))
    assert r.status == ge.PARTIAL and r.score == pytest.approx(5.0)


def test_mixed_accuracy_per_object():
    ref = shapely_gc([Point(35.0, 32.6), LineString([(35.0, 32.6), (35.01, 32.6)])])
    q = {"type": "draw_mixed", "config": {}, "points": 10.0, "resolved": {"reference_wkt": ref.wkt},
         "grading": {"reference_wkt": ref.wkt, "points_tolerance_m": 10, "lines_max_deviation_m": 10}}
    full = ge.grade(q, _a(Point(35.0, 32.6), LineString([(35.0, 32.6), (35.01, 32.6)])))
    assert full.status == ge.CORRECT
    half = ge.grade(q, _a(Point(35.0, 32.6)))  # the line is missing
    assert half.status == ge.PARTIAL and half.score == pytest.approx(5.0)
    q2 = {**q, "grading": {"reference_wkt": ref.wkt, "points_tolerance_m": 10}}  # no accuracy for lines
    assert ge.grade(q2, _a(Point(35.0, 32.6), LineString([(35.0, 32.6), (35.01, 32.6)]))).status == ge.NOT_GRADABLE


def test_self_intersecting_polygon_graded_by_enclosed_area():
    bowtie = Polygon([(35.0, 32.6), (35.01, 32.61), (35.01, 32.6), (35.0, 32.61)])
    assert not bowtie.is_valid
    ref = Polygon([(35.0, 32.6), (35.01, 32.6), (35.01, 32.61), (35.0, 32.61)])
    q = _q("draw_polygon", {"reference_wkt": ref.wkt, "full_iou": 1.0, "zero_iou": 0.0}, ref)
    r = ge.grade({**q, "config": {}}, {"status": "CONFIRMED", "value": {"feature_id": "f"},
                                       "geometries": {"f": bowtie.wkt}})
    assert r.status == ge.PARTIAL and r.details["iou"] == pytest.approx(0.5, abs=0.01)  # the two triangles


def test_single_answers_unchanged():
    ref = Point(35.0, 32.6)
    q = {"type": "select_point", "config": {}, "grading": {"accepted_point": {"lon": 35.0, "lat": 32.6},
         "tolerance_m": 10}, "points": 1.0, "resolved": {"reference_wkt": ref.wkt}}
    r = ge.grade(q, {"status": "CONFIRMED", "value": {"feature_id": "f"}, "geometries": {"f": ref.wkt}})
    assert r.status == ge.CORRECT and r.method == "geodesic_distance_wgs84"
