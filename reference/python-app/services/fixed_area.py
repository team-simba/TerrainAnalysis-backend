"""The fixed simulation area: shipped with the program and active every time the app starts.

The area is DATA, not code: ``<seed dir>/area.json`` names it, gives its boundary (WKT + explicit CRS) and the
dataset folder (``<seed dir>/datasets/<id>``) that provides its terrain and imagery. On every start-up – and after a
backup is restored – the app makes sure that:

* the seed dataset folder exists in the data directory (copied from the program folder when missing) and is
  registered;
* the area exists under its stable id (recreated from the seed when missing, e.g. after restoring an older backup),
  linked to the seed dataset when that dataset covers it;
* it is the active area.

Nothing here is repaired or invented: an invalid seed boundary or a broken dataset is logged and skipped. The area
cannot be deleted from the instructor screen (it would come back on the next start anyway).
"""

from __future__ import annotations

import json
import logging
import shutil
from dataclasses import dataclass
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import orm
from app.services.datasets import registry
from app.services.geometry import boundary, core

log = logging.getLogger("app.fixed_area")


@dataclass(frozen=True)
class FixedAreaSpec:
    area_id: str
    name: str
    source_crs: str
    boundary_wkt: str
    dataset_id: str | None
    home_bbox: list[float] | None = None


def _bbox_or_none(v) -> list[float] | None:
    if not isinstance(v, list) or len(v) != 4:
        return None
    w, s, e, n = (float(x) for x in v)
    return [w, s, e, n] if w < e and s < n else None


def fixed_home_bbox() -> list[float] | None:
    spec = load_spec()
    return spec.home_bbox if spec else None


def load_spec(seed_dir: Path | None = None) -> FixedAreaSpec | None:
    seed_dir = seed_dir or get_settings().resolved_seed_dir
    path = seed_dir / "area.json"
    if not path.exists():
        return None
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return FixedAreaSpec(
            area_id=str(raw["area_id"]),
            name=str(raw["name"]),
            source_crs=str(raw["source_crs"]),
            boundary_wkt=str(raw["boundary_wkt"]),
            dataset_id=raw.get("dataset_id"),
            home_bbox=_bbox_or_none(raw.get("home_view_bbox")),
        )
    except (OSError, ValueError, KeyError) as exc:
        log.error("fixed area seed is unreadable (%s): %s", path, exc)
        return None


def fixed_area_id() -> str | None:
    spec = load_spec()
    return spec.area_id if spec else None


def areas_locked() -> bool:
    """With a fixed area the set of areas is closed: no new areas (import / DEMO), no switching to another one,
    and the fixed area's boundary cannot be changed."""
    return load_spec() is not None


def fixed_dataset_id() -> str | None:
    spec = load_spec()
    return spec.dataset_id if spec else None


def _covers_area(ds: orm.Dataset, area: orm.SimulationArea) -> bool:
    from shapely import wkt as swkt

    if not ds.coverage_wkt or not area.geometry_wkt:
        return False
    return swkt.loads(ds.coverage_wkt).covers(swkt.loads(area.geometry_wkt))


def _manifest_version(folder: Path) -> str | None:
    try:
        return str(json.loads((folder / "dataset.json").read_text(encoding="utf-8")).get("version"))
    except (OSError, ValueError):
        return None


def _ensure_dataset(session: Session, spec: FixedAreaSpec) -> orm.Dataset | None:
    if not spec.dataset_id:
        return None
    settings = get_settings()
    target = settings.datasets_dir / spec.dataset_id
    source = settings.resolved_seed_dir / "datasets" / spec.dataset_id
    if _manifest_version(source) is not None and _manifest_version(target) not in (None, _manifest_version(source)):
        # the program ships a newer version of the area's data (e.g. re-packed with overviews): replace the copy
        log.info("fixed area dataset %s: %s -> %s", spec.dataset_id, _manifest_version(target), _manifest_version(source))
        registry.close_all_handles()
        shutil.rmtree(target, ignore_errors=True)
        shutil.rmtree(settings.resolved_data_dir / "tiles" / spec.dataset_id, ignore_errors=True)
    if not (target / "dataset.json").exists():
        if not (source / "dataset.json").exists():
            log.error("fixed area dataset %s is missing (not in %s nor %s)", spec.dataset_id, target, source)
            return session.get(orm.Dataset, spec.dataset_id)
        registry.close_all_handles()
        shutil.rmtree(target, ignore_errors=True)
        shutil.copytree(source, target)
        log.info("fixed area dataset %s copied into the data folder", spec.dataset_id)
        ds = None
    else:
        ds = session.get(orm.Dataset, spec.dataset_id)
    if ds is None:
        try:
            ds = registry.register_from_manifest(session, settings.datasets_dir, target)
            session.flush()
        except registry.DatasetError as exc:
            log.error("fixed area dataset %s could not be registered: %s", spec.dataset_id, exc.message)
            return None
    return ds


