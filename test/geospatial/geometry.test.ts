/**
 * Geometry, CRS and geodesic reference tests (port of tests/geospatial/test_geometry.py).
 *
 * Reference values are analytically derived (not produced by the code under test):
 * * 1° of longitude on the WGS84 equator = a·π/180 = 111 319.490 793 m
 * * UTM zone 31N central meridian (3°E) at the equator = E 500 000, N 0 by definition
 * * WGS84 meridian arc 0°→1° latitude = 110 574.389 m (standard geodesy tables)
 *
 * The tables in the second part were produced by the Python implementation (shapely 2.2 / GEOS 3.14 / pyproj 3.8)
 * and pin the exact issue codes, Hebrew messages and WKT output of the port.
 */
import { describe, expect, it } from "vitest";

import * as core from "../../src/services/geometry/core.js";

const p = (wkt: string, crs = "EPSG:4326") => core.parseWkt(wkt, crs);
const codes = (issues: core.Issue[]) => new Set(issues.map((i) => i.code));
const geodesicDistance = (a: [number, number], b: [number, number]) => core.GEOD.Inverse(a[1], a[0], b[1], b[0]).s12!;

it("parse point", () => {
  const r = p("POINT(35.120000 32.680000)");
  expect(r.isValid && r.geometryType === "Point").toBe(true);
  expect([r.normalized!.getX(), r.normalized!.getY()]).toEqual([35.12, 32.68]);
});

it("parse linestring with arbitrary vertices", () => {
  const coords = Array.from(
    { length: 5000 },
    (_, i) => `${(0.01 + i * 1e-4).toFixed(6)} ${(0.02 + (i % 3) * 1e-4).toFixed(6)}`,
  ).join(", ");
  const r = p(`LINESTRING(${coords})`);
  expect(r.isValid).toBe(true);
  expect(r.normalized!.getNumPoints()).toBe(5000);
});

it("parse polygon with hole", () => {
  const r = p("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0),(0.2 0.2, 0.4 0.2, 0.4 0.4, 0.2 0.4, 0.2 0.2))");
  expect(r.isValid).toBe(true);
  expect(r.normalized!.getNumInteriorRing()).toBe(1);
});

describe("malformed and invalid", () => {
  it.each([
    ["", "empty_wkt"],
    ["   ", "empty_wkt"],
    ["POLYGON((0 0, 1", "malformed_wkt"],
    ["POINT EMPTY", "empty_geometry"],
    ["CIRCULARSTRING(0 0, 1 1, 2 0)", null],
    ["POINT(200 10)", "coordinates_out_of_range"],
  ])("%j", (wkt, code) => {
    const r = p(wkt);
    expect(r.isValid).toBe(false);
    if (code) expect(codes(r.issues)).toContain(code);
  });
});

it("self-intersecting polygon allowed with warning", () => {
  const r = p("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))");
  expect(r.isValid).toBe(true); // kept as drawn, never repaired (D-043)
  expect(Object.fromEntries(r.issues.map((i) => [i.code, i.severity])).self_intersecting_polygon).toBe("warning");
  expect(core.writeWkt(r.normalized!)).toBe("POLYGON ((0 0, 1 1, 1 0, 0 1, 0 0))");
});

it("other invalid polygons still rejected", () => {
  const r = p("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))"); // hole outside the shell
  expect(r.isValid).toBe(false);
  expect(codes(r.issues)).toContain("invalid_polygon");
});

it("self-intersecting polygon is not a boundary", () => {
  expect(core.normalizeBoundary(p("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))")).isValid).toBe(false);
});

it("containment of self-intersecting polygon", () => {
  const boundary = core.readWkt("POLYGON((-1 -1, 3 -1, 3 3, -1 3, -1 -1))");
  expect(core.classifyContainment(boundary, core.readWkt("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))"))).toBe("INSIDE");
});

it("self-intersecting line is warning only", () => {
  const r = p("LINESTRING(0 0, 1 1, 1 0, 0 1)");
  expect(r.isValid).toBe(true);
  expect(codes(r.issues)).toContain("self_intersecting_line");
});

it("closed linestring boundary converted", () => {
  const b = core.normalizeBoundary(p("LINESTRING(0 0, 1 0, 1 1, 0 1, 0 0)"));
  expect(b.isValid && b.converted_from_linestring).toBe(true);
  expect(b.polygon!.getGeometryType()).toBe("Polygon");
  expect(b.polygon!.getArea()).toBeCloseTo(1.0, 9);
});

it("open linestring boundary not auto-closed", () => {
  const b = core.normalizeBoundary(p("LINESTRING(0 0, 1 0, 1 1, 0 1)"));
  expect(b.isValid).toBe(false);
  expect(b.polygon).toBeNull();
  expect(codes(b.issues)).toContain("boundary_not_closed");
});

