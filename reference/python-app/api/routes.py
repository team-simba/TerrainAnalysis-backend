"""Versioned REST API (``/api/v1``)."""

from __future__ import annotations

import logging
import os
import re
import shutil
import threading
import uuid
from pathlib import Path

import pyproj
import rasterio
from fastapi import APIRouter, Depends, File, Query, Request, Response, UploadFile
from shapely import get_num_coordinates
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app import __version__
from app.api.common import (
    ApiError,
    area_out,
    client_id,
    dataset_out,
    ensure_areas_unlocked,
    get_area_or_404,
    resolve_area,
    visible_to,
)
from app.config import get_settings
from app.database.session import get_session
from app.models import orm, schemas
from app.services.datasets import raster, registry
from app.services.fixed_area import fixed_area_id
from app.services.geometry import core
from app.services.imports import excel
from app.services.measurement import engine

log = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1")
ERR = {"model": schemas.ErrorResponse}
RESPONSES = {400: ERR, 404: ERR, 409: ERR, 422: ERR}


# --- health -------------------------------------------------------------------

@router.get("/health", response_model=schemas.HealthOut, tags=["health"])
def health(session: Session = Depends(get_session)):
    session.execute(text("SELECT 1"))
    return schemas.HealthOut(
        status="ok",
        version=__version__,
        database="mongodb",
        gdal_version=rasterio.__gdal_version__,
        proj_version=pyproj.proj_version_str,
    )


# --- simulation areas -----------------------------------------------------------

@router.get("/simulation-areas", response_model=list[schemas.SimulationAreaOut], tags=["simulation-areas"])
def list_areas(session: Session = Depends(get_session)):
    areas = session.scalars(select(orm.SimulationArea).order_by(orm.SimulationArea.created_at.desc()))
    return [area_out(a) for a in areas]


@router.get("/simulation-areas/{area_id}", response_model=schemas.SimulationAreaOut, responses=RESPONSES, tags=["simulation-areas"])
def get_area(area_id: str, session: Session = Depends(get_session)):
    return area_out(get_area_or_404(session, area_id))


@router.post("/simulation-areas/{area_id}/activate", response_model=schemas.SimulationAreaOut, responses=RESPONSES, tags=["simulation-areas"])
def activate_area(area_id: str, session: Session = Depends(get_session)):
    area = get_area_or_404(session, area_id)
    if area_id != fixed_area_id():
        ensure_areas_unlocked()
    if area.validation_status != "VALID":
        raise ApiError(409, "area_invalid", "לא ניתן להפעיל אזור סימולציה שתיחומו אינו תקין")
    for a in session.scalars(select(orm.SimulationArea).where(orm.SimulationArea.is_active)):
        a.is_active = False
    area.is_active = True
    session.commit()
    return area_out(area)


@router.get("/simulation-areas/{area_id}/features", response_model=list[schemas.FeatureOut], responses=RESPONSES, tags=["simulation-areas"])
def area_features(area_id: str, request: Request, session: Session = Depends(get_session)):
    get_area_or_404(session, area_id)
    client = client_id(request)
    q = select(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == area_id).order_by(
        orm.GeoFeature.source_row.is_(None), orm.GeoFeature.source_row, orm.GeoFeature.created_at
    )
    return [f for f in session.scalars(q) if visible_to(f, client)]


@router.post("/simulation-areas/{area_id}/validate-features", response_model=list[schemas.ContainmentOut], responses=RESPONSES, tags=["simulation-areas"])
def validate_features(area_id: str, request: Request, session: Session = Depends(get_session)):
    from app.services.geometry.boundary import area_boundary

    get_area_or_404(session, area_id)
    boundary = area_boundary(session, area_id)
    out = []
    for f in session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == area_id)):
        if f.role == "simulation_boundary" or not f.geometry_wkt:
            continue
        c = ("UNKNOWN" if boundary is None
             else core.classify_containment(boundary, core.shapely_wkt.loads(f.geometry_wkt)))
        if visible_to(f, client_id(request)):
            out.append(schemas.ContainmentOut(feature_id=f.id, label=f.label, containment=c,
                                              changed=c != f.containment))
        f.containment = c
    session.commit()
    return out


# --- datasets -------------------------------------------------------------------

@router.get("/datasets", response_model=list[schemas.DatasetOut], tags=["datasets"])
def list_datasets(session: Session = Depends(get_session)):
    return [dataset_out(d) for d in session.scalars(select(orm.Dataset).order_by(orm.Dataset.name))]


