"""Instructor (admin) mode: local password, exam management, results, reference answers and grading trials."""

from __future__ import annotations

from datetime import datetime
from types import SimpleNamespace
from typing import Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from shapely import wkt as swkt
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.common import ApiError, admin_token, get_area_or_404, is_admin, require_admin
from app.config import get_settings
from app.database.session import get_session
from app.models import orm, schemas
from app.services import admin_auth
from app.services.geometry import boundary as bnd
from app.services.geometry import core
from app.services.grading import engine as ge
from app.services.grading import submission as sub
from app.services.imports import excel
from app.services.measurement import engine as me

router = APIRouter(prefix="/api/v1/admin", tags=["instructor"])
admin_only = [Depends(require_admin)]


def _auth_error(exc: admin_auth.AuthError) -> ApiError:
    return ApiError(exc.status, exc.code, exc.message)


# --- password ---------------------------------------------------------------------------


class PasswordIn(BaseModel):
    password: str = Field(min_length=1, max_length=256)


class ChangePasswordIn(BaseModel):
    current: str = Field(min_length=1, max_length=256)
    new: str = Field(min_length=1, max_length=256)


@router.get("/auth/status")
def auth_status(request: Request, session: Session = Depends(get_session)):
    return {"configured": admin_auth.is_configured(session), "authenticated": is_admin(request)}


@router.post("/auth/setup")
def auth_setup(body: PasswordIn, session: Session = Depends(get_session)):
    try:
        return {"token": admin_auth.setup(session, body.password)}
    except admin_auth.AuthError as exc:
        raise _auth_error(exc) from exc


@router.post("/auth/login")
def auth_login(body: PasswordIn, session: Session = Depends(get_session)):
    try:
        return {"token": admin_auth.login(session, body.password)}
    except admin_auth.AuthError as exc:
        raise _auth_error(exc) from exc


@router.post("/auth/logout")
def auth_logout(request: Request):
    admin_auth.logout(admin_token(request))
    return {"ok": True}


@router.post("/auth/change", dependencies=admin_only)
def auth_change(body: ChangePasswordIn, session: Session = Depends(get_session)):
    try:
        admin_auth.change(session, body.current, body.new)
    except admin_auth.AuthError as exc:
        raise _auth_error(exc) from exc
    return {"ok": True, "token": admin_auth.login(session, body.new)}


# --- exam management ----------------------------------------------------------------------


class ExercisePatch(BaseModel):
    status: Literal["DRAFT", "PUBLISHED", "ARCHIVED"] | None = None
    results_policy: Literal["immediate", "after_release"] | None = None
    results_released: bool | None = None
    # lock the exam with a password (trainees need it to start / resume); "" removes the lock
    access_password: str | None = Field(default=None, max_length=128)


def _exercise_or_404(session: Session, exercise_id: str) -> orm.Exercise:
    e = session.get(orm.Exercise, exercise_id)
    if e is None:
        raise ApiError(404, "exercise_not_found", "המבחן לא נמצא")
    return e


@router.patch("/exercises/{exercise_id}", dependencies=admin_only)
def patch_exercise(exercise_id: str, body: ExercisePatch, session: Session = Depends(get_session)):
    """Status / results policy / release – no new version (questions are unchanged)."""
    from app.api.exercises import _exercise_out

    e = _exercise_or_404(session, exercise_id)
    if body.status is not None:
        e.status = body.status
    if body.results_policy is not None:
        e.results_policy = body.results_policy
    if body.results_released is not None:
        e.results_released_at = orm.utcnow() if body.results_released else None
    if body.access_password is not None:
        pw = body.access_password.strip()
        if pw and len(pw) < 4:
            raise ApiError(422, "weak_exam_password", "סיסמת המבחן חייבת לכלול לפחות 4 תווים")
        e.access_password = {**admin_auth.hash_secret(pw), "plain": pw} if pw else None
    session.commit()
    return _exercise_out(session, e, admin=True)


class AttemptRowOut(BaseModel):
    id: str
    exercise_id: str
    version: int
    participant_name: str
    participant_number: str
    status: str
    started_at: datetime
    submitted_at: datetime | None
    score: float | None
    max_score: float | None
    grading_status: str | None


@router.get("/attempts", response_model=list[AttemptRowOut], dependencies=admin_only)
def admin_attempts(exercise_id: str | None = None, session: Session = Depends(get_session)):
    q = select(orm.Attempt)
    if exercise_id:
        q = q.where(orm.Attempt.exercise_id == exercise_id)
    out = []
    for at in session.scalars(q.order_by(orm.Attempt.started_at.desc())):
        v = session.get(orm.ExerciseVersion, at.exercise_version_id)
        g = session.get(orm.AttemptGrading, at.id)
        out.append(AttemptRowOut(
            id=at.id, exercise_id=at.exercise_id, version=v.version, participant_name=at.participant_name,
            participant_number=at.participant_number, status=at.status, started_at=at.started_at,
            submitted_at=at.submitted_at, score=g.score if g else None, max_score=g.max_score if g else None,
            grading_status=g.status if g else None,
        ))
    return out