it("self-intersecting ring boundary rejected", () => {
  const b = core.normalizeBoundary(p("LINESTRING(0 0, 1 1, 1 0, 0 1, 0 0)"));
  expect(b.isValid).toBe(false);
  expect(codes(b.issues)).toContain("boundary_self_intersection");
});

it("degenerate boundary rejected", () => {
  expect(core.normalizeBoundary(p("LINESTRING(0 0, 1 0, 0 0)")).isValid).toBe(false);
});

it("polygon boundary accepted directly", () => {
  const b = core.normalizeBoundary(p("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"));
  expect(b.isValid && !b.converted_from_linestring).toBe(true);
});

it("point boundary unsupported", () => {
  const b = core.normalizeBoundary(p("POINT(0 0)"));
  expect(b.isValid).toBe(false);
  expect(codes(b.issues)).toContain("boundary_unsupported_type");
});

const BOUNDARY = core.polygon([
  [0, 0],
  [10, 0],
  [10, 10],
  [0, 10],
]);

describe("containment", () => {
  it.each([
    ["POINT(5 5)", "INSIDE"],
    ["POINT(0 5)", "TOUCHES_BOUNDARY"],
    ["POINT(20 20)", "OUTSIDE"],
    ["LINESTRING(5 5, 15 5)", "PARTIALLY_OUTSIDE"],
    ["LINESTRING(0 2, 0 8)", "TOUCHES_BOUNDARY"],
    ["POLYGON((1 1, 2 1, 2 2, 1 2, 1 1))", "INSIDE"],
    ["POLYGON((0 1, 2 1, 2 2, 0 2, 0 1))", "TOUCHES_BOUNDARY"],
    ["POLYGON((10 1, 12 1, 12 2, 10 2, 10 1))", "TOUCHES_BOUNDARY"],
    ["POLYGON((9 1, 12 1, 12 2, 9 2, 9 1))", "PARTIALLY_OUTSIDE"],
    ["POLYGON((20 20, 21 20, 21 21, 20 20))", "OUTSIDE"],
    // invalid multipolygons whose make_valid result is a GeometryCollection (area + shared edge); values from shapely
    ["MULTIPOLYGON(((0 0,1 0,1 1,0 1,0 0)),((1 0,2 0,2 1,1 1,1 0)))", "TOUCHES_BOUNDARY"],
    ["MULTIPOLYGON(((1 1,2 1,2 2,1 2,1 1)),((2 1,3 1,3 2,2 2,2 1)))", "INSIDE"],
    ["MULTIPOLYGON(((9 1,10 1,10 2,9 2,9 1)),((10 1,11 1,11 2,10 2,10 1)))", "PARTIALLY_OUTSIDE"],
  ])("%s → %s", (wkt, expected) => {
    expect(core.classifyContainment(BOUNDARY, p(wkt).normalized!)).toBe(expected);
  });
});

it("containment is topological, not bbox", () => {
  // L-shaped boundary: point inside the bbox but outside the polygon
  const lshape = core.polygon([
    [0, 0],
    [10, 0],
    [10, 2],
    [2, 2],
    [2, 10],
    [0, 10],
  ]);
  expect(core.classifyContainment(lshape, core.point(8, 8))).toBe("OUTSIDE");
});

it("geodesic equator degree", () => {
  expect(Math.abs(geodesicDistance([0, 0], [1, 0]) - (6378137 * Math.PI) / 180)).toBeLessThanOrEqual(1e-6);
  const line = core.lineString([
    [0, 0],
    [1, 0],
  ]);
  expect(Math.abs(core.geodesicLengthM(line) - (6378137 * Math.PI) / 180)).toBeLessThanOrEqual(1e-6);
});

it("geodesic meridian degree", () => {
  expect(Math.abs(geodesicDistance([0, 0], [0, 1]) - 110574.389)).toBeLessThanOrEqual(0.01);
});

it("CRS transform UTM reference", () => {
  const [[e, n]] = core.transformCoords([[3.0, 0.0]], "EPSG:4326", "EPSG:32631");
  expect(Math.abs(e - 500000.0)).toBeLessThanOrEqual(1e-6);
  expect(Math.abs(n)).toBeLessThanOrEqual(1e-6);
});

it("CRS round trip from a projected source", () => {
  // A WKT in a projected CRS is normalized to EPSG:4326 (lon, lat).
  const r = p("POINT(500000 0)", "EPSG:32631");
  expect(r.isValid).toBe(true);
  expect(Math.abs(r.normalized!.getX() - 3.0)).toBeLessThanOrEqual(1e-9);
  expect(Math.abs(r.normalized!.getY())).toBeLessThanOrEqual(1e-9);
});

