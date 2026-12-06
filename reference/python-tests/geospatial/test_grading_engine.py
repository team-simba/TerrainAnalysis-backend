"""Grading engine unit tests with independently derived expectations.

Near the equator 1e-4 deg of longitude = a*pi/180*1e-4 = 11.1319 m (WGS84 a = 6378137 m).
"""

from __future__ import annotations

import math

import pytest

from app.services.grading import engine as ge

DEG = 6378137 * math.pi / 180  # metres per degree of longitude on the equator


def q(type_, grading, config=None, resolved=None, points=2.0):
    return {"type": type_, "grading": grading, "config": config or {}, "resolved": resolved or {}, "points": points}


def ans(value, geoms=None, status="CONFIRMED"):
    return {"status": status, "value": value, "geometries": geoms or {}}


OPTS = {"options": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}, {"id": "c", "label": "C"}]}


def test_text_normalization_hebrew():
    assert ge.normalize_text("  שָׁלוֹם,  עוֹלָם! ") == "שלום עולם"
    assert ge.normalize_text("Hello   WORLD.") == "hello world"


def test_open_text_modes():
    r = ge.grade(q("open_text", {"mode": "normalized", "accepted": ["עמק יזרעאל"]}), ans({"text": "עֵמֶק  יזרעאל."}))
    assert r.status == ge.CORRECT and r.score == 2.0
    r = ge.grade(q("open_text", {"mode": "exact", "accepted": ["עמק יזרעאל"]}), ans({"text": "עמק  יזרעאל"}))
    assert r.status == ge.INCORRECT
    r = ge.grade(q("open_text", {"mode": "manual"}), ans({"text": "x"}))
    assert r.status == ge.PENDING_MANUAL and r.score == 0


def test_dropdown_by_stable_id():
    g = {"correct_option_id": "b"}
    assert ge.grade(q("dropdown", g, OPTS), ans({"option_id": "b"})).status == ge.CORRECT
    assert ge.grade(q("dropdown", g, OPTS), ans({"option_id": "a"})).status == ge.INCORRECT
    assert ge.grade(q("dropdown", {"correct_option_ids": ["a", "c"]}, OPTS), ans({"option_id": "c"})).status == ge.CORRECT


@pytest.mark.parametrize("tol,expected", [(50, ge.CORRECT), (40, ge.INCORRECT)])
def test_point_geodesic_tolerance(tol, expected):
    r = ge.grade(q("select_point", {"accepted_point": {"lon": 0, "lat": 0}, "tolerance_m": tol},
                   resolved={"reference_wkt": "POINT (0 0)"}),
                 ans({"feature_id": "f"}, {"f": "POINT (0.0004 0)"}))
    assert r.status == expected
    assert r.details["distance_m"] == pytest.approx(DEG * 0.0004, abs=1e-6)  # 44.5278 m


REF_LINE = "LINESTRING (0 0, 0.01 0)"


@pytest.mark.parametrize("student,buffer,cov", [
    (REF_LINE, 10, 1.0),
    ("LINESTRING (0 0.0005, 0.01 0.0005)", 50, 0.0),  # ~55.3 m away
    ("LINESTRING (0 0.0005, 0.01 0.0005)", 60, 1.0),
    ("LINESTRING (0 0, 0.005 0)", 10, 0.5),  # covers half of the reference
])
def test_line_coverage(student, buffer, cov):
    g = {"reference_wkt": REF_LINE, "buffer_m": buffer, "min_coverage": 0.9}
    r = ge.grade(q("draw_line", g, resolved={"reference_wkt": REF_LINE}), ans({"feature_id": "f"}, {"f": student}))
    assert r.details["coverage"] == pytest.approx(cov, abs=0.01)
    assert r.status == (ge.CORRECT if cov >= 0.9 else ge.INCORRECT)


def test_line_precision_rejects_long_detours():
    student = "LINESTRING (0 0, 0.01 0, 0.01 0.01)"  # covers the reference, then wanders off
    g = {"reference_wkt": REF_LINE, "buffer_m": 20, "min_coverage": 0.9, "min_precision": 0.9}
    r = ge.grade(q("draw_line", g, resolved={"reference_wkt": REF_LINE}), ans({"feature_id": "f"}, {"f": student}))
    assert r.details["coverage"] == pytest.approx(1.0, abs=1e-3)
    # inside = whole first leg (equator, 0.01 deg) + 20 m of the meridian leg; total = both legs
    east, north = DEG * 0.01, 110574.389 * 0.01
    assert r.details["precision"] == pytest.approx((east + 20) / (east + north), abs=1e-3)
    assert r.status == ge.INCORRECT