@router.post("/datasets/scan", tags=["datasets"])
def scan_datasets(session: Session = Depends(get_session)):
    """Register datasets found in the local ``data/datasets`` folder (server-side only)."""
    found, errors = registry.scan_datasets(session, get_settings().datasets_dir)
    assigned = []
    # Areas already using a re-registered dataset follow its new version.
    versions = {d.id: d.version for d in found}
    for area in session.scalars(select(orm.SimulationArea).where(orm.SimulationArea.dataset_id.in_(list(versions)))):
        area.dataset_version = versions[area.dataset_id]
    for area in session.scalars(select(orm.SimulationArea).where(orm.SimulationArea.dataset_id.is_(None))):
        ds = registry.auto_assign_dataset(session, area)
        if ds:
            assigned.append({"area_id": area.id, "dataset_id": ds.id})
    session.commit()
    return {"registered": [dataset_out(d) for d in found], "errors": errors, "assigned": assigned}


@router.get("/datasets/{dataset_id}", response_model=schemas.DatasetOut, responses=RESPONSES, tags=["datasets"])
def get_dataset(dataset_id: str, session: Session = Depends(get_session)):
    d = session.get(orm.Dataset, dataset_id)
    if d is None:
        raise ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא")
    return dataset_out(d)


def _handle(session: Session, dataset_id: str, kind: str):
    d = registry.dataset_for_tiles(session, dataset_id)
    if d is None:
        raise ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא")
    try:
        return d, registry.get_handle(get_settings().datasets_dir, d, kind)
    except registry.DatasetError as exc:
        raise ApiError(409, exc.code, exc.message) from exc


def _tile_cache(d: orm.Dataset, kind: str, z: int, x: int, y: int) -> Path | None:
    """Display tiles are kept on disk once generated (per dataset version and rendering style), so a tile is only
    ever cut from the rasters once. DEMO data is regenerated freely and is never cached."""
    if d.status == "DEMO":
        return None
    version = re.sub(r"[^A-Za-z0-9._+-]", "_", d.version or "0")
    return (get_settings().resolved_data_dir / "tiles" / re.sub(r"[^A-Za-z0-9._-]", "_", d.id)
            / f"{version}-s{raster.TILE_STYLE}" / kind / str(z) / str(x) / f"{y}.bin")


# Imagery tiles are cut + compressed on demand when not pre-rendered: on a small server (0.1 CPU) many at once only
# queue up and exhaust memory – at most two are rendered at the same time, the rest wait their turn.
_RENDER_SLOTS = threading.BoundedSemaphore(2)


def _cached_tile(path: Path | None, produce, heavy: bool = False) -> bytes:
    if path is not None and path.exists():
        return path.read_bytes()
    if heavy:
        with _RENDER_SLOTS:
            if path is not None and path.exists():  # rendered by another request meanwhile
                return path.read_bytes()
            return _store(path, produce())
    return _store(path, produce())


def _store(path: Path | None, data: bytes) -> bytes:
    if path is not None:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(f".{threading.get_ident()}.tmp")
            tmp.write_bytes(data)
            os.replace(tmp, path)
        except OSError:  # a cache that cannot be written only costs speed
            pass
    return data


def _tile_headers(request: Request) -> dict:
    """The client puts the dataset version in tile URLs (?v=): such a tile never changes – the browser keeps it."""
    if request.query_params.get("v"):
        return {"Cache-Control": "public, max-age=31536000, immutable"}
    return {"Cache-Control": "max-age=3600"}


def _check_tile(z: int, x: int, y: int) -> None:
    if not (0 <= z <= 22 and 0 <= x < 2 ** (z + 1) and 0 <= y < 2**z):
        raise ApiError(400, "bad_tile", "אריח מחוץ לטווח")


@router.get("/datasets/{dataset_id}/terrain/{z}/{x}/{y}", tags=["datasets"], response_class=Response,
            summary="Visualization heightmap tile (Float32 LE, size×size, north→south). NOT for measurement.")
def terrain_tile(dataset_id: str, z: int, x: int, y: int, request: Request, size: int = Query(65, ge=2, le=257),
                 session: Session = Depends(get_session)):
    _check_tile(z, x, y)
    d, h = _handle(session, dataset_id, "elevation")
    data = _cached_tile(_tile_cache(d, f"terrain{size}", z, x, y), lambda: raster.heightmap_tile(h, z, x, y, size))
    return Response(data, media_type="application/octet-stream", headers=_tile_headers(request))


