"""Authoritative geometry operations (independent of any rendering engine).

Conventions
-----------
* Coordinates in WKT are interpreted in (x, y) order of the source CRS. For
  EPSG:4326 that means (longitude, latitude) – the convention used by WKT,
  GeoJSON and the user's Excel data.
* Normalized geometries are always EPSG:4326 (lon, lat).
* Nothing here repairs geometry silently. Problems are reported as issues.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Literal

import numpy as np
import shapely
from pyproj import CRS, Geod, Transformer
from pyproj.exceptions import CRSError
from shapely import wkt as shapely_wkt
from shapely.geometry import LineString, Point, Polygon, mapping
from shapely.geometry.base import BaseGeometry
from shapely.ops import substring
from shapely.validation import explain_validity

WGS84 = "EPSG:4326"
GEOD = Geod(ellps="WGS84")

SUPPORTED_TYPES = {
    "Point",
    "LineString",
    "Polygon",
    "MultiPoint",
    "MultiLineString",
    "MultiPolygon",
}

Severity = Literal["error", "warning", "info"]
Containment = Literal["INSIDE", "TOUCHES_BOUNDARY", "PARTIALLY_OUTSIDE", "OUTSIDE", "UNKNOWN"]


@dataclass
class Issue:
    code: str
    severity: Severity
    message: str

    def to_dict(self) -> dict:
        return {"code": self.code, "severity": self.severity, "message": self.message}


@dataclass
class ParsedGeometry:
    original_wkt: str
    geometry: BaseGeometry | None  # in source CRS
    normalized: BaseGeometry | None  # EPSG:4326
    issues: list[Issue] = field(default_factory=list)

    @property
    def is_valid(self) -> bool:
        return self.normalized is not None and not any(i.severity == "error" for i in self.issues)

    @property
    def geometry_type(self) -> str | None:
        return self.geometry.geom_type if self.geometry is not None else None


class CrsValidationError(ValueError):
    pass


@lru_cache(maxsize=32)
def resolve_crs(crs_text: str) -> CRS:
    try:
        crs = CRS.from_user_input(crs_text)
    except CRSError as exc:
        raise CrsValidationError(f"מערכת קואורדינטות לא מוכרת: {crs_text}") from exc
    return crs


@lru_cache(maxsize=32)
def _transformer(src: str, dst: str) -> Transformer:
    return Transformer.from_crs(resolve_crs(src), resolve_crs(dst), always_xy=True)


def shapely_transform(fn, geom: BaseGeometry) -> BaseGeometry:
    """Apply a vectorised (xs, ys) -> (xs, ys) function to all coordinates."""
    return shapely.transform(geom, lambda xy: np.column_stack(fn(xy[:, 0], xy[:, 1])))


def to_wgs84(geom: BaseGeometry, source_crs: str) -> BaseGeometry:
    if resolve_crs(source_crs) == resolve_crs(WGS84):
        return geom
    tr = _transformer(source_crs, WGS84)
    return shapely_transform(tr.transform, geom)


def transform_coords(
    coords: list[tuple[float, float]], source_crs: str, target_crs: str
) -> list[tuple[float, float]]:
    tr = _transformer(source_crs, target_crs)
    xs, ys = zip(*coords, strict=True)
    ox, oy = tr.transform(xs, ys)
    return list(zip(ox, oy, strict=True))


def _count_vertices(geom: BaseGeometry) -> int:
    return int(shapely.get_num_coordinates(geom))


def _check_lonlat_ranges(geom: BaseGeometry) -> list[Issue]:
    coords = shapely.get_coordinates(geom)
    if coords.size == 0:
        return []
    if not all(math.isfinite(v) for v in coords.flatten()):
        return [Issue("non_finite_coordinates", "error", "הגאומטריה מכילה קואורדינטות לא סופיות")]
    lon_ok = (coords[:, 0] >= -180).all() and (coords[:, 0] <= 180).all()
    lat_ok = (coords[:, 1] >= -90).all() and (coords[:, 1] <= 90).all()
    if not (lon_ok and lat_ok):
        return [
            Issue(
                "coordinates_out_of_range",
                "error",
                "קואורדינטות מחוץ לטווח קו אורך/רוחב תקין. ייתכן שה-CRS שנבחר שגוי "
                "או שסדר הצירים הפוך",
            )
        ]
    return []


def parse_wkt(text: str | None, source_crs: str, max_vertices: int = 200_000) -> ParsedGeometry:
    """Parse and validate a WKT string. Never repairs or closes geometry."""
    raw = "" if text is None else str(text)
    stripped = raw.strip()
    if not stripped:
        return ParsedGeometry(raw, None, None, [Issue("empty_wkt", "error", "תא הגאומטריה ריק")])
    try:
        geom = shapely_wkt.loads(stripped)
    except Exception as exc:  # shapely raises GEOSException / ShapelyError subclasses
        return ParsedGeometry(
            raw, None, None, [Issue("malformed_wkt", "error", f"WKT לא תקין: {exc}")]
        )

    issues: list[Issue] = []
    if geom.geom_type not in SUPPORTED_TYPES:
        issues.append(
            Issue("unsupported_type", "error", f"סוג גאומטריה לא נתמך: {geom.geom_type}")
        )
        return ParsedGeometry(raw, geom, None, issues)
    if geom.is_empty:
        issues.append(Issue("empty_geometry", "error", "הגאומטריה ריקה (EMPTY)"))
        return ParsedGeometry(raw, geom, None, issues)
    if geom.has_z:
        issues.append(
            Issue("z_ignored", "warning", "לגאומטריה ערכי Z; הם נשמרים במקור אך אינם משמשים לחישוב")
        )
        geom = shapely.force_2d(geom)
    n = _count_vertices(geom)
    if n > max_vertices:
        issues.append(
            Issue("too_many_vertices", "error", f"מספר הקודקודים ({n}) חורג מהמגבלה ({max_vertices})")
        )
        return ParsedGeometry(raw, geom, None, issues)

    try:
        normalized = to_wgs84(geom, source_crs)
    except CrsValidationError as exc:
        issues.append(Issue("invalid_crs", "error", str(exc)))
        return ParsedGeometry(raw, geom, None, issues)

    issues.extend(_check_lonlat_ranges(normalized))
    issues.extend(validate_topology(normalized))
    return ParsedGeometry(raw, geom, normalized, issues)


def validate_topology(geom: BaseGeometry) -> list[Issue]:
    issues: list[Issue] = []
    gt = geom.geom_type
    if gt in ("Polygon", "MultiPolygon"):
        if not geom.is_valid and _only_self_intersection(geom):
            # Allowed (user decision D-043): kept exactly as drawn/imported, never repaired. Computations
            # (containment, grading) use the area it encloses – see ``computable``.
            issues.append(Issue("self_intersecting_polygon", "warning", "הפוליגון חותך את עצמו"))
        elif not geom.is_valid:
            issues.append(
                Issue("invalid_polygon", "error", f"פוליגון לא תקין: {explain_validity(geom)}")
            )
        elif geom.area == 0:
            issues.append(Issue("degenerate_polygon", "error", "פוליגון בעל שטח אפס"))
    elif gt in ("LineString", "MultiLineString"):
        if not geom.is_valid:
            issues.append(Issue("invalid_line", "error", f"קו לא תקין: {explain_validity(geom)}"))
        elif geom.length == 0:
            issues.append(Issue("degenerate_line", "error", "קו באורך אפס"))
        elif not geom.is_simple:
            issues.append(Issue("self_intersecting_line", "warning", "הקו חותך את עצמו"))
    elif gt == "MultiPoint":
        if len({(p.x, p.y) for p in geom.geoms}) != len(geom.geoms):
            issues.append(Issue("duplicate_points", "warning", "קיימות נקודות כפולות"))
    return issues


def _only_self_intersection(geom: BaseGeometry) -> bool:
    """Invalid only because edges cross (bow-tie / figure-eight), with a non-empty enclosed area."""
    if "Self-intersection" not in explain_validity(geom):
        return False
    fixed = shapely.make_valid(geom)
    return not fixed.is_empty and fixed.area > 0


def computable(geom: BaseGeometry) -> BaseGeometry:
    """A geometry safe for topological operations. Valid input is returned unchanged; a self-intersecting polygon
    becomes the area it encloses (shapely.make_valid). Used only for computing – stored geometry is never changed."""
    return geom if geom.is_valid else shapely.make_valid(geom)


@dataclass
class BoundaryResult:
    polygon: Polygon | None
    issues: list[Issue]
    converted_from_linestring: bool = False

    @property
    def is_valid(self) -> bool:
        return self.polygon is not None and not any(i.severity == "error" for i in self.issues)


def normalize_boundary(parsed: ParsedGeometry) -> BoundaryResult:
    """Turn a parsed boundary geometry into a validated Polygon (EPSG:4326).

    * A valid Polygon is accepted directly.
    * A closed, simple LineString (a ring) is converted to a Polygon.
    * Open lines are NOT closed automatically; invalid geometry is NOT repaired.
    """
    issues = list(parsed.issues)
    if parsed.normalized is None or any(i.severity == "error" for i in issues):
        issues.append(Issue("boundary_unparseable", "error", "לא ניתן לפענח את גאומטריית התיחום"))
        return BoundaryResult(None, issues)

    geom = parsed.normalized
    if isinstance(geom, Polygon):
        if not geom.is_valid:  # a boundary must be a simple polygon (self-intersection is allowed for objects only)
            issues.append(Issue("boundary_invalid_polygon", "error", f"פוליגון התיחום אינו תקין: {explain_validity(geom)}"))
            return BoundaryResult(None, issues)
        return BoundaryResult(geom, issues)

    if isinstance(geom, LineString):
        coords = list(geom.coords)
        if not geom.is_closed:
            issues.append(
                Issue(
                    "boundary_not_closed",
                    "error",
                    "קו התיחום אינו סגור (הנקודה הראשונה שונה מהאחרונה). "
                    "המערכת אינה סוגרת קווים אוטומטית",
                )
            )
            return BoundaryResult(None, issues)
        if len(coords) < 4:
            issues.append(
                Issue("boundary_too_few_vertices", "error", "קו תיחום סגור חייב לכלול לפחות 3 קודקודים שונים")
            )
            return BoundaryResult(None, issues)
        if not geom.is_simple:
            issues.append(
                Issue("boundary_self_intersection", "error", "קו התיחום חותך את עצמו ואינו טבעת פשוטה")
            )
            return BoundaryResult(None, issues)
        poly = Polygon(coords)
        if not poly.is_valid:
            issues.append(
                Issue("boundary_invalid_polygon", "error", f"הטבעת אינה יוצרת פוליגון תקין: {explain_validity(poly)}")
            )
            return BoundaryResult(None, issues)
        if poly.area == 0:
            issues.append(Issue("boundary_degenerate", "error", "שטח התיחום הוא אפס"))
            return BoundaryResult(None, issues)
        issues.append(
            Issue("boundary_converted", "info", "קו סגור ותקין הומר לפוליגון תיחום")
        )
        return BoundaryResult(poly, issues, converted_from_linestring=True)

    issues.append(
        Issue(
            "boundary_unsupported_type",
            "error",
            f"גאומטריית תיחום מסוג {geom.geom_type} אינה נתמכת (נדרש POLYGON או LINESTRING סגור)",
        )
    )
    return BoundaryResult(None, issues)


def classify_containment(boundary: Polygon, geom: BaseGeometry) -> Containment:
    """Topological containment of ``geom`` relative to ``boundary``.

    * INSIDE            – entirely in the interior (does not touch the boundary line)
    * TOUCHES_BOUNDARY  – inside or outside but sharing only boundary points/edges
                          (no part beyond the boundary's interior), or touching from outside
    * PARTIALLY_OUTSIDE – part inside, part outside
    * OUTSIDE           – no common point at all
    """
    geom = computable(geom)
    if boundary.contains_properly(geom):
        return "INSIDE"
    if boundary.covers(geom):
        return "TOUCHES_BOUNDARY"
    if not boundary.intersects(geom):
        return "OUTSIDE"
    if boundary.touches(geom):
        return "TOUCHES_BOUNDARY"
    return "PARTIALLY_OUTSIDE"


def _local_aeqd(lon: float, lat: float) -> CRS:
    return CRS.from_proj4(
        f"+proj=aeqd +lat_0={lat} +lon_0={lon} +x_0=0 +y_0=0 +ellps=WGS84 +units=m +no_defs"
    )


@dataclass
class LineSnap:
    point: Point  # snapped position on the line (EPSG:4326)
    offset_m: float  # metric distance from the requested position to the line
    along_m: float  # geodesic distance from the line start to the snapped position


def snap_to_line(line: LineString, lon: float, lat: float) -> LineSnap:
    """Nearest point on ``line`` to (lon, lat), computed in a local metric projection."""
    local = _local_aeqd(lon, lat)
    fwd = Transformer.from_crs(resolve_crs(WGS84), local, always_xy=True)
    inv = Transformer.from_crs(local, resolve_crs(WGS84), always_xy=True)
    pline = shapely_transform(fwd.transform, line)
    ppt = Point(fwd.transform(lon, lat))
    d = pline.project(ppt)
    snapped_local = pline.interpolate(d)
    offset = float(ppt.distance(snapped_local))
    sx, sy = inv.transform(snapped_local.x, snapped_local.y)
    snapped = Point(sx, sy)
    along = geodesic_length_m(substring(line, 0, line.project(snapped))) if d > 0 else 0.0
    return LineSnap(snapped, offset, along)


def distance_to_line_m(line: LineString, lon: float, lat: float) -> float:
    local = _local_aeqd(lon, lat)
    fwd = Transformer.from_crs(resolve_crs(WGS84), local, always_xy=True)
    return float(shapely_transform(fwd.transform, line).distance(Point(fwd.transform(lon, lat))))


def metric_buffer(geom: BaseGeometry, meters: float) -> BaseGeometry:
    """Buffer a WGS84 geometry by a distance in metres.

    Uses a local azimuthal equidistant projection centred on the geometry, so
    the buffer distance is metric and not a naive degree offset.
    """
    if meters <= 0:
        return geom
    c = geom.representative_point()
    local = _local_aeqd(c.x, c.y)
    fwd = Transformer.from_crs(resolve_crs(WGS84), local, always_xy=True)
    inv = Transformer.from_crs(local, resolve_crs(WGS84), always_xy=True)
    projected = shapely_transform(fwd.transform, geom)
    buffered = projected.buffer(meters, quad_segs=16)
    return shapely_transform(inv.transform, buffered)


def geodesic_area_m2(geom: BaseGeometry) -> float:
    area, _perimeter = GEOD.geometry_area_perimeter(geom)
    return abs(area)


def geodesic_length_m(geom: BaseGeometry) -> float:
    return float(GEOD.geometry_length(geom))


def to_geojson(geom: BaseGeometry) -> dict:
    return mapping(geom)


def bbox(geom: BaseGeometry) -> list[float]:
    return [float(v) for v in geom.bounds]