# --- reference answers from Excel ------------------------------------------------------------


class RowsIn(BaseModel):
    token: str = Field(pattern=r"^[0-9a-f]{32}$")
    sheet: str | None = None
    name_column: str = Field(default="B", pattern=r"^[A-Za-z]{1,3}$")
    geometry_column: str = Field(default="C", pattern=r"^[A-Za-z]{1,3}$")
    header_rows: int | None = Field(default=None, ge=0, le=1000)
    source_crs: str
    crs_confirmed: bool = False


class GeometryRowOut(BaseModel):
    row_number: int
    name: str
    original_wkt: str
    geometry_type: str | None
    wkt: str | None = Field(description="Normalized EPSG:4326 geometry (None if invalid)")
    geojson: dict | None
    validity: str
    issues: list[dict]


def _read_rows(body: RowsIn):
    if not body.crs_confirmed:
        raise ApiError(422, "crs_not_confirmed", "יש לאשר את מערכת הקואורדינטות של הקובץ")
    path = get_settings().imports_dir / f"{body.token}.xlsx"
    if not path.exists():
        raise ApiError(404, "upload_not_found", "הקובץ שהועלה לא נמצא – יש להעלות שוב")
    try:
        # No boundary row is expected in a reference-answer file: rows are only parsed and validated.
        p = excel.preview_import(path, sheet=body.sheet, name_column=body.name_column,
                                 geometry_column=body.geometry_column, header_rows=body.header_rows,
                                 source_crs=body.source_crs, boundary_name="\u0000",
                                 max_vertices=get_settings().max_vertices_per_geometry)
    except excel.ImportError_ as exc:
        raise ApiError(422, exc.code, exc.message) from exc
    return p


@router.post("/references/rows", response_model=list[GeometryRowOut], dependencies=admin_only)
def reference_rows(body: RowsIn):
    """Parse an uploaded workbook into validated geometries to pick a question's reference answer from."""
    p = _read_rows(body)
    out = []
    for r in p.rows:
        g = r.parsed.normalized if r.parsed.is_valid else None
        out.append(GeometryRowOut(
            row_number=r.row_number, name=r.name, original_wkt=r.original_wkt,
            geometry_type=g.geom_type if g is not None else r.parsed.geometry_type,
            wkt=g.wkt if g is not None else None, geojson=core.to_geojson(g) if g is not None else None,
            validity=r.validity, issues=r.all_issues(),
        ))
    return out


@router.post("/areas/{area_id}/features/import", response_model=list[schemas.FeatureOut], dependencies=admin_only)
def import_features_into_area(area_id: str, body: RowsIn, session: Session = Depends(get_session)):
    """Add the rows of a workbook to an existing area as reference objects (e.g. lines / points used by
    exam questions). Invalid rows are kept and flagged, never repaired."""
    area = get_area_or_404(session, area_id)
    p = _read_rows(body)
    name_file = get_settings().imports_dir / f"{body.token}.name"
    file_name = name_file.read_text(encoding="utf-8") if name_file.exists() else f"{body.token}.xlsx"
    batch = orm.ImportBatch(file_name=file_name, file_sha256=p.file_sha256, worksheet=p.sheet,
                            mapping={"name_column": body.name_column, "geometry_column": body.geometry_column,
                                     "target_area_id": area.id},
                            source_crs=body.source_crs, report={"rows": len(p.rows)})
    session.add(batch)
    session.flush()
    created = []
    for r in p.rows:
        g = r.parsed.normalized if r.parsed.is_valid else None
        f = orm.GeoFeature(
            role="reference", label=r.name or f"שורה {r.row_number}", geometry_type=r.parsed.geometry_type or "",
            original_wkt=r.original_wkt, source_crs=body.source_crs,
            geometry_wkt=g.wkt if g is not None else None, geometry_geojson=core.to_geojson(g) if g is not None else None,
            validity=r.validity, validation_messages=r.all_issues(),
            containment=bnd.containment(session, area.id, g) if g is not None else "UNKNOWN",
            simulation_area_id=area.id, dataset_id=area.dataset_id, import_batch_id=batch.id,
            source_sheet=p.sheet, source_row=r.row_number, properties={},
        )
        session.add(f)
        created.append(f)
    session.commit()
    return created


# --- grading trials (closeness tuning) -----------------------------------------------------------


class TrialQuestion(BaseModel):
    type: str
    config: dict = Field(default_factory=dict)
    grading: dict
    points: float = Field(default=1.0, ge=0)


class PreviewIn(TrialQuestion):
    answer_wkt: str = Field(description="Trial answer geometry in EPSG:4326")