def test_polygon_iou():
    ref = "POLYGON ((0 0, 0.01 0, 0.01 0.01, 0 0.01, 0 0))"
    half = "POLYGON ((0.005 0, 0.015 0, 0.015 0.01, 0.005 0.01, 0.005 0))"  # shifted by half: IoU = 1/3
    g = {"reference_wkt": ref, "min_iou": 0.3}
    r = ge.grade(q("draw_polygon", g, resolved={"reference_wkt": ref}), ans({"feature_id": "f"}, {"f": half}))
    assert r.details["iou"] == pytest.approx(1 / 3, abs=1e-3)
    assert r.status == ge.CORRECT
    g2 = {"reference_wkt": ref, "min_iou": 0.3, "max_area_ratio_error": 0.1}
    big = "POLYGON ((0 0, 0.02 0, 0.02 0.01, 0 0.01, 0 0))"  # IoU 0.5, area ratio 2
    r2 = ge.grade(q("draw_polygon", g2, resolved={"reference_wkt": ref}), ans({"feature_id": "f"}, {"f": big}))
    assert r2.details["area_ratio"] == pytest.approx(2.0, abs=1e-3) and r2.status == ge.INCORRECT


def test_classification_scoring():
    cfg = {**OPTS, "point_feature_ids": ["p1", "p2", "p3"]}
    g = {"correct": {"p1": "a", "p2": "b", "p3": "c"}, "scoring": "per_point"}
    given = {"classifications": {"p1": "a", "p2": "b", "p3": "a"}}
    r = ge.grade(q("classify_points", g, cfg, points=3), ans(given))
    assert r.status == ge.PARTIAL and r.score == pytest.approx(2.0)
    g["scoring"] = "all_or_nothing"
    r = ge.grade(q("classify_points", g, cfg, points=3), ans(given))
    assert r.status == ge.INCORRECT and r.score == 0


def test_line_points_student_added_reported_ungraded():
    cfg = {**OPTS, "line_point_ids": ["l1"]}
    r = ge.grade(q("classify_line_points", {"correct": {"l1": "a"}}, cfg),
                 ans({"classifications": {"l1": "a", "student_pt": "b"}}))
    assert r.status == ge.CORRECT and r.details["ungraded_point_ids"] == ["student_pt"]


def test_numeric_tolerances_and_unit():
    cfg = {"unit": "m"}
    g = {"correct_value": 100.0, "tolerance_abs": 2}
    res = {"expected_value": 100.0}
    assert ge.grade(q("numeric_measurement", g, cfg, res), ans({"value": 101.9, "unit": "m"})).status == ge.CORRECT
    assert ge.grade(q("numeric_measurement", g, cfg, res), ans({"value": 102.1, "unit": "m"})).status == ge.INCORRECT
    g_rel = {"correct_value": 100.0, "tolerance_rel": 0.05}
    assert ge.grade(q("numeric_measurement", g_rel, cfg, res), ans({"value": 104.9, "unit": "m"})).status == ge.CORRECT
    assert ge.grade(q("numeric_measurement", g, cfg, res), ans({"value": 100, "unit": "percent"})).status == ge.INCORRECT


def test_no_invented_thresholds():
    # missing tolerance / buffer / definition → NOT_GRADABLE, never guessed
    assert ge.grade(q("select_point", {"accepted_point": {"lon": 0, "lat": 0}}, resolved={"reference_wkt": "POINT (0 0)"}),
                    ans({"feature_id": "f"}, {"f": "POINT (0 0)"})).status == ge.NOT_GRADABLE
    assert ge.grade(q("numeric_measurement", {"correct_value": 1}, {"unit": "m"}, {"expected_value": 1}),
                    ans({"value": 1, "unit": "m"})).status == ge.NOT_GRADABLE
    assert ge.grade(q("draw_line", {"reference_wkt": REF_LINE, "min_coverage": 0.5}, resolved={"reference_wkt": REF_LINE}),
                    ans({"feature_id": "f"}, {"f": REF_LINE})).status == ge.NOT_GRADABLE
    assert ge.grade(q("dropdown", {}, OPTS), ans({"option_id": "a"})).status == ge.NOT_GRADABLE


def test_unconfirmed_is_unanswered():
    r = ge.grade(q("dropdown", {"correct_option_id": "a"}, OPTS), ans({"option_id": "a"}, status="DRAFT"))
    assert r.status == ge.UNANSWERED and r.score == 0
    assert ge.grade(q("dropdown", {"correct_option_id": "a"}, OPTS), None).status == ge.UNANSWERED


def test_definition_validation():
    with pytest.raises(ge.GradingDefinitionError):
        ge.validate_definition("dropdown", {"correct_option_id": "zz"}, OPTS)
    with pytest.raises(ge.GradingDefinitionError):
        ge.validate_definition("classify_points", {"correct": {"p9": "a"}}, {**OPTS, "point_feature_ids": ["p1"]})
    with pytest.raises(ge.GradingDefinitionError):
        ge.validate_definition("draw_polygon", {"reference_wkt": "POLYGON EMPTY", "min_iou": 1.5}, {})
    ge.validate_definition("open_text", {}, {})  # empty = not auto-gradable (allowed)


def test_determinism():
    ref = "POLYGON ((0 0, 0.01 0, 0.01 0.01, 0 0))"
    args = (q("draw_polygon", {"reference_wkt": ref, "min_iou": 0.5}, resolved={"reference_wkt": ref}),
            ans({"feature_id": "f"}, {"f": "POLYGON ((0 0, 0.011 0, 0.011 0.01, 0 0))"}))
    assert ge.grade(*args).to_dict() == ge.grade(*args).to_dict()
