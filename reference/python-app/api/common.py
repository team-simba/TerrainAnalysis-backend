from __future__ import annotations

import re

from fastapi import HTTPException, Request
from shapely import wkt as swkt
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import orm, schemas
from app.services.fixed_area import fixed_area_id, fixed_home_bbox
from app.services.geometry import core


class ApiError(HTTPException):
    def __init__(self, status_code: int, code: str, message: str, details=None):
        super().__init__(status_code=status_code, detail={"code": code, "message": message, "details": details})


def coverage_bbox(wkt_text: str | None) -> list[float] | None:
    return core.bbox(swkt.loads(wkt_text)) if wkt_text else None


def area_out(a: orm.SimulationArea) -> schemas.SimulationAreaOut:
    return schemas.SimulationAreaOut(
        id=a.id,
        name=a.name,
        original_wkt=a.original_wkt,
        original_geometry_type=a.original_geometry_type,
        source_crs=a.source_crs,
        geometry_wkt=a.geometry_wkt,
        geometry_geojson=a.geometry_geojson,
        bbox=a.bbox,
        representative_point=a.representative_point,
        area_m2=a.area_m2,
        coverage_buffer_m=a.coverage_buffer_m,
        coverage_bbox=coverage_bbox(a.coverage_wkt) or a.bbox,
        validation_status=a.validation_status,
        validation_messages=a.validation_messages,
        dataset_id=a.dataset_id,
        dataset_version=a.dataset_version,
        is_active=a.is_active,
        is_demo=a.name.startswith("[DEMO]"),
        is_fixed=a.id == fixed_area_id(),
        home_bbox=fixed_home_bbox() if a.id == fixed_area_id() else None,
        created_at=a.created_at,
        updated_at=a.updated_at,
    )


def dataset_out(d: orm.Dataset) -> schemas.DatasetOut:
    if d.imagery_path:
        kind = "raster"
    elif d.status == "DEMO" and d.elevation_path:
        kind = "demo_hillshade"
    elif d.derived_imagery == "hillshade" and d.elevation_path:
        kind = "dem_hillshade"
    else:
        kind = "none"
    return schemas.DatasetOut(
        id=d.id,
        name=d.name,
        source=d.source,
        version=d.version,
        status=d.status,
        horizontal_crs=d.horizontal_crs,
        vertical_datum=d.vertical_datum,
        coverage_wkt=d.coverage_wkt,
        coverage_bbox=coverage_bbox(d.coverage_wkt),
        resolution_m=d.resolution_m,
        accuracy=d.accuracy or {},
        license=d.license or {},
        acquisition_date=d.acquisition_date,
        has_elevation=bool(d.elevation_path),
        has_imagery=kind != "none",
        imagery_kind=kind,
        imagery_max_level=_imagery_max_level(d) if kind == "raster" else None,
        checksums=d.checksums or {},
    )


def _imagery_max_level(d: orm.Dataset) -> int | None:
    from app.config import get_settings
    from app.services.datasets import raster, registry

    try:
        h = registry.get_handle(get_settings().datasets_dir, d, "imagery")
    except registry.DatasetError:
        return None
    return raster.imagery_max_level(h) if h else None


AREAS_LOCKED_MESSAGE = "אזור הסימולציה קבוע במערכת – לא ניתן להוסיף, להחליף או לשנות אזורים"


def ensure_areas_unlocked() -> None:
    from app.services.fixed_area import areas_locked

    if areas_locked():
        raise ApiError(409, "areas_locked", AREAS_LOCKED_MESSAGE)


def ensure_boundary_mutable(area_id: str | None) -> None:
    if area_id and area_id == fixed_area_id():
        raise ApiError(409, "areas_locked", AREAS_LOCKED_MESSAGE)


def get_area_or_404(session: Session, area_id: str) -> orm.SimulationArea:
    a = session.get(orm.SimulationArea, area_id)
    if a is None:
        raise ApiError(404, "area_not_found", "אזור הסימולציה לא נמצא")
    return a


def resolve_area(session: Session, area_id: str | None) -> orm.SimulationArea | None:
    if area_id:
        return get_area_or_404(session, area_id)
    return session.scalars(select(orm.SimulationArea).where(orm.SimulationArea.is_active)).first()


ADMIN_HEADER = "X-Admin-Token"


def admin_token(request) -> str | None:
    return request.headers.get(ADMIN_HEADER)


def is_admin(request) -> bool:
    from app.services import admin_auth

    return admin_auth.valid(admin_token(request))


def require_admin(request: Request) -> None:
    """Dependency: instructor-only endpoints (authoring, answers, other trainees' results)."""
    if not is_admin(request):
        raise ApiError(401, "admin_required", "נדרשת כניסה למצב מדריך")


# --- personal objects (per device) -------------------------------------------------------------------------------
# Every browser sends a random device id. Objects drawn in free analysis / the tutorial and the layers they go to
# belong to that device only; imported data, the boundary, exam material and answers are shared (DECISIONS D-069).
CLIENT_HEADER = "X-TA-Client"
LOCAL_CLIENT = "local"  # requests without a device id (scripts, tests)
SHARED_OWNER = "shared"  # owner of instructor (exam) layers - shared by every device
_CLIENT_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")


def client_id(request: Request) -> str:
    v = request.headers.get(CLIENT_HEADER)
    if v is None or v == "":
        return LOCAL_CLIENT
    if not _CLIENT_RE.match(v):
        raise ApiError(400, "invalid_client_id", "מזהה מכשיר לא תקין")
    return v


def is_personal(role: str, properties: dict | None, import_batch_id: str | None = None) -> bool:
    """A user's own drawing (free analysis / tutorial) - not imported data, the boundary, exam material or answers."""
    p = properties or {}
    return (role in ("annotation", "measurement") and import_batch_id is None
            and not p.get("admin_sketch") and not p.get("question_object"))


def visible_to(f: orm.GeoFeature, client: str) -> bool:
    return f.owner_id is None or f.owner_id == client


def get_feature_or_404(session: Session, feature_id: str, client: str) -> orm.GeoFeature:
    f = session.get(orm.GeoFeature, feature_id)
    if f is None or not visible_to(f, client):
        raise ApiError(404, "feature_not_found", "האובייקט לא נמצא")
    return f