it("invalid CRS", () => {
  const r = p("POINT(0 0)", "EPSG:999999");
  expect(r.isValid).toBe(false);
  expect(codes(r.issues)).toContain("invalid_crs");
});

it("metric buffer distance", () => {
  const square = core.polygon([
    [0.01, 0.01],
    [0.02, 0.01],
    [0.02, 0.02],
    [0.01, 0.02],
  ]);
  const buf = core.metricBuffer(square, 1000);
  // Points on the buffered edge are ~1000 m from the original polygon edge.
  const east = core.bbox(buf)[2];
  const d = geodesicDistance([0.02, 0.015], [east, 0.015]);
  expect(Math.abs(d - 1000)).toBeLessThanOrEqual(1000 * 2e-3);
  expect(buf.covers(square)).toBe(true);
});

it("geodesic area of a square near the equator", () => {
  const sq = core.polygon([
    [0, 0],
    [0.01, 0],
    [0.01, 0.01],
    [0, 0.01],
  ]);
  const expected = ((6378137 * Math.PI) / 180) * 0.01 * (110574.389 * 0.01);
  expect(Math.abs(core.geodesicAreaM2(sq) - expected)).toBeLessThanOrEqual(expected * 1e-3);
});

// ---------------------------------------------------------------------------------------------------------------
// Exact parity with the Python implementation (values produced by shapely 2.2 / GEOS 3.14 / pyproj 3.8)
// ---------------------------------------------------------------------------------------------------------------

