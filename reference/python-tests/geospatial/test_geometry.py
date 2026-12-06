"""Geometry, CRS and geodesic reference tests.

Reference values are analytically derived (not produced by the code under test):
* 1° of longitude on the WGS84 equator = a·π/180 = 111 319.490 793 m
* UTM zone 31N central meridian (3°E) at the equator = E 500 000, N 0 by definition
* WGS84 meridian arc 0°→1° latitude = 110 574.389 m (standard geodesy tables)
"""

from __future__ import annotations

import math

import pytest
from shapely.geometry import Point, Polygon

from app.services.geometry import core


def p(wkt: str, crs: str = "EPSG:4326"):
    return core.parse_wkt(wkt, crs)


def test_parse_point():
    r = p("POINT(35.120000 32.680000)")
    assert r.is_valid and r.geometry_type == "Point"
    assert (r.normalized.x, r.normalized.y) == (35.12, 32.68)


def test_parse_linestring_arbitrary_vertices():
    coords = ", ".join(f"{0.01 + i * 1e-4:.6f} {0.02 + (i % 3) * 1e-4:.6f}" for i in range(5000))
    r = p(f"LINESTRING({coords})")
    assert r.is_valid and len(r.normalized.coords) == 5000


def test_parse_polygon_with_hole():
    r = p("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0),(0.2 0.2, 0.4 0.2, 0.4 0.4, 0.2 0.4, 0.2 0.2))")
    assert r.is_valid and len(r.normalized.interiors) == 1


@pytest.mark.parametrize("wkt,code", [
    ("", "empty_wkt"),
    ("   ", "empty_wkt"),
    ("POLYGON((0 0, 1", "malformed_wkt"),
    ("POINT EMPTY", "empty_geometry"),
    ("CIRCULARSTRING(0 0, 1 1, 2 0)", None),
    ("POINT(200 10)", "coordinates_out_of_range"),
])
def test_malformed_and_invalid(wkt, code):
    r = p(wkt)
    assert not r.is_valid
    if code:
        assert code in {i.code for i in r.issues}


def test_self_intersecting_polygon_allowed_with_warning():
    r = p("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))")
    assert r.is_valid  # kept as drawn, never repaired (D-043)
    assert {i.code: i.severity for i in r.issues}["self_intersecting_polygon"] == "warning"
    assert r.normalized.wkt == "POLYGON ((0 0, 1 1, 1 0, 0 1, 0 0))"


def test_other_invalid_polygons_still_rejected():
    r = p("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))")  # hole outside the shell
    assert not r.is_valid
    assert "invalid_polygon" in {i.code for i in r.issues}


def test_self_intersecting_polygon_is_not_a_boundary():
    from app.services.geometry.core import normalize_boundary

    assert not normalize_boundary(p("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))")).is_valid


def test_containment_of_self_intersecting_polygon():
    from shapely import wkt

    from app.services.geometry.core import classify_containment

    boundary = wkt.loads("POLYGON((-1 -1, 3 -1, 3 3, -1 3, -1 -1))")
    assert classify_containment(boundary, wkt.loads("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))")) == "INSIDE"


def test_self_intersecting_line_is_warning_only():
    r = p("LINESTRING(0 0, 1 1, 1 0, 0 1)")
    assert r.is_valid
    assert "self_intersecting_line" in {i.code for i in r.issues}


def test_closed_linestring_boundary_converted():
    b = core.normalize_boundary(p("LINESTRING(0 0, 1 0, 1 1, 0 1, 0 0)"))
    assert b.is_valid and b.converted_from_linestring
    assert isinstance(b.polygon, Polygon) and b.polygon.area == pytest.approx(1.0)


def test_open_linestring_boundary_not_auto_closed():
    b = core.normalize_boundary(p("LINESTRING(0 0, 1 0, 1 1, 0 1)"))
    assert not b.is_valid and b.polygon is None
    assert "boundary_not_closed" in {i.code for i in b.issues}


def test_self_intersecting_ring_boundary_rejected():
    b = core.normalize_boundary(p("LINESTRING(0 0, 1 1, 1 0, 0 1, 0 0)"))
    assert not b.is_valid
    assert "boundary_self_intersection" in {i.code for i in b.issues}


