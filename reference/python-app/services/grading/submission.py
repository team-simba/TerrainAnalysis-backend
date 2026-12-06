"""Submission: immutable snapshot → grading → stored results; manual review; reproducibility check."""

from __future__ import annotations

import json
from datetime import UTC, datetime

import shapely
from shapely import wkt as swkt
from shapely.geometry import Point
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import orm
from app.services.datasets import registry
from app.services.grading import engine as ge
from app.services.measurement import engine as me


class SubmissionError(ValueError):
    def __init__(self, code: str, message: str, details=None):
        super().__init__(message)
        self.code, self.message, self.details = code, message, details


def _questions(session: Session, version_id: str) -> list[orm.Question]:
    return list(session.scalars(select(orm.Question).where(orm.Question.exercise_version_id == version_id)
                                .order_by(orm.Question.position)))


def _feature_wkt(session: Session, fid: str | None) -> str | None:
    f = session.get(orm.GeoFeature, fid) if fid else None
    return f.geometry_wkt if f is not None else None


def _combined_wkt(session: Session, fids: list[str]) -> str | None:
    """Several reference features as one geometry (points → MULTIPOINT, lines → MULTILINESTRING, polygons → union)."""
    wkts = [_feature_wkt(session, fid) for fid in fids]
    if not wkts or any(w is None for w in wkts):
        return None
    geoms = [swkt.loads(w) for w in wkts]
    if all(g.geom_type in ("Point", "MultiPoint") for g in geoms):
        return shapely.multipoints([p for g in geoms for p in ge._points_of(g)]).wkt
    return ge._combine(geoms).wkt


def _measure_ctx(session: Session, exercise: orm.Exercise) -> me.Context:
    area = session.get(orm.SimulationArea, exercise.simulation_area_id)
    if area is None or area.dataset_id is None:
        return me.Context(None, None)
    ds = session.get(orm.Dataset, area.dataset_id)
    return me.Context(ds, registry.get_handle(get_settings().datasets_dir, ds, "elevation"))


def _reference_measurement(ctx: me.Context, spec: dict) -> dict:
    kind = spec["kind"]
    if kind == "elevation":
        r = me.elevation(ctx, spec["point"]["lon"], spec["point"]["lat"])
        return {**r.to_dict(), "expected_value": r.value}
    if kind == "distance_horizontal":
        r = me.distance(ctx, [(p["lon"], p["lat"]) for p in spec["points"]], "horizontal")
        return {**r.to_dict(), "expected_value": r.value}
    a, b = spec["a"], spec["b"]
    r = me.slope(ctx, (a["lon"], a["lat"]), (b["lon"], b["lat"]))
    value = r.details["slope_degrees"] if kind == "slope_degrees" else r.value
    return {**r.to_dict(), "expected_value": value}


def _resolve(session: Session, q: orm.Question, ctx_factory) -> dict:
    """Reference data needed to grade ``q``, frozen into the snapshot."""
    g = q.grading or {}
    out: dict = {}
    if q.type in ("select_point", "point_on_line"):
        if "accepted_point" in g:
            p = g["accepted_point"]
            out["reference_wkt"] = Point(p["lon"], p["lat"]).wkt
        elif g.get("accepted_points"):
            out["reference_wkt"] = shapely.multipoints([(p["lon"], p["lat"]) for p in g["accepted_points"]]).wkt
        elif g.get("accepted_feature_ids"):
            out["reference_wkt"] = _combined_wkt(session, g["accepted_feature_ids"])
        else:
            out["reference_wkt"] = _feature_wkt(session, g.get("accepted_feature_id"))
    elif q.type == "draw_mixed":
        if g.get("reference_wkt"):
            out["reference_wkt"] = g["reference_wkt"]
        elif g.get("reference_feature_ids"):
            wkts = [_feature_wkt(session, fid) for fid in g["reference_feature_ids"]]
            out["reference_wkt"] = (shapely.geometrycollections([swkt.loads(w) for w in wkts]).wkt
                                    if wkts and all(wkts) else None)
    elif q.type in ("draw_line", "draw_polygon"):
        if g.get("reference_wkt"):
            out["reference_wkt"] = g["reference_wkt"]
        elif g.get("reference_feature_ids"):
            out["reference_wkt"] = _combined_wkt(session, g["reference_feature_ids"])
        else:
            out["reference_wkt"] = _feature_wkt(session, g.get("reference_feature_id"))
    elif q.type == "numeric_measurement":
        if g.get("correct_value") is not None:
            out["expected_value"] = float(g["correct_value"])
        elif g.get("reference_measurement"):
            try:
                ref = _reference_measurement(ctx_factory(), g["reference_measurement"])
                out["expected_value"] = ref["expected_value"]
                out["reference_measurement"] = ref
            except (me.MeasurementError, KeyError, TypeError) as exc:
                out["reference_error"] = {"error": getattr(exc, "message", str(exc))}
    return out