// [input WKT, issues [code, severity, message], is_valid, geometry_type, normalized.wkt]
type Row = [string, string[][], boolean, string | null, string | null];
const PARSE: Row[] = [
  ["POINT(35.120000 32.680000)", [], true, "Point", "POINT (35.12 32.68)"],
  ["POLYGON((0 0, 1", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered end of stream"]], false, null, null],
  ["POINT EMPTY", [["empty_geometry","error","הגאומטריה ריקה (EMPTY)"]], false, "Point", null],
  ["CIRCULARSTRING(0 0, 1 1, 2 0)", [["malformed_wkt","error","WKT לא תקין: Nonlinear geometry types are not currently supported"]], false, null, null],
  ["POINT(200 10)", [["coordinates_out_of_range","error","קואורדינטות מחוץ לטווח קו אורך/רוחב תקין. ייתכן שה-CRS שנבחר שגוי או שסדר הצירים הפוך"]], false, "Point", "POINT (200 10)"],
  ["FOO(1 2)", [["malformed_wkt","error","WKT לא תקין: ParseException: Unknown type: 'FOO'"]], false, null, null],
  ["POINT(1)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered ')'"]], false, null, null],
  ["POINT(1 2 3 4 5.123456789)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected word but encountered number: '5.12346'"]], false, null, null],
  ["POINT(a b)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered word: 'a'"]], false, null, null],
  ["LINESTRING(0 0)", [["malformed_wkt","error","WKT לא תקין: IllegalArgumentException: point array must contain 0 or >1 elements\n"]], false, null, null],
  ["POLYGON((0 0, 1 0, 1 1))", [["malformed_wkt","error","WKT לא תקין: IllegalArgumentException: Points of LinearRing do not form a closed linestring"]], false, null, null],
  ["POINT(1 2) x", [["malformed_wkt","error","WKT לא תקין: ParseException: Unexpected text after end of geometry"]], false, null, null],
  ["POINT Z (1 2 3)", [["z_ignored","warning","לגאומטריה ערכי Z; הם נשמרים במקור אך אינם משמשים לחישוב"]], true, "Point", "POINT (1 2)"],
  ["POINT(1 2 3)", [["z_ignored","warning","לגאומטריה ערכי Z; הם נשמרים במקור אך אינם משמשים לחישוב"]], true, "Point", "POINT (1 2)"],
  ["POINT M (1 2 3)", [], true, "Point", "POINT M (1 2 3)"],
  ["MULTIPOINT(1 2, 3 4)", [], true, "MultiPoint", "MULTIPOINT ((1 2), (3 4))"],
  ["MULTIPOINT((1 2), (3 4))", [], true, "MultiPoint", "MULTIPOINT ((1 2), (3 4))"],
  ["GEOMETRYCOLLECTION(POINT(1 2))", [["unsupported_type","error","סוג גאומטריה לא נתמך: GeometryCollection"]], false, "GeometryCollection", null],
  ["point(1 2)", [], true, "Point", "POINT (1 2)"],
  ["SRID=4326;POINT(1 2)", [["malformed_wkt","error","WKT לא תקין: ParseException: Unknown type: 'SRID=4326;POINT'"]], false, null, null],
  ["POINT(1e3 2.5E-1)", [["coordinates_out_of_range","error","קואורדינטות מחוץ לטווח קו אורך/רוחב תקין. ייתכן שה-CRS שנבחר שגוי או שסדר הצירים הפוך"]], false, "Point", "POINT (1000 0.25)"],
  ["POINT(nan 1)", [["non_finite_coordinates","error","הגאומטריה מכילה קואורדינטות לא סופיות"]], false, "Point", "POINT (NaN 1)"],
  ["POINT(1,2)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered ','"]], false, null, null],
  ["POINT (1 2", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected word but encountered end of stream"]], false, null, null],
  ["LINESTRING EMPTY", [["empty_geometry","error","הגאומטריה ריקה (EMPTY)"]], false, "LineString", null],
  ["LINESTRING(0 0, 1 1,)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered ')'"]], false, null, null],
  ["POINT(0x10 1)", [], true, "Point", "POINT (16 1)"],
  ["LINEARRING(0 0, 1 0, 1 1, 0 0)", [["unsupported_type","error","סוג גאומטריה לא נתמך: LinearRing"]], false, "LinearRing", null],
  ["POINT(1 2 3 4 1e20)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected word but encountered number: '1e+20'"]], false, null, null],
  ["LINESTRING(0 0, 1 1 1)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected word but encountered number: '1'"]], false, null, null],
  ["LINESTRING(0 0 0, 1 1)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered ')'"]], false, null, null],
  ["POINTZ(1 2 3)", [["z_ignored","warning","לגאומטריה ערכי Z; הם נשמרים במקור אך אינם משמשים לחישוב"]], true, "Point", "POINT (1 2)"],
  ["POINT ZM(1 2 3)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered ')'"]], false, null, null],
  ["MULTIPOINT(EMPTY, 1 2)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected word but encountered number: '1'"]], false, null, null],
  ["MULTIPOINT(1 2, (3 4))", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered '('"]], false, null, null],
  ["POINT(1 2 x)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected ')' or ',' but encountered: 'X'"]], false, null, null],
  ["POINT((1 2))", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered '('"]], false, null, null],
  ["POINT Z Z (1 2 3)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected 'Z', 'M', 'ZM', 'EMPTY' or '(' but encountered : 'Z'"]], false, null, null],
  ["POINTZ Z (1 2 3)", [["malformed_wkt","error","WKT לא תקין: ParseException: 'Z' found but 'ZM' or 'Z' or 'M' has been specified in previous type"]], false, null, null],
  ["POINTZ M (1 2 3)", [["malformed_wkt","error","WKT לא תקין: ParseException: 'M' found but 'ZM' or 'Z' or 'M' has been specified previously"]], false, null, null],
  ["MULTIPOINT()", [["malformed_wkt","error","WKT לא תקין: ParseException: Unexpected token: )\n"]], false, null, null],
  ["MULTIPOINT(", [["malformed_wkt","error","WKT לא תקין: ParseException: Unexpected token: EOF or EOL\n"]], false, null, null],
  ["MULTIPOINT(,", [["malformed_wkt","error","WKT לא תקין: ParseException: Unexpected token: ,\n"]], false, null, null],
  ["GEOMETRYCOLLECTION()", [["malformed_wkt","error","WKT לא תקין: ParseException: Unknown type: ')'"]], false, null, null],
  ["LINEARRING(0 0, 0 0)", [["malformed_wkt","error","WKT לא תקין: IllegalArgumentException: Invalid number of points in LinearRing found 2 - must be 0 or >= 3"]], false, null, null],
  ["CIRCULARSTRING(0 0, 1 1)", [["malformed_wkt","error","WKT לא תקין: IllegalArgumentException: point array must contain 0 or >2 elements\n"]], false, null, null],
  ["CURVEPOLYGON((0 0,1 0,1 1,0 0))", [["malformed_wkt","error","WKT לא תקין: Nonlinear geometry types are not currently supported"]], false, null, null],
  ["POINT(1e 2)", [["malformed_wkt","error","WKT לא תקין: ParseException: Expected number but encountered word: '1e'"]], false, null, null],
  ["POINT(-inf 1)", [["non_finite_coordinates","error","הגאומטריה מכילה קואורדינטות לא סופיות"]], false, "Point", "POINT (-Infinity 1)"],
  ["MULTIPOINT(0 0, 0 0)", [["duplicate_points","warning","קיימות נקודות כפולות"]], true, "MultiPoint", "MULTIPOINT ((0 0), (0 0))"],
  ["MULTIPOINT(0 0, 1 1)", [], true, "MultiPoint", "MULTIPOINT ((0 0), (1 1))"],
  ["POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "Polygon", "POLYGON ((0 0, 1 1, 1 0, 0 1, 0 0))"],
  ["POLYGON((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))", [["invalid_polygon","error","פוליגון לא תקין: Hole lies outside shell[2 2]"]], false, "Polygon", "POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))"],
  ["POLYGON((0 0,1 0,1 0,0 0))", [["invalid_polygon","error","פוליגון לא תקין: Too few points in geometry component[0 0]"]], false, "Polygon", "POLYGON ((0 0, 1 0, 1 0, 0 0))"],
  ["POLYGON((0 0, 1 0, 0 0))", [["invalid_polygon","error","פוליגון לא תקין: Too few points in geometry component[0 0]"]], false, "Polygon", "POLYGON ((0 0, 1 0, 0 0))"],
  ["POLYGON((0 0,10 0,10 10,0 10,0 0),(1 1,9 1,9 9,1 9,1 1),(2 2,3 2,3 3,2 3,2 2))", [["invalid_polygon","error","פוליגון לא תקין: Holes are nested[2 2]"]], false, "Polygon", "POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0), (1 1, 9 1, 9 9, 1 9, 1 1), (2 2, 3 2, 3 3, 2 3, 2 2))"],
  ["POLYGON((0 0,10 0,5 5,10 10,0 10,5 5,0 0))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "Polygon", "POLYGON ((0 0, 10 0, 5 5, 10 10, 0 10, 5 5, 0 0))"],
  ["MULTIPOLYGON(((0 0,10 0,10 10,0 10,0 0)),((1 1,2 1,2 2,1 2,1 1)))", [["invalid_polygon","error","פוליגון לא תקין: Nested shells[1 1]"]], false, "MultiPolygon", "MULTIPOLYGON (((0 0, 10 0, 10 10, 0 10, 0 0)), ((1 1, 2 1, 2 2, 1 2, 1 1)))"],
  ["MULTIPOLYGON(((0 0,1 0,1 1,0 1,0 0)),((0 0,1 0,1 1,0 1,0 0)))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "MultiPolygon", "MULTIPOLYGON (((0 0, 1 0, 1 1, 0 1, 0 0)), ((0 0, 1 0, 1 1, 0 1, 0 0)))"],
  ["POLYGON((0.123456789 0, 1.987654321 1.1111111, 1.5 0, 0.123456789 1, 0.123456789 0))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "Polygon", "POLYGON ((0.123456789 0, 1.987654321 1.1111111, 1.5 0, 0.123456789 1, 0.123456789 0))"],
  ["LINESTRING(0 0, 0 0)", [["invalid_line","error","קו לא תקין: Too few points in geometry component[0 0]"]], false, "LineString", "LINESTRING (0 0, 0 0)"],
  ["LINESTRING(0 0, 1 1, 1 0, 0 1)", [["self_intersecting_line","warning","הקו חותך את עצמו"]], true, "LineString", "LINESTRING (0 0, 1 1, 1 0, 0 1)"],
  ["POLYGON((35.1 32.1, 35.3 32.2, 35.3 32.1, 35.1 32.2, 35.1 32.1))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "Polygon", "POLYGON ((35.1 32.1, 35.3 32.2, 35.3 32.1, 35.1 32.2, 35.1 32.1))"],
  ["POLYGON((0 0,10 0,10 10,5 0,0 10,0 0))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "Polygon", "POLYGON ((0 0, 10 0, 10 10, 5 0, 0 10, 0 0))"],
  ["MULTIPOLYGON(((0 0,1 0,1 1,0 1,0 0)),((1 0,2 0,2 1,1 1,1 0)))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "MultiPolygon", "MULTIPOLYGON (((0 0, 1 0, 1 1, 0 1, 0 0)), ((1 0, 2 0, 2 1, 1 1, 1 0)))"],
  ["MULTILINESTRING((0 0,1 1),(0 1,1 0))", [["self_intersecting_line","warning","הקו חותך את עצמו"]], true, "MultiLineString", "MULTILINESTRING ((0 0, 1 1), (0 1, 1 0))"],
  ["MULTILINESTRING((0 0,1 1),(1 1,2 0))", [], true, "MultiLineString", "MULTILINESTRING ((0 0, 1 1), (1 1, 2 0))"],
  ["LINESTRING(0 0, 1 0, 0 0)", [["self_intersecting_line","warning","הקו חותך את עצמו"]], true, "LineString", "LINESTRING (0 0, 1 0, 0 0)"],
  ["POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))", [], true, "Polygon", "POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))"],
  ["POLYGON Z ((0 0 5, 1 0 5, 1 1 5, 0 0 5))", [["z_ignored","warning","לגאומטריה ערכי Z; הם נשמרים במקור אך אינם משמשים לחישוב"]], true, "Polygon", "POLYGON ((0 0, 1 0, 1 1, 0 0))"],
  ["POINT(0.30000000000000004 1e-7)", [], true, "Point", "POINT (0.3 1e-7)"],
  ["LINESTRING(35.123456789012345 31.5, 35.2 1e-5)", [], true, "LineString", "LINESTRING (35.123456789012344 31.5, 35.2 1e-5)"],
  ["POINT(nan nan)", [["non_finite_coordinates","error","הגאומטריה מכילה קואורדינטות לא סופיות"]], false, "Point", "POINT (NaN NaN)"],
  ["MULTIPOLYGON(((0 0,4 0,4 4,0 4,0 0)),((2 0,6 0,6 4,2 4,2 0)))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "MultiPolygon", "MULTIPOLYGON (((0 0, 4 0, 4 4, 0 4, 0 0)), ((2 0, 6 0, 6 4, 2 4, 2 0)))"],
  ["POLYGON((0 0,2 0,2 2,0 2,0 0),(0 0,1 0,1 1,0 1,0 0))", [["self_intersecting_polygon","warning","הפוליגון חותך את עצמו"]], true, "Polygon", "POLYGON ((0 0, 2 0, 2 2, 0 2, 0 0), (0 0, 1 0, 1 1, 0 1, 0 0))"],
  ["POINT(-0 -0.0)", [], true, "Point", "POINT (0 0)"],
];

describe("parseWkt matches the Python output", () => {
  it.each(PARSE)("%j", (wkt, issues, valid, type, out) => {
    const r = p(wkt);
    expect(r.issues.map((i) => [i.code, i.severity, i.message])).toEqual(issues);
    expect(r.isValid).toBe(valid);
    expect(r.geometryType).toBe(type);
    expect(r.normalized ? core.writeWkt(r.normalized) : null).toBe(out);
  });
});

// [input WKT, is_valid, converted_from_linestring, issue codes, polygon.wkt]
const BOUNDARIES: [string, boolean, boolean, string[], string | null][] = [
  ["LINESTRING(0 0, 1 0, 1 1, 0 1, 0 0)", true, true, ["boundary_converted"], "POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))"],
  ["LINESTRING(0 0, 1 0, 1 1, 0 1)", false, false, ["boundary_not_closed"], null],
  ["LINESTRING(0 0, 1 1, 1 0, 0 1, 0 0)", false, false, ["self_intersecting_line","boundary_self_intersection"], null],
  ["LINESTRING(0 0, 1 0, 0 0)", false, false, ["self_intersecting_line","boundary_too_few_vertices"], null],
  ["POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))", false, false, ["self_intersecting_polygon","boundary_invalid_polygon"], null],
  ["POINT(0 0)", false, false, ["boundary_unsupported_type"], null],
  ["POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))", true, false, [], "POLYGON ((0 0, 1 0, 1 1, 0 1, 0 0))"],
  ["MULTIPOLYGON(((0 0, 1 0, 1 1, 0 1, 0 0)))", false, false, ["boundary_unsupported_type"], null],
  ["LINESTRING(0 0, 1 0, 2 0, 1 0, 0 0)", false, false, ["self_intersecting_line","boundary_self_intersection"], null],
];

describe("normalizeBoundary matches the Python output", () => {
  it.each(BOUNDARIES)("%j", (wkt, valid, converted, issueCodes, out) => {
    const b = core.normalizeBoundary(p(wkt));
    expect(b.isValid).toBe(valid);
    expect(b.converted_from_linestring).toBe(converted);
    expect(b.issues.map((i) => i.code)).toEqual(issueCodes);
    expect(b.polygon ? core.writeWkt(b.polygon) : null).toBe(out);
  });
});

// [lon, lat, snapped x, snapped y, offset_m, along_m, distance_to_line_m]
const SNAPS: number[][] = [[35.005,31.004,35.00575597643737,31.002878147014854,143.81421731693476,635.6138516835438,143.8142173169347],[35.015,30.99,35.02,30.999999999999986,1207.1670560818343,2208.492708042712,1207.1670560818343],[34.99,31,35,30.999999999999993,955.042623399007,0,955.042623399007],[35.03,31.01,35.02,30.999999999999993,1463.2897655755678,2208.492708042712,1463.2897655755678],[35.01,31.005,35.01,31.005,0,1104.2463540208262,0]];
const AREAS: [string, number][] = [["POLYGON((35 31, 35.01 31, 35.01 31.01, 35 31.01, 35 31))",1058796.2089805603],["POLYGON((35 31, 35 31.01, 35.01 31.01, 35.01 31, 35 31))",1058796.2089805603],["POLYGON((0 0,10 0,10 10,0 10,0 0),(1 1,1 2,2 2,2 1,1 1))",1215572062858.5837],["LINESTRING(0 0, 1 0, 1 1)",6154854786.72143],["MULTIPOLYGON(((0 0,1 0,1 1,0 0)),((5 5,6 5,6 6,5 5)))",12287001426.30086],["POINT(1 1)",0]];
const LENGTHS: [string, number][] = [["POLYGON((35 31, 35.01 31, 35.01 31.01, 35 31.01, 35 31))",4127.376574386677],["POLYGON((35 31, 35 31.01, 35.01 31.01, 35.01 31, 35 31))",4127.376574386677],["POLYGON((0 0,10 0,10 10,0 10,0 0),(1 1,1 2,2 2,2 1,1 1))",4421256.128970486],["LINESTRING(0 0, 1 0, 1 1)",221893.87935107236],["MULTIPOLYGON(((0 0,1 0,1 1,0 0)),((5 5,6 5,6 6,5 5)))",756825.5449236205],["POINT(1 1)",0]];
// metric_buffer(square, 500): [bounds, planar area (deg²), geodesic area]
const BUFFER = [[35.00476353837958,31.0054901973955,35.02523646162041,31.024509792457778],0.0003689866391451649,3906414.757551901] as [number[], number, number];

describe("snapToLine / distanceToLineM match pyproj (local AEQD)", () => {
  const line = core.lineString([
    [35.0, 31.0],
    [35.01, 31.005],
    [35.02, 31.0],
  ]);
  it.each(SNAPS)("(%d, %d)", (lon, lat, x, y, offset, along, dist) => {
    const s = core.snapToLine(line, lon, lat);
    expect(Math.abs(s.point.getX() - x)).toBeLessThan(1e-9);
    expect(Math.abs(s.point.getY() - y)).toBeLessThan(1e-9);
    expect(Math.abs(s.offset_m - offset)).toBeLessThan(1e-6);
    expect(Math.abs(s.along_m - along)).toBeLessThan(1e-6);
    expect(Math.abs(core.distanceToLineM(line, lon, lat) - dist)).toBeLessThan(1e-6);
  });
});

describe("geodesic area / length match pyproj Geod", () => {
  it.each(AREAS)("area %s", (wkt, area) => {
    expect(Math.abs(core.geodesicAreaM2(core.readWkt(wkt)) - area)).toBeLessThan(1e-3);
  });
  it.each(LENGTHS)("length %s", (wkt, length) => {
    expect(Math.abs(core.geodesicLengthM(core.readWkt(wkt)) - length)).toBeLessThan(1e-6);
  });
});

it("metricBuffer matches shapely/pyproj", () => {
  const square = core.polygon([
    [35.01, 31.01],
    [35.02, 31.01],
    [35.02, 31.02],
    [35.01, 31.02],
  ]);
  const b = core.metricBuffer(square, 500);
  core.bbox(b).forEach((v, i) => expect(Math.abs(v - BUFFER[0][i])).toBeLessThan(1e-8));
  expect(Math.abs(core.geodesicAreaM2(b) - BUFFER[2]) / BUFFER[2]).toBeLessThan(1e-6);
});

describe("WKT output format (shapely .wkt)", () => {
  it.each([
    [0.1, "0.1"],
    [1 / 3, "0.3333333333333333"],
    [1e-7, "1e-7"],
    [1.5e-10, "1.5e-10"],
    [1e20, "1e+20"],
    [1.2345e22, "1.2345e+22"],
    [123456789012345678, "1.2345678901234568e+17"],
    [-0, "0"],
    [NaN, "NaN"],
    [Infinity, "Infinity"],
    [-Infinity, "-Infinity"],
    [5e-324, "5e-324"],
    [0.000123, "0.000123"],
    [9007199254740994, "9007199254740994"],
    [1e16, "10000000000000000"],
    [1e17, "1e+17"],
    [0.1 + 0.2, "0.3"],
  ])("%d → %s", (v, s) => {
    expect(core.writeWkt(core.point(v, 1))).toBe(`POINT (${s} 1)`);
  });

  it.each([
    ["MULTIPOINT(1 2, 3 4)", "MULTIPOINT ((1 2), (3 4))"],
    ["MULTIPOINT((1 2), EMPTY)", "MULTIPOINT ((1 2), EMPTY)"],
    ["POINT Z (1 2 3)", "POINT Z (1 2 3)"],
    ["POINT ZM (1 2 3 4)", "POINT ZM (1 2 3 4)"],
    ["POINT M (1 2 3)", "POINT M (1 2 3)"],
    ["POINTZ EMPTY", "POINT Z EMPTY"],
    ["LINESTRING EMPTY", "LINESTRING EMPTY"],
    ["POLYGON((0 0,1 0,1 1,0 0), EMPTY)", "POLYGON ((0 0, 1 0, 1 1, 0 0), EMPTY)"],
    ["MULTIPOLYGON(((0 0,1 0,1 1,0 0)),EMPTY)", "MULTIPOLYGON (((0 0, 1 0, 1 1, 0 0)), EMPTY)"],
    ["MULTIPOLYGON(EMPTY)", "MULTIPOLYGON (EMPTY)"],
    ["GEOMETRYCOLLECTION(POINT(1 2), POINT(1 2 3))", "GEOMETRYCOLLECTION Z (POINT (1 2), POINT Z (1 2 3))"],
    ["GEOMETRYCOLLECTION EMPTY", "GEOMETRYCOLLECTION EMPTY"],
    ["POINT(0x1p3 +.5e+2)", "POINT (8 50)"],
    ["POINT(1.5e400 1e-400)", "POINT (Infinity 0)"],
    ["POINT\n(1\t2)", "POINT (1 2)"],
  ])("%j", (input, out) => {
    expect(core.writeWkt(core.readWkt(input))).toBe(out);
  });
});

describe("explainValidity (GEOS explain_validity)", () => {
  it.each([
    ["POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))", "Self-intersection[0.5 0.5]"],
    ["POLYGON((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))", "Hole lies outside shell[2 2]"],
    ["POLYGON((0 0,1 0,1 0,0 0))", "Too few points in geometry component[0 0]"],
    ["POLYGON((0 0, 1 0, 0 0))", "Too few points in geometry component[0 0]"],
    [
      "POLYGON((0 0,10 0,10 10,0 10,0 0),(1 1,9 1,9 9,1 9,1 1),(2 2,3 2,3 3,2 3,2 2))",
      "Holes are nested[2 2]",
    ],
    ["POLYGON((0 0,10 0,5 5,10 10,0 10,5 5,0 0))", "Ring Self-intersection[5 5]"],
    ["MULTIPOLYGON(((0 0,10 0,10 10,0 10,0 0)),((1 1,2 1,2 2,1 2,1 1)))", "Nested shells[1 1]"],
    [
      "POLYGON((0.123456789 0, 1.987654321 1.1111111, 1.5 0, 0.123456789 1, 0.123456789 0))",
      "Self-intersection[0.879609671783221 0.450687143897279]",
    ],
    ["LINESTRING(0 0, 0 0)", "Too few points in geometry component[0 0]"],
    ["LINESTRING(0 0, nan 1)", "Invalid Coordinate[nan 1]"],
    ["POLYGON((35.1 32.1, 35.3 32.2, 35.3 32.1, 35.1 32.2, 35.1 32.1))", "Self-intersection[35.2 32.15]"],
    ["POLYGON((0 0,10 0,10 10,5 0,0 10,0 0))", "Ring Self-intersection[5 0]"],
    ["POLYGON((0 0, 10 0, 10 10, 0 10, 0 0),(5 0, 6 5, 4 5, 5 0))", "Valid Geometry"],
    ["MULTILINESTRING((0 0,1 1),(0 1,1 0))", "Valid Geometry"],
  ])("%s", (wkt, reason) => {
    expect(core.explainValidity(core.readWkt(wkt))).toBe(reason);
  });

  it("make_valid keeps the enclosed area of a bow-tie", () => {
    const fixed = core.makeValid(core.readWkt("POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))"));
    expect(fixed.getGeometryType()).toBe("MultiPolygon");
    expect(fixed.getArea()).toBeCloseTo(0.5, 12);
  });
});

it("toGeojson / fromGeoJson / bbox / Issue.toDict", () => {
  const g = core.readWkt("POLYGON((0 0, 2 0, 2 1, 0 0))");
  expect(core.toGeojson(g)).toEqual({
    type: "Polygon",
    coordinates: [
      [
        [0, 0],
        [2, 0],
        [2, 1],
        [0, 0],
      ],
    ],
  });
  expect(core.toGeojson(core.readWkt("POINT Z (1 2 3)"))).toEqual({ type: "Point", coordinates: [1, 2, 3] });
  expect(core.bbox(g)).toEqual([0, 0, 2, 1]);
  expect(core.writeWkt(core.fromGeoJson(core.toGeojson(g)))).toBe("POLYGON ((0 0, 2 0, 2 1, 0 0))");
  expect(new core.Issue("x", "warning", "m").toDict()).toEqual({ code: "x", severity: "warning", message: "m" });
});
