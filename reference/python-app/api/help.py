"""Help box ("?" on every screen): contact details and instructions written by the instructor, plus an optional
presentation to download and an explanation video.

Text lives in MongoDB (``app_settings`` key ``help``); the two files are stored locally in ``<data>/media`` like the
exams' intro videos (never sent anywhere) and served from this server.
"""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api.common import ApiError, require_admin
from app.api.exam_video import VIDEO_TYPES
from app.config import get_settings
from app.database.session import get_session
from app.models import orm

router = APIRouter(prefix="/api/v1", tags=["help"])
ERR = {"model": dict}
RESPONSES = {400: ERR, 401: ERR, 404: ERR}

KEY = "help"
Kind = Literal["presentation", "video"]
PRESENTATION_TYPES = {
    ".pdf": "application/pdf",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".ppt": "application/vnd.ms-powerpoint",
    ".ppsx": "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
}
MAX_PRESENTATION_BYTES = 100 * 1024 * 1024


class HelpFileOut(BaseModel):
    name: str
    content_type: str
    size: int


class HelpOut(BaseModel):
    title: str = ""
    text: str = ""
    contact: str = ""
    presentation: HelpFileOut | None = None
    video: HelpFileOut | None = None


class HelpIn(BaseModel):
    title: str = Field(default="", max_length=200)
    text: str = Field(default="", max_length=20_000)
    contact: str = Field(default="", max_length=5_000)


def _row(session: Session) -> orm.AppSetting:
    row = session.get(orm.AppSetting, KEY)
    if row is None:
        row = orm.AppSetting(key=KEY, value={})
        session.add(row)
    return row


def _file_path(info: dict | None) -> Path | None:
    if not info or not info.get("file"):
        return None
    media = get_settings().media_dir.resolve()
    p = (media / Path(info["file"]).name).resolve()
    return p if p.parent == media else None


def _out(value: dict) -> HelpOut:
    files = value.get("files") or {}

    def info(kind: str) -> HelpFileOut | None:
        f = files.get(kind)
        return HelpFileOut(name=f["name"], content_type=f["content_type"], size=f["size"]) if f else None

    return HelpOut(title=value.get("title", ""), text=value.get("text", ""), contact=value.get("contact", ""),
                   presentation=info("presentation"), video=info("video"))


@router.get("/help", response_model=HelpOut)
def get_help(session: Session = Depends(get_session)):
    row = session.get(orm.AppSetting, KEY)
    return _out(row.value if row else {})


@router.put("/admin/help", response_model=HelpOut, dependencies=[Depends(require_admin)])
def put_help(body: HelpIn, session: Session = Depends(get_session)):
    row = _row(session)
    row.value = {**(row.value or {}), "title": body.title.strip(), "text": body.text.strip(),
                 "contact": body.contact.strip()}
    session.commit()
    return _out(row.value)


@router.post("/admin/help/files/{kind}", response_model=HelpOut, dependencies=[Depends(require_admin)],
             responses=RESPONSES)
def upload_help_file(kind: Kind, file: UploadFile = File(...), session: Session = Depends(get_session)):
    settings = get_settings()
    name = Path(file.filename or kind).name
    ext = Path(name).suffix.lower()
    types, limit = ((PRESENTATION_TYPES, MAX_PRESENTATION_BYTES) if kind == "presentation"
                    else (VIDEO_TYPES, settings.max_video_bytes))
    if ext not in types:
        raise ApiError(400, "unsupported_file", "סוג קובץ לא נתמך – מצגת: PDF / PPTX / PPT; סרטון: MP4 / WEBM / OGG")
    settings.media_dir.mkdir(parents=True, exist_ok=True)
    dest = settings.media_dir / f"help-{kind}-{uuid.uuid4().hex}{ext}"
    written = 0
    with dest.open("wb") as out:
        while chunk := file.file.read(1 << 20):
            written += len(chunk)
            if written > limit:
                out.close()
                dest.unlink(missing_ok=True)
                raise ApiError(400, "file_too_large", f"הקובץ גדול מהמותר ({limit // (1 << 20)} MB)")
            out.write(chunk)
    if written == 0:
        dest.unlink(missing_ok=True)
        raise ApiError(400, "empty_file", "הקובץ ריק")
    row = _row(session)
    files = dict((row.value or {}).get("files") or {})
    old = _file_path(files.get(kind))
    files[kind] = {"file": dest.name, "name": name, "content_type": types[ext], "size": written}
    row.value = {**(row.value or {}), "files": files}
    session.commit()
    if old and old != dest:
        old.unlink(missing_ok=True)
    return _out(row.value)


@router.delete("/admin/help/files/{kind}", response_model=HelpOut, dependencies=[Depends(require_admin)],
               responses=RESPONSES)
def delete_help_file(kind: Kind, session: Session = Depends(get_session)):
    row = _row(session)
    files = dict((row.value or {}).get("files") or {})
    old = _file_path(files.pop(kind, None))
    row.value = {**(row.value or {}), "files": files}
    session.commit()
    if old:
        old.unlink(missing_ok=True)
    return _out(row.value)


@router.get("/help/files/{kind}", responses=RESPONSES)
def get_help_file(kind: Kind, session: Session = Depends(get_session)):
    row = session.get(orm.AppSetting, KEY)
    info = ((row.value if row else {}).get("files") or {}).get(kind)
    p = _file_path(info)
    if p is None or not p.exists():
        raise ApiError(404, "help_file_not_found", "הקובץ לא הועלה (או שהוא חסר בשרת)")
    headers = {}
    if kind == "presentation":
        headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(info['name'])}"
    return FileResponse(p, media_type=info["content_type"], headers=headers)

