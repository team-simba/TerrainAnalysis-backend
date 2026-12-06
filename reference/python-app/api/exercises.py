"""Exercises, attempts and answers (M7). Submission/grading: M8."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.common import ApiError, is_admin, require_admin
from app.api.exam_video import video_info
from app.database.session import get_session
from app.models import orm, schemas
from app.services import admin_auth
from app.services.exercises import definitions as d

router = APIRouter(prefix="/api/v1", tags=["exercises"])
ERR = {"model": schemas.ErrorResponse}
RESPONSES = {400: ERR, 404: ERR, 409: ERR, 422: ERR}


class QuestionOut(BaseModel):
    id: str
    key: str
    position: int
    type: str
    title: str
    prompt: str
    instructions: str
    config: dict
    points: float
    grading: dict | None = Field(default=None, description="Only included for authoring requests")


class ExerciseVersionOut(BaseModel):
    id: str
    exercise_id: str
    version: int
    name: str
    description: str
    dataset_id: str | None
    dataset_version: str | None
    reference_feature_ids: list[str]
    initial_camera: dict | None
    allow_measure: bool = True
    questions: list[QuestionOut]
    created_at: datetime


class ExerciseOut(BaseModel):
    id: str
    name: str
    description: str
    simulation_area_id: str
    dataset_id: str | None
    status: str
    current_version: int
    question_count: int
    results_policy: str
    results_released: bool
    # {name, content_type, size} of the exam's intro video, or None
    intro_video: dict | None = None
    # trainees need the exam password to start / resume it
    locked: bool = False
    # the password itself – instructor requests only (None for trainees, and for exams locked before it was kept)
    access_password: str | None = None
    created_at: datetime
    updated_at: datetime


class ExerciseDetailOut(ExerciseOut):
    version: ExerciseVersionOut


class AttemptCreate(BaseModel):
    exercise_id: str
    participant_name: str = Field(min_length=1, max_length=255)
    participant_number: str = Field(default="", max_length=64)
    # a locked exam's password
    password: str | None = Field(default=None, max_length=128)


class AnswerIn(BaseModel):
    value: dict = Field(default_factory=dict)
    status: Literal["DRAFT", "CONFIRMED"] = "DRAFT"
    expected_revision: int | None = None


class AnswerOut(BaseModel):
    id: str
    question_id: str
    question_key: str
    status: str
    value: dict
    feature_ids: list[str]
    revision: int
    updated_at: datetime


class AttemptSummaryOut(BaseModel):
    id: str
    exercise_id: str
    exercise_version_id: str
    version: int
    participant_name: str
    participant_number: str
    status: str
    answered: int
    confirmed: int
    question_count: int
    started_at: datetime
    updated_at: datetime
    submitted_at: datetime | None


class AttemptOut(AttemptSummaryOut):
    exercise_version: ExerciseVersionOut
    answers: list[AnswerOut]
    # POST /attempts: an open attempt of the same personal number was returned instead of a new one
    resumed: bool = False


# --- helpers -----------------------------------------------------------------------


def _questions(session: Session, version_id: str) -> list[orm.Question]:
    return list(session.scalars(
        select(orm.Question).where(orm.Question.exercise_version_id == version_id).order_by(orm.Question.position)
    ))


def _version(session: Session, exercise_id: str, version: int) -> orm.ExerciseVersion:
    v = session.scalars(select(orm.ExerciseVersion).where(
        orm.ExerciseVersion.exercise_id == exercise_id, orm.ExerciseVersion.version == version)).first()
    if v is None:
        raise ApiError(404, "version_not_found", "גרסת התרגיל לא נמצאה")
    return v


def _version_out(session: Session, v: orm.ExerciseVersion, include_grading: bool = False) -> ExerciseVersionOut:
    return ExerciseVersionOut(
        id=v.id, exercise_id=v.exercise_id, version=v.version, name=v.name, description=v.description,
        dataset_id=v.dataset_id, dataset_version=v.dataset_version, reference_feature_ids=v.reference_feature_ids,
        initial_camera=v.initial_camera, created_at=v.created_at, allow_measure=v.allow_measure is not False,
        questions=[QuestionOut(
            id=q.id, key=q.question_key, position=q.position, type=q.type, title=q.title, prompt=q.prompt,
            instructions=q.instructions, config=q.config, points=q.points,
            grading=q.grading if include_grading else None,
        ) for q in _questions(session, v.id)],
    )


def _exercise_out(session: Session, e: orm.Exercise, admin: bool = False) -> ExerciseOut:
    v = _version(session, e.id, e.current_version)
    return ExerciseOut(
        id=e.id, name=e.name, description=e.description, simulation_area_id=e.simulation_area_id,
        dataset_id=e.dataset_id, status=e.status, current_version=e.current_version,
        question_count=len(_questions(session, v.id)), results_policy=e.results_policy,
        results_released=e.results_released_at is not None, intro_video=video_info(e),
        locked=e.access_password is not None,
        access_password=(e.access_password or {}).get("plain") if admin else None,
        created_at=e.created_at, updated_at=e.updated_at,
    )


def _answers(session: Session, attempt_id: str) -> list[orm.Answer]:
    return list(session.scalars(select(orm.Answer).where(orm.Answer.attempt_id == attempt_id)))


def _answer_out(a: orm.Answer, q: orm.Question) -> AnswerOut:
    return AnswerOut(id=a.id, question_id=a.question_id, question_key=q.question_key, status=a.status,
                     value=a.value, feature_ids=a.feature_ids, revision=a.revision, updated_at=a.updated_at)


def _attempt_summary(session: Session, at: orm.Attempt) -> AttemptSummaryOut:
    v = session.get(orm.ExerciseVersion, at.exercise_version_id)
    answers = _answers(session, at.id)
    return AttemptSummaryOut(
        id=at.id, exercise_id=at.exercise_id, exercise_version_id=at.exercise_version_id, version=v.version,
        participant_name=at.participant_name, participant_number=at.participant_number, status=at.status,
        answered=sum(1 for a in answers if a.value), confirmed=sum(1 for a in answers if a.status == "CONFIRMED"),
        question_count=len(_questions(session, v.id)), started_at=at.started_at, updated_at=at.updated_at,
        submitted_at=at.submitted_at,
    )


def _attempt_out(session: Session, at: orm.Attempt) -> AttemptOut:
    v = session.get(orm.ExerciseVersion, at.exercise_version_id)
    qs = {q.id: q for q in _questions(session, v.id)}
    return AttemptOut(
        **_attempt_summary(session, at).model_dump(),
        exercise_version=_version_out(session, v),
        answers=[_answer_out(a, qs[a.question_id]) for a in _answers(session, at.id)],
    )


def _definition_error(exc: d.ExerciseError) -> ApiError:
    return ApiError(422, exc.code, exc.message, exc.details)


# --- exercises -----------------------------------------------------------------------


@router.get("/exercises", response_model=list[ExerciseOut])
def list_exercises(request: Request, simulation_area_id: str | None = None, status: str | None = None,
                   session: Session = Depends(get_session)):
    q = select(orm.Exercise).where(orm.Exercise.status != "ARCHIVED")
    if status:
        q = q.where(orm.Exercise.status == status)
    elif not is_admin(request):
        q = q.where(orm.Exercise.status == "PUBLISHED")  # drafts are visible to the instructor only
    if simulation_area_id:
        q = q.where(orm.Exercise.simulation_area_id == simulation_area_id)
    admin = is_admin(request)
    return [_exercise_out(session, e, admin) for e in session.scalars(q.order_by(orm.Exercise.created_at))]


@router.get("/exercises/{exercise_id}", response_model=ExerciseDetailOut, responses=RESPONSES)
def get_exercise(request: Request, exercise_id: str, include_grading: bool = False, version: int | None = None,
                 session: Session = Depends(get_session)):
    if include_grading:
        require_admin(request)
    e = session.get(orm.Exercise, exercise_id)
    if e is None:
        raise ApiError(404, "exercise_not_found", "התרגיל לא נמצא")
    v = _version(session, e.id, version or e.current_version)
    return ExerciseDetailOut(**_exercise_out(session, e, is_admin(request)).model_dump(),
                             version=_version_out(session, v, include_grading))


@router.post("/exercises", response_model=ExerciseDetailOut, status_code=201, responses=RESPONSES,
             dependencies=[Depends(require_admin)])
def create_exercise(body: d.ExerciseIn, session: Session = Depends(get_session)):
    try:
        area = d.validate_definition(session, body)
    except d.ExerciseError as exc:
        raise _definition_error(exc) from exc
    try:
        e = orm.Exercise(name=body.name, description=body.description, simulation_area_id=area.id,
                         dataset_id=area.dataset_id, status=body.status, current_version=1,
                         results_policy=body.results_policy)
        session.add(e)
        session.flush()
        v = d.create_version(session, e, body, area)
        session.commit()
    except Exception:
        session.rollback()
        raise
    return ExerciseDetailOut(**_exercise_out(session, e, admin=True).model_dump(), version=_version_out(session, v, True))


@router.post("/exercises/{exercise_id}/versions", response_model=ExerciseDetailOut, status_code=201, responses=RESPONSES,
             dependencies=[Depends(require_admin)])
def new_version(exercise_id: str, body: d.ExerciseIn, session: Session = Depends(get_session)):
    """Publish a new immutable version. Existing attempts stay bound to their version."""
    e = session.get(orm.Exercise, exercise_id)
    if e is None:
        raise ApiError(404, "exercise_not_found", "התרגיל לא נמצא")
    if body.simulation_area_id != e.simulation_area_id:
        raise ApiError(422, "area_change", "לא ניתן להעביר תרגיל לאזור סימולציה אחר")
    try:
        area = d.validate_definition(session, body)
    except d.ExerciseError as exc:
        raise _definition_error(exc) from exc
    try:
        e.current_version += 1
        e.name, e.description, e.status = body.name, body.description, body.status
        e.results_policy = body.results_policy
        v = d.create_version(session, e, body, area)
        session.commit()
    except Exception:
        session.rollback()
        raise
    return ExerciseDetailOut(**_exercise_out(session, e, admin=True).model_dump(), version=_version_out(session, v, True))


# --- attempts ------------------------------------------------------------------------


@router.post("/attempts", response_model=AttemptOut, status_code=201, responses={**RESPONSES, 403: ERR})
def create_attempt(body: AttemptCreate, response: Response, session: Session = Depends(get_session)):
    """Start an exam – or, for a personal number that already has an open attempt, resume that one (200): one
    attempt per personal number and exam, whatever name is typed. A submitted exam is not started again."""
    e = session.get(orm.Exercise, body.exercise_id)
    if e is None or e.status == "ARCHIVED":
        raise ApiError(404, "exercise_not_found", "התרגיל לא נמצא")
    if e.status != "PUBLISHED":
        raise ApiError(409, "exercise_not_published", "התרגיל אינו פורסם")
    if e.access_password is not None:
        if not body.password:
            raise ApiError(403, "exam_locked", "המבחן נעול – הזינו את סיסמת המבחן שקיבלתם מהמדריך")
        if not admin_auth.verify_secret(e.access_password, body.password):
            raise ApiError(403, "wrong_exam_password", "סיסמת המבחן שגויה")
    number = body.participant_number.strip()
    if number:
        mine = [a for a in session.scalars(select(orm.Attempt).where(
            orm.Attempt.exercise_id == e.id, orm.Attempt.participant_number == number))]
        open_ = next((a for a in mine if a.status == "IN_PROGRESS"), None)
        if open_ is not None:
            response.status_code = 200
            return _attempt_out(session, open_).model_copy(update={"resumed": True})
        if mine:
            raise ApiError(409, "already_submitted", "מבחן זה כבר הוגש עם המספר האישי הזה. לשאלות פנו למדריך.")
    v = _version(session, e.id, e.current_version)
    at = orm.Attempt(exercise_id=e.id, exercise_version_id=v.id, participant_name=body.participant_name.strip(),
                     participant_number=body.participant_number.strip())
    session.add(at)
    session.commit()
    return _attempt_out(session, at)


@router.get("/attempts", response_model=list[AttemptSummaryOut])
def list_attempts(exercise_id: str | None = None, status: str | None = None, session: Session = Depends(get_session)):
    q = select(orm.Attempt)
    if exercise_id:
        q = q.where(orm.Attempt.exercise_id == exercise_id)
    if status:
        q = q.where(orm.Attempt.status == status)
    return [_attempt_summary(session, a) for a in session.scalars(q.order_by(orm.Attempt.updated_at.desc()))]


def _attempt_or_404(session: Session, attempt_id: str) -> orm.Attempt:
    at = session.get(orm.Attempt, attempt_id)
    if at is None:
        raise ApiError(404, "attempt_not_found", "הניסיון לא נמצא")
    return at


@router.get("/attempts/{attempt_id}", response_model=AttemptOut, responses=RESPONSES)
def get_attempt(attempt_id: str, session: Session = Depends(get_session)):
    return _attempt_out(session, _attempt_or_404(session, attempt_id))


@router.delete("/admin/attempts/{attempt_id}", status_code=204, responses=RESPONSES,
               dependencies=[Depends(require_admin)])
def delete_attempt(attempt_id: str, session: Session = Depends(get_session)):
    """Delete one trainee's attempt (instructor): its answers, results, grading and drawn answer objects.

    A safety backup of the whole database is written first, so a mistake can be undone from the backups."""
    from fastapi import Response
    from sqlalchemy import delete

    from app.services import backup

    at = _attempt_or_404(session, attempt_id)
    backup.create_backup("before-delete-attempt")
    for model in (orm.AnswerResult, orm.Answer, orm.AttemptGrading):
        session.execute(delete(model).where(model.attempt_id == at.id))
    answers = [f for f in session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.role == "student_answer"))
               if (f.properties or {}).get("attempt_id") == at.id]
    for f in sorted(answers, key=lambda f: f.parent_feature_id is None):  # line points before their lines
        session.delete(f)
    session.delete(at)
    session.commit()
    return Response(status_code=204)


@router.put("/attempts/{attempt_id}/answers/{question_id}", response_model=AnswerOut, responses=RESPONSES)
def put_answer(attempt_id: str, question_id: str, body: AnswerIn, session: Session = Depends(get_session)):
    at = _attempt_or_404(session, attempt_id)
    if at.status != "IN_PROGRESS":
        raise ApiError(409, "attempt_closed", "הניסיון הוגש ואינו ניתן לעריכה")
    q = session.get(orm.Question, question_id)
    if q is None or q.exercise_version_id != at.exercise_version_id:
        raise ApiError(404, "question_not_found", "השאלה אינה שייכת לגרסת התרגיל של ניסיון זה")
    try:
        feature_ids = d.validate_answer(session, at, q, body.value, confirmed=body.status == "CONFIRMED")
    except d.ExerciseError as exc:
        raise ApiError(422, exc.code, exc.message) from exc
    a = session.scalars(select(orm.Answer).where(orm.Answer.attempt_id == at.id,
                                                 orm.Answer.question_id == q.id)).first()
    if a is None:
        if body.expected_revision not in (None, 0):
            raise ApiError(409, "revision_conflict", "התשובה עודכנה במקביל; יש לרענן")
        a = orm.Answer(attempt_id=at.id, question_id=q.id, status=body.status, value=body.value,
                       feature_ids=feature_ids, revision=1)
        session.add(a)
    else:
        if body.expected_revision is not None and body.expected_revision != a.revision:
            raise ApiError(409, "revision_conflict", "התשובה עודכנה במקביל; יש לרענן")
        a.value, a.status, a.feature_ids = body.value, body.status, feature_ids
        a.revision += 1
    at.updated_at = orm.utcnow()
    session.commit()
    return _answer_out(a, q)


# --- submission & results (M8) ---------------------------------------------------------

from app.services.grading import submission as sub  # noqa: E402


class SubmitIn(BaseModel):
    allow_unconfirmed: bool = Field(default=False, description="Grade unconfirmed questions as UNANSWERED")


class ReviewIn(BaseModel):
    score: float = Field(ge=0)
    comment: str = Field(default="", max_length=5000)
    reviewer: str = Field(min_length=1, max_length=255)


class QuestionResultOut(BaseModel):
    question_id: str
    key: str
    position: int
    title: str
    type: str
    status: str
    score: float
    max_score: float
    method: str
    message: str
    details: dict
    auto_status: str
    review: dict | None
    answer_status: str | None
    answer_value: dict | None
    reference: dict


class ResultsOut(BaseModel):
    attempt: AttemptSummaryOut
    results_visible: bool = Field(description="False: submitted, results not released to the trainee yet")
    score: float | None
    max_score: float | None
    grading_status: str
    engine_version: str
    graded_at: datetime
    dataset: dict
    questions: list[QuestionResultOut]


def _sub_error(exc: sub.SubmissionError) -> ApiError:
    code = 409 if exc.code in ("already_submitted", "unconfirmed_answers", "not_submitted") else 422
    return ApiError(code, exc.code, exc.message, exc.details)


def results_visible(session: Session, at: orm.Attempt, admin: bool) -> bool:
    e = session.get(orm.Exercise, at.exercise_id)
    return admin or e.results_policy == "immediate" or e.results_released_at is not None


def _results_out(session: Session, at: orm.Attempt, visible: bool = True) -> ResultsOut:
    g = session.get(orm.AttemptGrading, at.id)
    if g is None:
        raise ApiError(409, "not_submitted", "הניסיון טרם הוגש")
    if not visible:
        return ResultsOut(attempt=_attempt_summary(session, at), results_visible=False, score=None, max_score=None,
                          grading_status="HIDDEN", engine_version=g.engine_version, graded_at=g.graded_at,
                          dataset={}, questions=[])
    rows = {r.question_id: r for r in session.scalars(select(orm.AnswerResult).where(orm.AnswerResult.attempt_id == at.id))}
    out = []
    for pos, q in enumerate(_questions(session, at.exercise_version_id)):
        r = rows[q.id]
        snap_q = g.snapshot["questions"][q.id]
        snap_a = g.snapshot["answers"].get(q.id)
        out.append(QuestionResultOut(
            question_id=q.id, key=q.question_key, position=pos, title=q.title, type=q.type,
            status=r.status, score=r.score, max_score=r.max_score, method=r.auto["method"],
            message=r.auto.get("message", ""), details=r.auto.get("details", {}), auto_status=r.auto["status"],
            review=r.review, answer_status=snap_a["status"] if snap_a else None,
            answer_value=snap_a["value"] if snap_a else None,
            reference={"grading": snap_q["grading"], "resolved": snap_q["resolved"]},
        ))
    return ResultsOut(attempt=_attempt_summary(session, at), results_visible=True, score=g.score, max_score=g.max_score,
                      grading_status=g.status, engine_version=g.engine_version, graded_at=g.graded_at,
                      dataset=g.snapshot.get("dataset", {}), questions=out)


@router.post("/attempts/{attempt_id}/submit", response_model=ResultsOut, responses=RESPONSES)
def submit_attempt(request: Request, attempt_id: str, body: SubmitIn, session: Session = Depends(get_session)):
    at = _attempt_or_404(session, attempt_id)
    try:
        sub.submit(session, at, body.allow_unconfirmed)
    except sub.SubmissionError as exc:
        raise _sub_error(exc) from exc
    return _results_out(session, at, results_visible(session, at, is_admin(request)))


@router.get("/attempts/{attempt_id}/results", response_model=ResultsOut, responses=RESPONSES)
def attempt_results(request: Request, attempt_id: str, session: Session = Depends(get_session)):
    at = _attempt_or_404(session, attempt_id)
    return _results_out(session, at, results_visible(session, at, is_admin(request)))


@router.post("/attempts/{attempt_id}/results/{question_id}/review", response_model=ResultsOut, responses=RESPONSES,
             dependencies=[Depends(require_admin)])
def review_result(attempt_id: str, question_id: str, body: ReviewIn, session: Session = Depends(get_session)):
    at = _attempt_or_404(session, attempt_id)
    try:
        sub.review(session, at, question_id, body.score, body.comment, body.reviewer)
    except sub.SubmissionError as exc:
        raise _sub_error(exc) from exc
    return _results_out(session, at)


@router.post("/attempts/{attempt_id}/results/verify", responses=RESPONSES)
def verify_results(attempt_id: str, session: Session = Depends(get_session)):
    """Re-grade the immutable snapshot and report whether the stored results are reproduced exactly."""
    at = _attempt_or_404(session, attempt_id)
    try:
        return sub.verify(session, at)
    except sub.SubmissionError as exc:
        raise _sub_error(exc) from exc