def _resolved(session: Session, qtype: str, grading: dict) -> dict:
    fake = SimpleNamespace(type=qtype, grading=grading)
    return sub._resolve(session, fake, lambda: me.Context(None, None))


def _definition_check(q: TrialQuestion) -> None:
    try:
        ge.validate_definition(q.type, q.grading, q.config)
    except ge.GradingDefinitionError as exc:
        raise ApiError(422, "invalid_grading", f"הגדרת הבדיקה אינה תקינה: {exc}") from exc


@router.post("/grading/preview", dependencies=admin_only)
def grading_preview(body: PreviewIn, session: Session = Depends(get_session)):
    """Grade a trial geometry against the (unsaved) definition – used to tune closeness thresholds."""
    _definition_check(body)
    try:
        geom = swkt.loads(body.answer_wkt)
    except Exception as exc:  # noqa: BLE001 - any WKT parse error
        raise ApiError(422, "invalid_geometry", "גאומטריית הניסיון אינה תקינה") from exc
    q = {"type": body.type, "config": body.config, "grading": body.grading, "points": body.points,
         "resolved": _resolved(session, body.type, body.grading)}
    answer = {"status": "CONFIRMED", "value": {"feature_id": "trial"}, "geometries": {"trial": geom.wkt}}
    return ge.grade(q, answer).to_dict()


class TrialIn(BaseModel):
    question_key: str
    grading: dict
    points: float | None = Field(default=None, ge=0)


@router.post("/exercises/{exercise_id}/trial", dependencies=admin_only)
def grading_trial(exercise_id: str, body: TrialIn, session: Session = Depends(get_session)):
    """How every submitted answer to this question WOULD score with the given definition.

    Read-only: stored results are never changed (grades come from the immutable snapshot)."""
    _exercise_or_404(session, exercise_id)
    rows = []
    for at in session.scalars(select(orm.Attempt).where(orm.Attempt.exercise_id == exercise_id,
                                                        orm.Attempt.status == "SUBMITTED")):
        g = session.get(orm.AttemptGrading, at.id)
        if g is None:
            continue
        for qid, sq in g.snapshot["questions"].items():
            if sq.get("key") != body.question_key:
                continue
            try:
                ge.validate_definition(sq["type"], body.grading, sq.get("config", {}))
            except ge.GradingDefinitionError as exc:
                raise ApiError(422, "invalid_grading", f"הגדרת הבדיקה אינה תקינה: {exc}") from exc
            q = {**sq, "grading": body.grading, "points": body.points if body.points is not None else sq["points"],
                 "resolved": _resolved(session, sq["type"], body.grading)}
            answer = g.snapshot["answers"].get(qid)
            r = ge.grade(q, answer).to_dict()
            stored = session.scalars(select(orm.AnswerResult).where(
                orm.AnswerResult.attempt_id == at.id, orm.AnswerResult.question_id == qid)).first()
            geoms = (answer or {}).get("geometries") or {}
            rows.append({
                "attempt_id": at.id, "participant_name": at.participant_name,
                "participant_number": at.participant_number, "trial": r,
                "stored_score": stored.score if stored else None,
                "answer_wkt": next(iter(geoms.values()), None),
            })
    return {"question_key": body.question_key, "rows": rows}


# --- deleting areas and maps ----------------------------------------------------------------------

from app.services import admin_delete  # noqa: E402


def _del_error(exc: admin_delete.DeleteError) -> ApiError:
    return ApiError(exc.status, exc.code, exc.message)


@router.get("/areas/{area_id}/impact", dependencies=admin_only)
def area_delete_impact(area_id: str, session: Session = Depends(get_session)):
    """What deleting this area would remove (objects, exams, submissions)."""
    try:
        return admin_delete.area_impact(session, area_id)
    except admin_delete.DeleteError as exc:
        raise _del_error(exc) from exc


@router.delete("/areas/{area_id}", dependencies=admin_only)
def delete_area(area_id: str, session: Session = Depends(get_session)):
    """Delete an area with its objects, exams and submissions (a safety backup is taken first)."""
    try:
        return admin_delete.delete_area(session, area_id)
    except admin_delete.DeleteError as exc:
        raise _del_error(exc) from exc


@router.get("/datasets/{dataset_id}/impact", dependencies=admin_only)
def dataset_delete_impact(dataset_id: str, session: Session = Depends(get_session)):
    try:
        return admin_delete.dataset_impact(session, dataset_id)
    except admin_delete.DeleteError as exc:
        raise _del_error(exc) from exc


@router.delete("/datasets/{dataset_id}", dependencies=admin_only)
def delete_dataset(dataset_id: str, session: Session = Depends(get_session)):
    """Remove a terrain dataset (map): areas keep their objects but lose terrain/imagery; files are moved aside."""
    try:
        return admin_delete.delete_dataset(session, dataset_id)
    except admin_delete.DeleteError as exc:
        raise _del_error(exc) from exc