def _create_area(session: Session, spec: FixedAreaSpec) -> orm.SimulationArea | None:
    settings = get_settings()
    poly, issues = boundary.parse_boundary(spec.boundary_wkt, spec.source_crs, settings.max_vertices_per_geometry)
    if poly is None:
        log.error("fixed area boundary is invalid – area not created: %s", issues)
        return None
    original_type = core.parse_wkt(spec.boundary_wkt, spec.source_crs).geometry_type or ""
    area = orm.SimulationArea(
        id=spec.area_id,
        name=spec.name,
        original_wkt=spec.boundary_wkt,
        original_geometry_type=original_type,
        source_crs=spec.source_crs,
        geometry_wkt=poly.wkt,
        geometry_geojson=core.to_geojson(poly),
        bbox=core.bbox(poly),
        representative_point=[0.0, 0.0],
        area_m2=0.0,
        coverage_buffer_m=settings.coverage_buffer_m,
        coverage_wkt=poly.wkt,
        validation_status="VALID",
        validation_messages=issues,
        is_active=False,
    )
    session.add(area)
    session.flush()
    _add_boundary_feature(session, spec, area, poly, issues)
    log.info("fixed area %s created from the seed", spec.area_id)
    return area


def _add_boundary_feature(session: Session, spec: FixedAreaSpec, area: orm.SimulationArea, poly, issues) -> None:
    original_type = core.parse_wkt(spec.boundary_wkt, spec.source_crs).geometry_type or ""
    session.add(
        orm.GeoFeature(
            role="simulation_boundary",
            label=spec.name,
            geometry_type="Polygon",
            original_wkt=spec.boundary_wkt,
            source_crs=spec.source_crs,
            geometry_wkt=poly.wkt,
            geometry_geojson=core.to_geojson(poly),
            validity="VALID",
            validation_messages=issues,
            containment="INSIDE",
            simulation_area_id=area.id,
            properties={"original_geometry_type": original_type, "source": "fixed_area_seed"},
        )
    )
    session.flush()
    boundary.apply_boundary(session, area, poly)  # extent, coverage, metrics, re-classify the objects


def _ensure_boundary(session: Session, spec: FixedAreaSpec, area: orm.SimulationArea) -> None:
    """The fixed area's boundary cannot be deleted or edited (areas are locked); it follows the seed: one lost earlier
    is put back (otherwise every object would read "ללא תיחום"), and a boundary the program now ships differently
    (e.g. a larger area) replaces the installed one – objects keep their coordinates and are re-classified."""
    f = boundary.boundary_feature(session, area.id)
    if f is not None and f.original_wkt == spec.boundary_wkt and f.source_crs == spec.source_crs:
        return
    poly, issues = boundary.parse_boundary(spec.boundary_wkt, spec.source_crs, get_settings().max_vertices_per_geometry)
    if poly is None:
        log.error("fixed area boundary is invalid – not applied: %s", issues)
        return
    if f is None:
        _add_boundary_feature(session, spec, area, poly, issues)
        log.info("fixed area %s: missing boundary restored from the seed", spec.area_id)
        return
    f.original_wkt, f.source_crs = spec.boundary_wkt, spec.source_crs
    f.geometry_wkt, f.geometry_geojson = poly.wkt, core.to_geojson(poly)
    f.validation_messages = issues
    area.original_wkt, area.source_crs = spec.boundary_wkt, spec.source_crs
    session.flush()
    boundary.apply_boundary(session, area, poly)
    log.info("fixed area %s: boundary updated from the seed", spec.area_id)


def ensure_fixed_area(session: Session) -> orm.SimulationArea | None:
    """Make the seed area exist, have its terrain, and be the active area. Safe to call repeatedly."""
    spec = load_spec()
    if spec is None:
        return None
    try:
        ds = _ensure_dataset(session, spec)
        area = session.get(orm.SimulationArea, spec.area_id) or _create_area(session, spec)
        if area is None:
            session.rollback()
            return None
        _ensure_boundary(session, spec, area)
        # DEMO terrain is never attached to a real area (only to a "[DEMO]" one)
        if ds is not None and (ds.status != "DEMO" or area.name.startswith("[DEMO]")):
            # the seed names the area's dataset: it must cover the area itself (not necessarily the display margin
            # around it, where the terrain fades out anyway)
            if area.dataset_id != ds.id and _covers_area(ds, area):
                area.dataset_id, area.dataset_version = ds.id, ds.version
            elif area.dataset_id == ds.id and area.dataset_version != ds.version:
                area.dataset_version = ds.version
        for other in session.scalars(select(orm.SimulationArea).where(orm.SimulationArea.is_active)):
            other.is_active = False
        area.is_active = True
        session.commit()
        return area
    except Exception:
        session.rollback()
        log.exception("fixed area could not be ensured")
        return None
