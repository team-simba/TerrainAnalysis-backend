"""Simulation-area boundary as an editable feature.

The boundary is the area's ``simulation_boundary`` GeoFeature. Editing it updates the area geometry
(extent, bbox, coverage) and re-classifies every feature of the area; deleting it leaves the area, its
terrain and its objects in place, with containment ``UNKNOWN`` (there is no boundary to test against).
Nothing is repaired or closed automatically – invalid boundaries are refused with the reasons.
"""

from __future__ import annotations

from shapely import wkt as swkt
from shapely.geometry import Polygon
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import orm
from app.services.geometry import core


def boundary_feature(session: Session, area_id: str | None, exclude_id: str | None = None) -> orm.GeoFeature | None:
    if not area_id:
        return None
    q = select(orm.GeoFeature).where(
        orm.GeoFeature.simulation_area_id == area_id, orm.GeoFeature.role == "simulation_boundary"
    )
    for f in session.scalars(q):
        if f.id != exclude_id and f.geometry_wkt:
            return f
    return None


def area_boundary(session: Session, area_id: str | None) -> Polygon | None:
    """The polygon features are tested against, or None when the area has no boundary."""
    f = boundary_feature(session, area_id)
    if f is None:
        return None
    g = swkt.loads(f.geometry_wkt)
    return g if isinstance(g, Polygon) else None


def containment(session: Session, area_id: str | None, geom) -> str:
    poly = area_boundary(session, area_id)
    return "UNKNOWN" if poly is None else core.classify_containment(poly, geom)


def reclassify_area(session: Session, area_id: str, poly: Polygon | None) -> None:
    for f in session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == area_id)):
        if f.role == "simulation_boundary":
            continue
        f.containment = (
            core.classify_containment(poly, swkt.loads(f.geometry_wkt)) if (poly is not None and f.geometry_wkt)
            else "UNKNOWN"
        )


def apply_boundary(session: Session, area: orm.SimulationArea, poly: Polygon) -> None:
    """Make ``poly`` the area's geometry (extent + coverage) and re-classify its features."""
    from app.services.datasets import registry

    coverage = core.metric_buffer(poly, area.coverage_buffer_m)
    rp = poly.representative_point()
    area.geometry_wkt = poly.wkt
    area.geometry_geojson = core.to_geojson(poly)
    area.bbox = core.bbox(poly)
    area.representative_point = [rp.x, rp.y]
    area.area_m2 = core.geodesic_area_m2(poly)
    area.coverage_wkt = coverage.wkt
    session.flush()
    ds = session.get(orm.Dataset, area.dataset_id) if area.dataset_id else None
    if ds is None or not registry.dataset_covers(ds, area):
        # Prefer a dataset that covers the new extent; otherwise keep the current one (partial coverage is
        # reported by the measurement engine per point, never invented).
        prev = (area.dataset_id, area.dataset_version)
        if registry.auto_assign_dataset(session, area) is None:
            area.dataset_id, area.dataset_version = prev
    reclassify_area(session, area.id, poly)


def parse_boundary(wkt_text: str, crs: str, max_vertices: int):
    """Parse + validate a boundary (POLYGON or closed simple LINESTRING). Returns (polygon, issues)."""
    result = core.normalize_boundary(core.parse_wkt(wkt_text, crs, max_vertices))
    return (result.polygon if result.is_valid else None), [i.to_dict() for i in result.issues]
