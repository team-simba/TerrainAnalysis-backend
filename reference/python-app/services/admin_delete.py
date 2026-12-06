"""Instructor deletions: simulation areas and terrain datasets ("maps").

Both are destructive, so a safety backup of the database is always taken first (restorable from the backup list),
and dataset files are moved aside (``data/datasets/_deleted/``) rather than erased.
"""

from __future__ import annotations

import shutil
from datetime import UTC, datetime

from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.models import orm
from app.services import backup

DELETED_DIR = "_deleted"


class DeleteError(ValueError):
    def __init__(self, code: str, message: str, status: int = 422):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def _exercise_ids(session: Session, area_id: str) -> list[str]:
    return list(session.scalars(select(orm.Exercise.id).where(orm.Exercise.simulation_area_id == area_id)))


def area_impact(session: Session, area_id: str) -> dict:
    area = session.get(orm.SimulationArea, area_id)
    if area is None:
        raise DeleteError("area_not_found", "האזור לא נמצא", 404)
    ex_ids = _exercise_ids(session, area_id)
    features = session.scalars(select(orm.GeoFeature.id).where(orm.GeoFeature.simulation_area_id == area_id)).all()
    attempts = session.scalars(select(orm.Attempt.id).where(orm.Attempt.exercise_id.in_(ex_ids))).all() if ex_ids else []
    return {"area_id": area.id, "name": area.name, "features": len(features), "exercises": len(ex_ids),
            "attempts": len(attempts), "is_active": area.is_active}


def delete_area(session: Session, area_id: str) -> dict:
    impact = area_impact(session, area_id)
    from app.services.fixed_area import fixed_area_id

    if area_id == fixed_area_id():
        raise DeleteError("fixed_area", "זהו אזור הסימולציה הקבוע של המערכת – לא ניתן למחוק אותו", 409)
    safety = backup.create_backup("before-delete-area")
    ex_ids = _exercise_ids(session, area_id)
    try:
        if ex_ids:
            att_ids = list(session.scalars(select(orm.Attempt.id).where(orm.Attempt.exercise_id.in_(ex_ids))))
            if att_ids:
                for model in (orm.AnswerResult, orm.Answer, orm.AttemptGrading):
                    session.execute(delete(model).where(model.attempt_id.in_(att_ids)))
                session.execute(delete(orm.Attempt).where(orm.Attempt.id.in_(att_ids)))
            ver_ids = list(session.scalars(select(orm.ExerciseVersion.id).where(orm.ExerciseVersion.exercise_id.in_(ex_ids))))
            if ver_ids:
                session.execute(delete(orm.Question).where(orm.Question.exercise_version_id.in_(ver_ids)))
                session.execute(delete(orm.ExerciseVersion).where(orm.ExerciseVersion.id.in_(ver_ids)))
            session.execute(delete(orm.Exercise).where(orm.Exercise.id.in_(ex_ids)))
        # features: children (line points) before their parents
        feats = list(session.scalars(select(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == area_id)))
        ids = {f.id for f in feats}
        session.execute(update(orm.GeoFeature).where(orm.GeoFeature.parent_feature_id.in_(ids)).values(parent_feature_id=None))
        session.execute(delete(orm.GeoFeature).where(orm.GeoFeature.simulation_area_id == area_id))
        session.execute(delete(orm.SimulationArea).where(orm.SimulationArea.id == area_id))
        session.commit()
    except Exception:
        session.rollback()
        raise
    return {**impact, "deleted": True, "safety_backup": safety["name"]}


def dataset_impact(session: Session, dataset_id: str) -> dict:
    ds = session.get(orm.Dataset, dataset_id)
    if ds is None:
        raise DeleteError("dataset_not_found", "מאגר הנתונים לא נמצא", 404)
    areas = list(session.scalars(select(orm.SimulationArea.name).where(orm.SimulationArea.dataset_id == dataset_id)))
    return {"dataset_id": ds.id, "name": ds.name, "status": ds.status, "areas": areas, "folder": _folder(ds)}


def _folder(ds: orm.Dataset) -> str | None:
    rel = ds.elevation_path or ds.imagery_path
    return rel.replace("\\", "/").split("/")[0] if rel else None


def delete_dataset(session: Session, dataset_id: str) -> dict:
    impact = dataset_impact(session, dataset_id)
    from app.services.fixed_area import fixed_dataset_id

    if dataset_id == fixed_dataset_id():
        raise DeleteError("fixed_dataset", "זוהי המפה של אזור הסימולציה הקבוע – לא ניתן למחוק אותה", 409)
    safety = backup.create_backup("before-delete-map")
    ds = session.get(orm.Dataset, dataset_id)
    from app.services.datasets import registry

    registry.close_all_handles()
    try:
        for model in (orm.SimulationArea, orm.GeoFeature, orm.Exercise):
            session.execute(update(model).where(model.dataset_id == dataset_id).values(dataset_id=None))
        session.execute(update(orm.SimulationArea).where(orm.SimulationArea.dataset_id.is_(None))
                        .values(dataset_version=None))
        session.delete(ds)
        session.commit()
    except Exception:
        session.rollback()
        raise
    moved_to = None
    folder = impact["folder"]
    if folder:
        src = get_settings().datasets_dir / folder
        if src.is_dir():
            stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
            dest = get_settings().datasets_dir / DELETED_DIR / f"{folder}-{stamp}"
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dest))
            moved_to = str(dest.relative_to(get_settings().datasets_dir))
    return {**impact, "deleted": True, "safety_backup": safety["name"], "files_moved_to": moved_to}