def test_degenerate_boundary_rejected():
    b = core.normalize_boundary(p("LINESTRING(0 0, 1 0, 0 0)"))
    assert not b.is_valid


def test_polygon_boundary_accepted_directly():
    b = core.normalize_boundary(p("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"))
    assert b.is_valid and not b.converted_from_linestring


def test_point_boundary_unsupported():
    b = core.normalize_boundary(p("POINT(0 0)"))
    assert not b.is_valid
    assert "boundary_unsupported_type" in {i.code for i in b.issues}


BOUNDARY = Polygon([(0, 0), (10, 0), (10, 10), (0, 10)])


@pytest.mark.parametrize("wkt,expected", [
    ("POINT(5 5)", "INSIDE"),
    ("POINT(0 5)", "TOUCHES_BOUNDARY"),
    ("POINT(20 20)", "OUTSIDE"),
    ("LINESTRING(5 5, 15 5)", "PARTIALLY_OUTSIDE"),
    ("LINESTRING(0 2, 0 8)", "TOUCHES_BOUNDARY"),
    ("POLYGON((1 1, 2 1, 2 2, 1 2, 1 1))", "INSIDE"),
    ("POLYGON((0 1, 2 1, 2 2, 0 2, 0 1))", "TOUCHES_BOUNDARY"),
    ("POLYGON((10 1, 12 1, 12 2, 10 2, 10 1))", "TOUCHES_BOUNDARY"),
    ("POLYGON((9 1, 12 1, 12 2, 9 2, 9 1))", "PARTIALLY_OUTSIDE"),
    ("POLYGON((20 20, 21 20, 21 21, 20 20))", "OUTSIDE"),
])
def test_containment(wkt, expected):
    assert core.classify_containment(BOUNDARY, p(wkt).normalized) == expected


def test_containment_is_topological_not_bbox():
    # L-shaped boundary: point inside the bbox but outside the polygon
    lshape = Polygon([(0, 0), (10, 0), (10, 2), (2, 2), (2, 10), (0, 10)])
    assert core.classify_containment(lshape, Point(8, 8)) == "OUTSIDE"


def test_geodesic_equator_degree():
    d, _ = __import__("app.services.measurement.engine", fromlist=["x"]).geodesic_distance([(0, 0), (1, 0)])
    assert d == pytest.approx(6378137 * math.pi / 180, abs=1e-6)


def test_geodesic_meridian_degree():
    from app.services.measurement.engine import geodesic_distance

    d, _ = geodesic_distance([(0, 0), (0, 1)])
    assert d == pytest.approx(110574.389, abs=0.01)


def test_crs_transform_utm_reference():
    (e, n), = core.transform_coords([(3.0, 0.0)], "EPSG:4326", "EPSG:32631")
    assert e == pytest.approx(500000.0, abs=1e-6)
    assert n == pytest.approx(0.0, abs=1e-6)


def test_crs_round_trip_projected_source():
    # A WKT in a projected CRS is normalized to EPSG:4326 (lon, lat).
    r = p("POINT(500000 0)", "EPSG:32631")
    assert r.is_valid
    assert r.normalized.x == pytest.approx(3.0, abs=1e-9)
    assert r.normalized.y == pytest.approx(0.0, abs=1e-9)


def test_invalid_crs():
    r = p("POINT(0 0)", "EPSG:999999")
    assert not r.is_valid and "invalid_crs" in {i.code for i in r.issues}


def test_metric_buffer_distance():
    square = Polygon([(0.01, 0.01), (0.02, 0.01), (0.02, 0.02), (0.01, 0.02)])
    buf = core.metric_buffer(square, 1000)
    # Points on the buffered edge are ~1000 m from the original polygon edge.
    from app.services.measurement.engine import geodesic_distance

    east = buf.bounds[2]
    d, _ = geodesic_distance([(0.02, 0.015), (east, 0.015)])
    assert d == pytest.approx(1000, rel=2e-3)
    assert buf.covers(square)


def test_geodesic_area_square_near_equator():
    sq = Polygon([(0, 0), (0.01, 0), (0.01, 0.01), (0, 0.01)])
    expected = (6378137 * math.pi / 180 * 0.01) * (110574.389 * 0.01)
    assert core.geodesic_area_m2(sq) == pytest.approx(expected, rel=1e-3)
