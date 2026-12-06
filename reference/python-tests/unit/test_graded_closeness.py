"""Graded ("by closeness") scoring: full / zero thresholds, linear in between, never defaulted."""

from __future__ import annotations

import pytest
from shapely.geometry import LineString, Point, Polygon

from app.services.grading import engine as ge

M = 1 / 111_320  # ~1 m in degrees of latitude


def _q(qtype: str, grading: dict, ref, points: float = 10.0) -> dict:
    return {"type": qtype, "config": {}, "grading": grading, "points": points, "resolved": {"reference_wkt": ref.wkt}}


def _a(geom) -> dict:
    return {"status": "CONFIRMED", "value": {"feature_id": "f"}, "geometries": {"f": geom.wkt}}


def test_closeness_fraction():
    assert ge.closeness_fraction(5, 10, 50) == 1.0
    assert ge.closeness_fraction(30, 10, 50) == pytest.approx(0.5)
    assert ge.closeness_fraction(60, 10, 50) == 0.0
    assert ge.closeness_fraction(0.8, 0.9, 0.5) == pytest.approx(0.75)  # higher is better (IoU)


@pytest.mark.parametrize("qtype", ["select_point", "point_on_line"])
def test_point_graded(qtype):
    ref = Point(35.0, 32.6)
    g = {"accepted_point": {"lon": 35.0, "lat": 32.6}, "full_m": 10, "zero_m": 50}
    q = _q(qtype, g, ref)
    assert ge.grade(q, _a(Point(35.0, 32.6 + 5 * M))).status == ge.CORRECT
    r = ge.grade(q, _a(Point(35.0, 32.6 + 30 * M)))
    assert r.status == ge.PARTIAL and r.score == pytest.approx(5.0, abs=0.1)
    assert r.details["metric"] == "distance_m"
    assert ge.grade(q, _a(Point(35.0, 32.6 + 80 * M))).score == 0.0


def test_line_graded_mean_deviation():
    ref = LineString([(35.0, 32.6), (35.01, 32.6)])
    g = {"reference_wkt": ref.wkt, "full_m": 5, "zero_m": 45}
    q = _q("draw_line", g, ref)
    near = LineString([(35.0, 32.6 + 2 * M), (35.01, 32.6 + 2 * M)])
    mid = LineString([(35.0, 32.6 + 25 * M), (35.01, 32.6 + 25 * M)])
    assert ge.grade(q, _a(near)).status == ge.CORRECT
    r = ge.grade(q, _a(mid))
    assert r.status == ge.PARTIAL and r.details["mean_deviation_m"] == pytest.approx(25, abs=0.5)
    assert r.score == pytest.approx(5.0, abs=0.2)


def test_polygon_graded_iou():
    ref = Polygon([(35.0, 32.6), (35.01, 32.6), (35.01, 32.61), (35.0, 32.61)])
    g = {"reference_wkt": ref.wkt, "full_iou": 0.9, "zero_iou": 0.5}
    q = _q("draw_polygon", g, ref)
    assert ge.grade(q, _a(ref)).status == ge.CORRECT
    half = Polygon([(35.0, 32.6), (35.007, 32.6), (35.007, 32.61), (35.0, 32.61)])  # IoU ≈ 0.7
    r = ge.grade(q, _a(half))
    assert r.status == ge.PARTIAL and r.details["iou"] == pytest.approx(0.7, abs=0.01)
    assert r.score == pytest.approx(5.0, abs=0.3)


@pytest.mark.parametrize("qtype,defn", [
    ("select_point", {"accepted_point": {"lon": 0, "lat": 0}, "full_m": 10}),          # zero missing
    ("select_point", {"accepted_point": {"lon": 0, "lat": 0}, "full_m": 50, "zero_m": 10}),  # inverted
    ("draw_polygon", {"reference_wkt": "POINT(0 0)", "full_iou": 0.5, "zero_iou": 0.9}),
    ("draw_line", {"reference_wkt": "POINT(0 0)", "zero_m": 9}),
])
def test_incomplete_graded_definitions_are_refused(qtype, defn):
    with pytest.raises(ge.GradingDefinitionError):
        ge.validate_definition(qtype, defn, {})


def test_pass_fail_definitions_still_work():
    ref = Point(35.0, 32.6)
    q = _q("select_point", {"accepted_point": {"lon": 35.0, "lat": 32.6}, "tolerance_m": 20}, ref)
    assert ge.grade(q, _a(Point(35.0, 32.6 + 10 * M))).status == ge.CORRECT
    assert ge.grade(q, _a(Point(35.0, 32.6 + 30 * M))).status == ge.INCORRECT