def build_snapshot(session: Session, attempt: orm.Attempt) -> dict:
    exercise = session.get(orm.Exercise, attempt.exercise_id)
    version = session.get(orm.ExerciseVersion, attempt.exercise_version_id)
    ctx_cache: dict = {}

    def ctx():
        if "c" not in ctx_cache:
            ctx_cache["c"] = _measure_ctx(session, exercise)
        return ctx_cache["c"]

    answers = {a.question_id: a for a in session.scalars(select(orm.Answer).where(orm.Answer.attempt_id == attempt.id))}
    qs, ans = {}, {}
    for q in _questions(session, version.id):
        qs[q.id] = {
            "key": q.question_key, "type": q.type, "title": q.title, "config": q.config,
            "grading": q.grading, "points": q.points, "resolved": _resolve(session, q, ctx),
        }
        a = answers.get(q.id)
        if a is not None:
            ans[q.id] = {
                "status": a.status, "value": a.value, "revision": a.revision,
                "geometries": {fid: _feature_wkt(session, fid) for fid in a.feature_ids},
            }
    snapshot = {
        "engine_version": ge.ENGINE_VERSION,
        "attempt_id": attempt.id,
        "exercise_id": exercise.id,
        "exercise_version": version.version,
        "dataset": {"id": version.dataset_id, "version": version.dataset_version},
        "taken_at": datetime.now(UTC).isoformat(),
        "questions": qs,
        "answers": ans,
    }
    # JSON round-trip: what is stored is exactly what is graded.
    return json.loads(json.dumps(snapshot))


def _totals(results: list[orm.AnswerResult]) -> tuple[float, float, str]:
    score = sum(r.score for r in results)
    max_score = sum(r.max_score for r in results)
    pending = any(r.status == ge.PENDING_MANUAL for r in results)
    return score, max_score, "PENDING_REVIEW" if pending else "COMPLETE"


def submit(session: Session, attempt: orm.Attempt, allow_unconfirmed: bool) -> orm.AttemptGrading:
    if attempt.status != "IN_PROGRESS":
        raise SubmissionError("already_submitted", "הניסיון כבר הוגש")
    version_qs = _questions(session, attempt.exercise_version_id)
    answers = {a.question_id: a for a in session.scalars(select(orm.Answer).where(orm.Answer.attempt_id == attempt.id))}
    unconfirmed = [q.title for q in version_qs if answers.get(q.id) is None or answers[q.id].status != "CONFIRMED"]
    if unconfirmed and not allow_unconfirmed:
        raise SubmissionError("unconfirmed_answers", f"{len(unconfirmed)} שאלות טרם אושרו", unconfirmed)
    try:
        snapshot = build_snapshot(session, attempt)
        graded = ge.grade_snapshot(snapshot)
        results = []
        for q in version_qs:
            r = graded[q.id]
            row = orm.AnswerResult(attempt_id=attempt.id, question_id=q.id, auto=r, status=r["status"],
                                   score=r["score"], max_score=r["max_score"])
            session.add(row)
            results.append(row)
        score, max_score, status = _totals(results)
        grading = orm.AttemptGrading(attempt_id=attempt.id, engine_version=ge.ENGINE_VERSION, snapshot=snapshot,
                                     score=score, max_score=max_score, status=status)
        session.add(grading)
        attempt.status = "SUBMITTED"
        attempt.submitted_at = orm.utcnow()
        # Lock the student's answer geometries.
        for f in session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.role == "student_answer")):
            if f.properties.get("attempt_id") == attempt.id:
                f.properties = {**f.properties, "locked": True}
        session.commit()
        return grading
    except Exception:
        session.rollback()
        raise


def review(session: Session, attempt: orm.Attempt, question_id: str, score: float, comment: str, reviewer: str):
    row = session.scalars(select(orm.AnswerResult).where(orm.AnswerResult.attempt_id == attempt.id,
                                                         orm.AnswerResult.question_id == question_id)).first()
    if row is None:
        raise SubmissionError("result_not_found", "תוצאת השאלה לא נמצאה")
    if row.auto["status"] not in (ge.PENDING_MANUAL, ge.NOT_GRADABLE):
        raise SubmissionError("not_reviewable", "רק שאלות לבדיקה ידנית או שאינן ניתנות לבדיקה אוטומטית ניתנות לציון ידני")
    if not 0 <= score <= row.max_score:
        raise SubmissionError("score_out_of_range", f"הציון חייב להיות בין 0 ל-{row.max_score}")
    row.review = {"score": score, "comment": comment, "reviewer": reviewer, "at": datetime.now(UTC).isoformat()}
    row.score, row.status = score, "REVIEWED"
    grading = session.get(orm.AttemptGrading, attempt.id)
    rows = list(session.scalars(select(orm.AnswerResult).where(orm.AnswerResult.attempt_id == attempt.id)))
    grading.score, grading.max_score, grading.status = _totals(rows)
    session.commit()
    return row


def verify(session: Session, attempt: orm.Attempt) -> dict:
    """Re-grade the stored snapshot and compare with the stored automatic results."""
    grading = session.get(orm.AttemptGrading, attempt.id)
    if grading is None:
        raise SubmissionError("not_submitted", "הניסיון טרם הוגש")
    regraded = ge.grade_snapshot(grading.snapshot)
    stored = {r.question_id: r.auto for r in session.scalars(
        select(orm.AnswerResult).where(orm.AnswerResult.attempt_id == attempt.id))}
    diffs = [qid for qid, r in regraded.items() if json.dumps(r, sort_keys=True) != json.dumps(stored.get(qid), sort_keys=True)]
    return {
        "reproducible": not diffs and grading.engine_version == ge.ENGINE_VERSION,
        "engine_version_at_submission": grading.engine_version,
        "engine_version_now": ge.ENGINE_VERSION,
        "different_question_ids": diffs,
    }