@router.get("/datasets/{dataset_id}/imagery/{z}/{x}/{y}.png", tags=["datasets"], response_class=Response)
def imagery_tile(dataset_id: str, z: int, x: int, y: int, request: Request, session: Session = Depends(get_session)):
    _check_tile(z, x, y)
    d = registry.dataset_for_tiles(session, dataset_id)
    if d is None:
        raise ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא")
    if d.imagery_path:
        _d, h = _handle(session, dataset_id, "imagery")
        make = raster.raster_imagery_tile
    elif d.status == "DEMO" and d.elevation_path:
        _d, h = _handle(session, dataset_id, "elevation")
        make = raster.demo_imagery_tile
    elif d.derived_imagery == "hillshade" and d.elevation_path:
        _d, h = _handle(session, dataset_id, "elevation")
        make = raster.hillshade_tile
    else:
        raise ApiError(404, "no_imagery", "אין תצלום מקומי במאגר זה")
    # Transparent (not 204) outside the imagery: the client layer has no rectangle limit, so Cesium never
    # clamps/stretches edge pixels across tiles that lie outside the imagery.
    img = _cached_tile(_tile_cache(d, "imagery", z, x, y), lambda: make(h, z, x, y) or raster.transparent_tile(),
                       heavy=True)
    return Response(img, media_type=raster.tile_media_type(img), headers=_tile_headers(request))


@router.get("/datasets/{dataset_id}/surround.jpg", tags=["datasets"], response_class=Response,
            summary="Blurred surround around the imagery (display only, never a data source)")
def imagery_surround(dataset_id: str, session: Session = Depends(get_session)):
    d = registry.dataset_for_tiles(session, dataset_id)
    if d is None:
        raise ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא")
    if not d.imagery_path or not d.coverage_wkt:
        raise ApiError(404, "no_imagery", "אין תצלום מקומי במאגר זה")
    cov = core.shapely_wkt.loads(d.coverage_wkt).bounds
    cache = get_settings().resolved_data_dir / "terrain" / f"surround-s{raster.SURROUND_STYLE}-{d.id}-{d.version}.jpg"
    if not cache.exists():
        _d, h = _handle(session, dataset_id, "imagery")
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_bytes(raster.surround_image(h, tuple(cov)))
    w, s, e, n = raster.surround_bounds(tuple(cov))
    return Response(cache.read_bytes(), media_type="image/jpeg",
                    headers={"Cache-Control": "max-age=86400", "X-Surround-Bounds": f"{w},{s},{e},{n}"})


# --- imports --------------------------------------------------------------------

@router.get("/imports/template", tags=["imports"], response_class=Response,
            summary="Example XLSX in the expected import format (example data, to be replaced)")
def import_template(
    area_id: str | None = Query(default=None, description="Build the example for this area (its boundary + sample objects inside it)"),
    session: Session = Depends(get_session),
):
    from urllib.parse import quote

    from shapely import wkt as swkt

    from app.services.imports.template import build_template

    boundary = None
    if area_id:
        boundary = swkt.loads(get_area_or_404(session, area_id).geometry_wkt)
    name = "דוגמה_ייבוא_אזור_סימולציה.xlsx"
    return Response(
        build_template(boundary, boundary_name=get_settings().default_boundary_name),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f"attachment; filename=\"example.xlsx\"; filename*=UTF-8''{quote(name)}"},
    )


@router.post("/imports/upload", response_model=schemas.UploadOut, responses=RESPONSES, tags=["imports"])
def upload_import(file: UploadFile = File(...)):
    settings = get_settings()
    name = Path(file.filename or "upload.xlsx").name
    if not name.lower().endswith(".xlsx"):
        raise ApiError(400, "not_xlsx", "יש להעלות קובץ XLSX בלבד")
    settings.imports_dir.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    dest = settings.imports_dir / f"{token}.xlsx"
    written = 0
    with dest.open("wb") as out:
        while chunk := file.file.read(1 << 20):
            written += len(chunk)
            if written > settings.max_upload_bytes:
                out.close()
                dest.unlink(missing_ok=True)
                raise ApiError(400, "file_too_large", "הקובץ גדול מהמותר")
            out.write(chunk)
    (settings.imports_dir / f"{token}.name").write_text(name, encoding="utf-8")
    try:
        sheets = excel.list_sheets(dest)
    except excel.ImportError_ as exc:
        dest.unlink(missing_ok=True)
        raise ApiError(400, exc.code, exc.message) from exc
    return schemas.UploadOut(token=token, file_name=name, file_sha256=excel.file_sha256(dest), sheets=sheets)


