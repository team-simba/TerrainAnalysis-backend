"""Local administration: database backups (file names only – never client paths)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from app.api.common import ApiError
from app.models import schemas
from app.services import backup

router = APIRouter(prefix="/api/v1/admin", tags=["admin"])
ERR = {"model": schemas.ErrorResponse}


class BackupIn(BaseModel):
    label: str | None = Field(default=None, max_length=40)


def _err(exc: backup.BackupError) -> ApiError:
    return ApiError(404 if exc.code == "backup_not_found" else 422, exc.code, exc.message)


@router.get("/backups")
def list_backups():
    return backup.list_backups()


@router.post("/backups", status_code=201, responses={422: ERR})
def create_backup(body: BackupIn | None = None):
    try:
        return backup.create_backup(body.label if body else None)
    except backup.BackupError as exc:
        raise _err(exc) from exc


@router.post("/backups/{name}/restore", responses={404: ERR, 422: ERR})
def restore_backup(name: str):
    try:
        return backup.restore_backup(name)
    except backup.BackupError as exc:
        raise _err(exc) from exc
