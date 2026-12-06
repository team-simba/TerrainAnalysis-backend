"""Feature CRUD: one geometry model for imported and user-created objects.

Line points are ordinary POINT features with ``parent_feature_id`` pointing to a
LineString and ``properties.kind == "line_point"``. The backend snaps them onto the
parent line (in a local metric projection) and stores ``distance_along_m``.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response
from shapely import wkt as swkt
from shapely.geometry import LineString
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.common import (
    ApiError,
    client_id,
    ensure_boundary_mutable,
    get_area_or_404,
    get_feature_or_404,
    is_personal,
    visible_to,
)
from app.api.layers import check_layer_ref
from app.config import get_settings
from app.database.session import get_session
from app.models import orm, schemas
from app.services.geometry import boundary as bnd
from app.services.geometry import core

router = APIRouter(prefix="/api/v1", tags=["features"])
ERR = {"model": schemas.ErrorResponse}
RESPONSES = {400: ERR, 404: ERR, 409: ERR, 422: ERR}
OFF_LINE_CODE = "off_parent_line"


def _parse(wkt_text: str, crs: str) -> core.ParsedGeometry:
    parsed = core.parse_wkt(wkt_text, crs, get_settings().max_vertices_per_geometry)
    if not parsed.is_valid:
        raise ApiError(422, "invalid_geometry", "גאומטריה לא תקינה", details=[i.to_dict() for i in parsed.issues])
    return parsed


def _containment(session: Session, area_id: str | None, geom) -> str:
    if area_id:
        get_area_or_404(session, area_id)
    return bnd.containment(session, area_id, geom)


def _boundary_polygon(wkt_text: str, crs: str):
    poly, issues = bnd.parse_boundary(wkt_text, crs, get_settings().max_vertices_per_geometry)
    if poly is None:
        raise ApiError(422, "invalid_boundary", "תיחום לא תקין – נדרש פוליגון תקין או קו סגור שאינו חותך את עצמו",
                       details=issues)
    return poly, [i for i in issues if i.get("severity") != "error"]


def _mark_edited(f: orm.GeoFeature) -> None:
    """Imported objects stay traceable to their source row after the user changes them."""
    if f.import_batch_id and not f.properties.get("edited_after_import"):
        f.properties = {**f.properties, "edited_after_import": True, "imported_wkt": f.original_wkt,
                        "imported_label": f.label}


def _children(session: Session, fid: str) -> list[orm.GeoFeature]:
    return list(session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.parent_feature_id == fid)))


def _parent_line(session: Session, parent_id: str, client: str) -> tuple[orm.GeoFeature, LineString]:
    parent = session.get(orm.GeoFeature, parent_id)
    if parent is None or not visible_to(parent, client):
        raise ApiError(404, "parent_not_found", "אובייקט האב לא נמצא")
    if parent.geometry_type != "LineString" or not parent.geometry_wkt:
        raise ApiError(422, "parent_not_line", "נקודה על קו חייבת להשתייך לקו (LINESTRING) תקין")
    return parent, swkt.loads(parent.geometry_wkt)


def _snap(line: LineString, geom, tolerance: float | None):
    tol = tolerance or get_settings().line_point_snap_tolerance_m
    snap = core.snap_to_line(line, geom.x, geom.y)
    if snap.offset_m > tol:
        raise ApiError(
            422, "too_far_from_line",
            f"הנקודה רחוקה מהקו ({snap.offset_m:.1f} מ׳ > {tol:.1f} מ׳)",
            details={"offset_m": snap.offset_m, "tolerance_m": tol},
        )
    return snap


def _set_geometry(f: orm.GeoFeature, wkt_text: str, crs: str, geom, issues: list[dict]) -> None:
    f.original_wkt, f.source_crs = wkt_text, crs
    f.geometry_type = geom.geom_type
    f.geometry_wkt, f.geometry_geojson = geom.wkt, core.to_geojson(geom)
    f.validity, f.validation_messages = "VALID", issues


def _refresh_line_points(session: Session, parent: orm.GeoFeature) -> None:
    """After a parent line changes, flag (never move) line points that are no longer on it."""
    line = swkt.loads(parent.geometry_wkt)
    tol = get_settings().line_point_on_line_tolerance_m
    for child in _children(session, parent.id):
        if child.properties.get("kind") != "line_point" or not child.geometry_wkt:
            continue
        p = swkt.loads(child.geometry_wkt)
        off = core.distance_to_line_m(line, p.x, p.y)
        msgs = [m for m in child.validation_messages if m.get("code") != OFF_LINE_CODE]
        if off > tol:
            msgs.append({"code": OFF_LINE_CODE, "severity": "warning",
                         "message": f"הנקודה אינה על הקו לאחר עריכתו (מרחק {off:.2f} מ׳)"})
        child.validation_messages = msgs
        child.revision += 1


def _check_student_feature(session: Session, props: dict) -> None:
    """A student answer feature must belong to an open attempt and a question of its exercise version."""
    attempt = session.get(orm.Attempt, props.get("attempt_id") or "")
    if attempt is None:
        raise ApiError(422, "attempt_required", "תשובת נבחן חייבת להשתייך לניסיון פעיל")
    if attempt.status != "IN_PROGRESS":
        raise ApiError(409, "attempt_closed", "הניסיון הוגש ואינו ניתן לעריכה")
    q = session.scalars(select(orm.Question).where(
        orm.Question.exercise_version_id == attempt.exercise_version_id,
        orm.Question.question_key == props.get("question_key"))).first()
    if q is None:
        raise ApiError(422, "question_required", "תשובת נבחן חייבת להשתייך לשאלה בתרגיל")


def _check_student_mutable(session: Session, f: orm.GeoFeature) -> None:
    if f.role == "student_answer":
        attempt = session.get(orm.Attempt, f.properties.get("attempt_id") or "")
        if attempt is not None and attempt.status != "IN_PROGRESS":
            raise ApiError(409, "attempt_closed", "הניסיון הוגש ואינו ניתן לעריכה")


@router.get("/features", response_model=list[schemas.FeatureOut])
def list_features(request: Request, simulation_area_id: str | None = None, role: str | None = None,
                  parent_feature_id: str | None = None, session: Session = Depends(get_session)):
    client = client_id(request)
    q = select(orm.GeoFeature)
    if simulation_area_id:
        q = q.where(orm.GeoFeature.simulation_area_id == simulation_area_id)
    if role:
        q = q.where(orm.GeoFeature.role == role)
    if parent_feature_id:
        q = q.where(orm.GeoFeature.parent_feature_id == parent_feature_id)
    return [f for f in session.scalars(q.order_by(orm.GeoFeature.created_at)) if visible_to(f, client)]


@router.get("/features/{feature_id}", response_model=schemas.FeatureOut, responses=RESPONSES)
def get_feature(feature_id: str, request: Request, session: Session = Depends(get_session)):
    return get_feature_or_404(session, feature_id, client_id(request))


@router.post("/features", response_model=schemas.FeatureOut, status_code=201, responses=RESPONSES)
def create_feature(body: schemas.FeatureCreate, request: Request, session: Session = Depends(get_session)):
    client = client_id(request)
    restored_batch = body.restore.import_batch_id if body.restore is not None else None
    owner = client if is_personal(body.role, body.properties, restored_batch) else None
    if body.id and session.get(orm.GeoFeature, body.id) is not None:
        raise ApiError(409, "id_exists", "קיים כבר אובייקט עם מזהה זה")
    if body.restore is not None and not body.id:
        raise ApiError(422, "restore_requires_id", "שחזור אובייקט מחייב מזהה")
    if body.role == "simulation_boundary":
        return _create_boundary(body, session)
    if body.restore is not None and body.restore.validation_messages is not None and not body.wkt.strip():
        return _restore_invalid(body, session, owner)
    if body.role == "student_answer":
        _check_student_feature(session, body.properties)
    check_layer_ref(session, body.simulation_area_id, body.properties, client, lenient=body.restore is not None)
    parsed = _parse(body.wkt, body.source_crs)
    geom = parsed.normalized
    props = dict(body.properties)
    issues = [i.to_dict() for i in parsed.issues]

    if body.parent_feature_id:
        if body.snap_to_parent or props.get("kind") == "line_point":
            if geom.geom_type != "Point":
                raise ApiError(422, "line_point_not_point", "נקודה על קו חייבת להיות POINT")
            parent, line = _parent_line(session, body.parent_feature_id, client)
            # a point on a line is always in the line's layer
            if (body.restore is None and body.role != "student_answer"
                    and props.get("layer_id") != (parent.properties or {}).get("layer_id")):
                raise ApiError(422, "line_point_other_layer", "נקודה על קו נוספת רק לקו באותה שכבה")
            siblings = [c for c in _children(session, parent.id) if c.properties.get("kind") == "line_point"]
            limit = get_settings().max_line_points_per_line
            if len(siblings) >= limit:
                raise ApiError(409, "too_many_line_points", f"הגעתם למספר הנקודות המרבי לקו ({limit})")
            snap = _snap(line, geom, body.snap_tolerance_m) if body.snap_to_parent else None
            if snap is not None:
                geom = snap.point
                props["snap_offset_m"] = snap.offset_m
            else:
                off = core.distance_to_line_m(line, geom.x, geom.y)
                if off > get_settings().line_point_on_line_tolerance_m:
                    # Restored as-is (e.g. undo of a delete) – never moved silently, but flagged.
                    issues.append({"code": OFF_LINE_CODE, "severity": "warning",
                                   "message": f"הנקודה אינה על הקו (מרחק {off:.2f} מ׳)"})
            props["kind"] = "line_point"
            props["distance_along_m"] = (snap.along_m if snap else core.snap_to_line(line, geom.x, geom.y).along_m)
            props.setdefault("sequence", max([c.properties.get("sequence") or 0 for c in siblings], default=0) + 1)
            props.setdefault("question_id", None)
            props.setdefault("answer_state", None)
        elif (p := session.get(orm.GeoFeature, body.parent_feature_id)) is None or not visible_to(p, client):
            raise ApiError(404, "parent_not_found", "אובייקט האב לא נמצא")

    f = orm.GeoFeature(
        id=body.id or orm.new_id(),
        role=body.role, label=body.label, source_crs=body.source_crs,
        containment=_containment(session, body.simulation_area_id, geom),
        simulation_area_id=body.simulation_area_id, parent_feature_id=body.parent_feature_id,
        properties=props, owner_id=owner,
    )
    # Original WKT is what the client sent; the normalized geometry may be snapped.
    _set_geometry(f, body.wkt, body.source_crs, geom, issues)
    _apply_restore(f, body)
    session.add(f)
    session.commit()
    return f


def _apply_restore(f: orm.GeoFeature, body: schemas.FeatureCreate) -> None:
    r = body.restore
    if r is None:
        return
    if r.import_batch_id is not None:
        f.import_batch_id = r.import_batch_id
    f.source_sheet, f.source_row = r.source_sheet, r.source_row
    if r.original_wkt is not None:
        f.original_wkt = r.original_wkt
    if r.source_crs:
        f.source_crs = r.source_crs


def _restore_invalid(body: schemas.FeatureCreate, session: Session, owner: str | None) -> orm.GeoFeature:
    f = orm.GeoFeature(
        id=body.id, role=body.role, label=body.label, source_crs=body.source_crs, geometry_type="",
        geometry_wkt=None, geometry_geojson=None, validity="INVALID",
        validation_messages=body.restore.validation_messages, containment="UNKNOWN",
        simulation_area_id=body.simulation_area_id, parent_feature_id=body.parent_feature_id,
        properties=dict(body.properties), owner_id=owner,
    )
    _apply_restore(f, body)
    session.add(f)
    session.commit()
    return f


def _create_boundary(body: schemas.FeatureCreate, session: Session) -> orm.GeoFeature:
    """A new (or restored) boundary for an area that currently has none."""
    if not body.simulation_area_id:
        raise ApiError(422, "area_required", "תיחום חייב להשתייך לאזור סימולציה")
    area = get_area_or_404(session, body.simulation_area_id)
    ensure_boundary_mutable(area.id)
    if bnd.boundary_feature(session, area.id) is not None:
        raise ApiError(409, "boundary_exists", "לאזור זה כבר יש תיחום – ניתן לערוך אותו")
    poly, issues = _boundary_polygon(body.wkt, body.source_crs)
    f = orm.GeoFeature(
        id=body.id or orm.new_id(), role="simulation_boundary", label=body.label, source_crs=body.source_crs,
        containment="INSIDE", simulation_area_id=area.id, properties=dict(body.properties),
    )
    _set_geometry(f, body.wkt, body.source_crs, poly, issues)
    _apply_restore(f, body)
    session.add(f)
    bnd.apply_boundary(session, area, poly)
    session.commit()
    return f


@router.patch("/features/{feature_id}", response_model=schemas.FeatureOut, responses=RESPONSES)
def patch_feature(feature_id: str, body: schemas.FeaturePatch, request: Request,
                  session: Session = Depends(get_session)):
    client = client_id(request)
    f = get_feature_or_404(session, feature_id, client)
    if body.expected_revision is not None and body.expected_revision != f.revision:
        raise ApiError(409, "revision_conflict", "האובייקט עודכן במקביל; יש לרענן")
    _check_student_mutable(session, f)
    if body.label is not None or body.wkt is not None:
        _mark_edited(f)
    if f.role == "simulation_boundary" and body.wkt is not None:
        ensure_boundary_mutable(f.simulation_area_id)
        crs = body.source_crs or f.source_crs
        poly, issues = _boundary_polygon(body.wkt, crs)
        if body.label is not None:
            f.label = body.label
        _set_geometry(f, body.wkt, crs, poly, issues)
        if f.simulation_area_id:
            bnd.apply_boundary(session, get_area_or_404(session, f.simulation_area_id), poly)
        f.revision += 1
        session.commit()
        return f
    if body.label is not None:
        f.label = body.label
    if body.properties is not None:
        check_layer_ref(session, f.simulation_area_id, body.properties, client)
        keep = {k: f.properties[k] for k in ("kind", "distance_along_m", "snap_offset_m", "attempt_id", "question_key",
                                             "edited_after_import", "imported_wkt", "imported_label")
                if k in f.properties}
        f.properties = {**body.properties, **keep}
    if body.wkt is not None:
        crs = body.source_crs or f.source_crs
        parsed = _parse(body.wkt, crs)
        geom = parsed.normalized
        props = dict(f.properties)
        if props.get("kind") == "line_point":
            if geom.geom_type != "Point":
                raise ApiError(422, "line_point_not_point", "נקודה על קו חייבת להיות POINT")
            _parent, line = _parent_line(session, f.parent_feature_id, client)
            snap = _snap(line, geom, body.snap_tolerance_m)
            geom = snap.point
            props.update(snap_offset_m=snap.offset_m, distance_along_m=snap.along_m)
            f.properties = props
        elif _children(session, f.id) and geom.geom_type != f.geometry_type:
            raise ApiError(422, "type_change_with_children", "לא ניתן לשנות סוג גאומטריה לאובייקט עם נקודות משויכות")
        _set_geometry(f, body.wkt, crs, geom, [i.to_dict() for i in parsed.issues])
        f.containment = _containment(session, f.simulation_area_id, geom)
        if f.geometry_type == "LineString":
            session.flush()
            _refresh_line_points(session, f)
    f.revision += 1
    session.commit()
    return f


@router.delete("/features/{feature_id}", status_code=204, responses=RESPONSES)
def delete_feature(feature_id: str, request: Request, session: Session = Depends(get_session)):
    """Delete any feature (imported ones included) and, recursively, its associated line points.

    Deleting the boundary keeps the area and its objects; their containment becomes UNKNOWN."""
    f = get_feature_or_404(session, feature_id, client_id(request))
    _check_student_mutable(session, f)
    was_boundary_of = f.simulation_area_id if f.role == "simulation_boundary" else None
    ensure_boundary_mutable(was_boundary_of)

    def drop(node: orm.GeoFeature) -> None:
        for c in _children(session, node.id):
            drop(c)
        session.delete(node)
        session.flush()

    drop(f)
    if was_boundary_of:
        bnd.reclassify_area(session, was_boundary_of, bnd.area_boundary(session, was_boundary_of))
    session.commit()
    return Response(status_code=204)