def _run_preview(opts: schemas.ImportOptions, session: Session) -> tuple[excel.PreviewResult, Path]:
    settings = get_settings()
    if not opts.crs_confirmed:
        raise ApiError(422, "crs_not_confirmed", "יש לאשר במפורש את מערכת הקואורדינטות של קובץ המקור")
    try:
        path = excel.stored_upload_path(settings.imports_dir, opts.token)
        return excel.preview_import(
            path,
            sheet=opts.sheet,
            name_column=opts.name_column,
            geometry_column=opts.geometry_column,
            header_rows=opts.header_rows,
            source_crs=opts.source_crs,
            boundary_name=opts.boundary_name or settings.default_boundary_name,
            max_vertices=settings.max_vertices_per_geometry,
            session=session,
        ), path
    except excel.ImportError_ as exc:
        raise ApiError(400, exc.code, exc.message) from exc


def _preview_out(p: excel.PreviewResult) -> schemas.PreviewOut:
    rows = []
    for r in p.rows:
        norm = r.parsed.normalized
        rows.append(schemas.PreviewRowOut(
            sheet=r.sheet, row_number=r.row_number, name=r.name, original_wkt=r.original_wkt,
            geometry_type=r.parsed.geometry_type,
            vertex_count=int(get_num_coordinates(r.parsed.geometry)) if r.parsed.geometry is not None else None,
            validity=r.validity, is_boundary=r.is_boundary, containment=r.containment,
            issues=r.all_issues(),
            geometry_geojson=core.to_geojson(norm) if norm is not None and r.parsed.is_valid else None,
        ))
    summary = {
        "total_rows": len(p.rows),
        "valid": sum(1 for r in p.rows if r.validity == "VALID"),
        "invalid": sum(1 for r in p.rows if r.validity == "INVALID"),
        "containment": excel._containment_counts(p.rows),
    }
    b = p.boundary
    return schemas.PreviewOut(
        sheet=p.sheet, header_rows=p.header_rows, source_crs=p.source_crs, boundary_name=p.boundary_name,
        can_commit=p.can_commit, file_issues=[i.to_dict() for i in p.file_issues],
        boundary_issues=[i.to_dict() for i in b.issues] if b else [],
        boundary_geojson=core.to_geojson(b.polygon) if b and b.is_valid else None,
        boundary_converted_from_linestring=bool(b and b.converted_from_linestring),
        summary=summary, rows=rows,
    )


@router.post("/imports/preview", response_model=schemas.PreviewOut, responses=RESPONSES, tags=["imports"])
def preview_import(opts: schemas.ImportOptions, session: Session = Depends(get_session)):
    p, _ = _run_preview(opts, session)
    return _preview_out(p)


@router.post("/imports/commit", response_model=schemas.CommitOut, responses=RESPONSES, tags=["imports"])
def commit_import(opts: schemas.ImportCommit, session: Session = Depends(get_session)):
    ensure_areas_unlocked()  # every import creates a new area
    settings = get_settings()
    p, path = _run_preview(opts, session)
    if not p.can_commit:
        raise ApiError(409, "cannot_commit", "לא ניתן לבצע ייבוא: תיחום אזור הסימולציה אינו תקין",
                       details=_preview_out(p).model_dump(include={"file_issues", "boundary_issues"}))
    name_file = settings.imports_dir / f"{opts.token}.name"
    file_name = name_file.read_text(encoding="utf-8") if name_file.exists() else path.name
    buffer_m = opts.coverage_buffer_m if opts.coverage_buffer_m is not None else settings.coverage_buffer_m
    batch, area = excel.commit_import(
        session, p, file_name=file_name,
        mapping=opts.model_dump(include={"sheet", "name_column", "geometry_column", "header_rows", "boundary_name"}),
        coverage_buffer_m=buffer_m, area_name=opts.area_name, activate=opts.activate,
    )
    ds = registry.auto_assign_dataset(session, area)
    session.commit()
    count = session.query(orm.GeoFeature).filter_by(import_batch_id=batch.id).count()
    log.info("import committed", extra={"batch": batch.id, "area": area.id, "features": count})
    return schemas.CommitOut(import_batch_id=batch.id, simulation_area=area_out(area),
                             feature_count=count, dataset_assigned=ds.id if ds else None)


# --- geo / measurement ----------------------------------------------------------

@router.post("/geo/transform", response_model=schemas.TransformOut, responses=RESPONSES, tags=["measure"])
def geo_transform(body: schemas.TransformIn):
    try:
        coords = core.transform_coords(body.coordinates, body.source_crs, body.target_crs)
    except core.CrsValidationError as exc:
        raise ApiError(400, "invalid_crs", str(exc)) from exc
    return schemas.TransformOut(source_crs=body.source_crs, target_crs=body.target_crs, coordinates=coords)


