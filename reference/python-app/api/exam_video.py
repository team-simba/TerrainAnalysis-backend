"""Intro video of an exam: the instructor adds a video file, trainees see it when they start the exam.

The file is stored locally in ``<data>/media`` (never sent anywhere); the exercise row keeps its name, type and size.
Served with HTTP range support so the browser can seek.
"""

from __future__ import annotations

import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Response, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from app.api.common import ApiError, require_admin
from app.config import get_settings
from app.database.session import get_session
from app.models import orm

router = APIRouter(prefix="/api/v1", tags=["exam video"])
ERR = {"model": dict}
RESPONSES = {400: ERR, 401: ERR, 404: ERR}

VIDEO_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg", ".ogg": "video/ogg"}


def _exercise(session: Session, exercise_id: str) -> orm.Exercise:
    e = session.get(orm.Exercise, exercise_id)
    if e is None:
        raise ApiError(404, "exercise_not_found", "המבחן לא נמצא")
    return e


def _path(info: dict | None) -> Path | None:
    if not info or not info.get("file"):
        return None
    media = get_settings().media_dir.resolve()
    p = (media / Path(info["file"]).name).resolve()
    return p if p.parent == media else None


def video_info(e: orm.Exercise) -> dict | None:
    """Public description of the intro video (no file paths)."""
    v = e.intro_video
    return {"name": v["name"], "content_type": v["content_type"], "size": v["size"]} if v else None


@router.post("/admin/exercises/{exercise_id}/intro-video", dependencies=[Depends(require_admin)], responses=RESPONSES)
def upload_intro_video(exercise_id: str, file: UploadFile = File(...), session: Session = Depends(get_session)):
    e = _exercise(session, exercise_id)
    settings = get_settings()
    name = Path(file.filename or "video").name
    ext = Path(name).suffix.lower()
    if ext not in VIDEO_TYPES:
        raise ApiError(400, "unsupported_video", "סוג קובץ לא נתמך – יש להעלות סרטון MP4, WEBM או OGG")
    settings.media_dir.mkdir(parents=True, exist_ok=True)
    dest = settings.media_dir / f"exam-{e.id}-{uuid.uuid4().hex}{ext}"
    written = 0
    with dest.open("wb") as out:
        while chunk := file.file.read(1 << 20):
            written += len(chunk)
            if written > settings.max_video_bytes:
                out.close()
                dest.unlink(missing_ok=True)
                raise ApiError(400, "file_too_large", f"הסרטון גדול מהמותר ({settings.max_video_bytes // (1 << 20)} MB)")
            out.write(chunk)
    if written == 0:
        dest.unlink(missing_ok=True)
        raise ApiError(400, "empty_file", "הקובץ ריק")
    old = _path(e.intro_video)
    e.intro_video = {"file": dest.name, "name": name, "content_type": VIDEO_TYPES[ext], "size": written}
    session.commit()
    if old and old != dest:
        old.unlink(missing_ok=True)
    return video_info(e)


@router.delete("/admin/exercises/{exercise_id}/intro-video", status_code=204, dependencies=[Depends(require_admin)],
               responses=RESPONSES)
def delete_intro_video(exercise_id: str, session: Session = Depends(get_session)):
    e = _exercise(session, exercise_id)
    old = _path(e.intro_video)
    e.intro_video = None
    session.commit()
    if old:
        old.unlink(missing_ok=True)
    return Response(status_code=204)


@router.get("/exercises/{exercise_id}/intro-video", responses=RESPONSES)
def get_intro_video(exercise_id: str, session: Session = Depends(get_session)):
    e = _exercise(session, exercise_id)
    p = _path(e.intro_video)
    if p is None or not p.exists():
        raise ApiError(404, "video_not_found", "לא הוגדר סרטון פתיחה למבחן זה (או שהקובץ חסר)")
    return FileResponse(p, media_type=e.intro_video["content_type"])