def _ctx(session: Session, area_id: str | None) -> engine.Context:
    area = resolve_area(session, area_id)
    if area is None or area.dataset_id is None:
        return engine.Context(None, None)
    d = session.get(orm.Dataset, area.dataset_id)
    try:
        h = registry.get_handle(get_settings().datasets_dir, d, "elevation") if d else None
    except registry.DatasetError as exc:
        raise ApiError(409, exc.code, exc.message) from exc
    return engine.Context(d, h)


def _measure(fn):
    try:
        return fn().to_dict()
    except engine.MeasurementError as exc:
        raise ApiError(422, exc.code, exc.message) from exc


@router.post("/measure/distance", response_model=schemas.MeasurementOut, responses=RESPONSES, tags=["measure"])
def measure_distance(body: schemas.DistanceIn, session: Session = Depends(get_session)):
    ctx = _ctx(session, body.simulation_area_id)
    return _measure(lambda: engine.distance(ctx, [(p.lon, p.lat) for p in body.points], body.mode))


@router.post("/measure/elevation", response_model=schemas.MeasurementOut, responses=RESPONSES, tags=["measure"])
def measure_elevation(body: schemas.ElevationIn, session: Session = Depends(get_session)):
    ctx = _ctx(session, body.simulation_area_id)
    return _measure(lambda: engine.elevation(ctx, body.point.lon, body.point.lat))


@router.post("/measure/profile", responses=RESPONSES, tags=["measure"],
             summary="Elevation/slope profile along a path, sampled from the original DEM")
def measure_profile(body: schemas.DistanceIn, session: Session = Depends(get_session)):
    ctx = _ctx(session, body.simulation_area_id)
    return _measure(lambda: engine.profile(ctx, [(p.lon, p.lat) for p in body.points]))


@router.post("/measure/slope", response_model=schemas.MeasurementOut, responses=RESPONSES, tags=["measure"])
def measure_slope(body: schemas.SlopeIn, session: Session = Depends(get_session)):
    ctx = _ctx(session, body.simulation_area_id)
    return _measure(lambda: engine.slope(ctx, (body.a.lon, body.a.lat), (body.b.lon, body.b.lat)))


# --- demo environment -------------------------------------------------------------

@router.post("/demo/setup", response_model=schemas.CommitOut, tags=["demo"])
def demo_setup(session: Session = Depends(get_session)):
    """Create the clearly-labelled DEMO environment from the bundled synthetic fixture."""
    ensure_areas_unlocked()
    settings = get_settings()
    from app.services.imports.fixtures import DEMO_FIXTURE_CRS, build_fixture_workbook

    settings.imports_dir.mkdir(parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    path = settings.imports_dir / f"{token}.xlsx"
    build_fixture_workbook(path)
    (settings.imports_dir / f"{token}.name").write_text("DEMO_synthetic_fixture.xlsx", encoding="utf-8")
    p = excel.preview_import(path, sheet=None, source_crs=DEMO_FIXTURE_CRS,
                             boundary_name=settings.default_boundary_name, session=None)
    batch, area = excel.commit_import(session, p, file_name="DEMO_synthetic_fixture.xlsx", mapping={},
                                      coverage_buffer_m=settings.coverage_buffer_m,
                                      area_name=f"[DEMO] {p.boundary_name}")
    cov = core.shapely_wkt.loads(area.coverage_wkt).bounds
    folder = settings.datasets_dir / registry.DEMO_DATASET_ID
    if not (folder / "dataset.json").exists():
        registry.generate_demo_dataset(settings.datasets_dir, tuple(cov))
    registry.close_all_handles()
    ds = registry.register_from_manifest(session, settings.datasets_dir, folder)
    session.flush()
    if not registry.dataset_covers(ds, area):
        shutil.rmtree(folder, ignore_errors=True)
        registry.generate_demo_dataset(settings.datasets_dir, tuple(cov))
        ds = registry.register_from_manifest(session, settings.datasets_dir, folder)
    area.dataset_id, area.dataset_version = ds.id, ds.version
    session.flush()
    from app.services.exercises.demo import build_demo_exercise

    build_demo_exercise(session, area)
    session.commit()
    count = session.query(orm.GeoFeature).filter_by(import_batch_id=batch.id).count()
    return schemas.CommitOut(import_batch_id=batch.id, simulation_area=area_out(area),
                             feature_count=count, dataset_assigned=ds.id)
