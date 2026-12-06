"""Database backup and restore (MongoDB → local files; names, never paths, come from clients).

A backup is one gzip-compressed JSON file (MongoDB Extended JSON, so dates and binary values keep their type) with
every application collection and the schema version: ``terrain-<UTC stamp>[-label].json.gz`` in ``<data>/backups``.
Restoring checks the file, keeps a safety backup of the current data, then replaces the content of every collection
(in a transaction when the server supports one). Map rasters are files and are not part of a database backup.
"""

from __future__ import annotations

import gzip
import hashlib
import re
from datetime import UTC, datetime
from pathlib import Path

from bson import json_util

from app.config import get_settings
from app.database import mongo
from app.database import session as db
from app.database.migrate import SCHEMA_VERSION, schema_version, upgrade_database

NAME_RE = re.compile(r"^terrain-\d{8}-\d{6}(-[a-z0-9-]{1,40})?\.json\.gz$")
FORMAT = "terrain-analysis-mongo-backup"


class BackupError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code, self.message = code, message


def _collections() -> list[str]:
    return sorted(m.__tablename__ for m in mongo.all_models())


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _info(p: Path) -> dict:
    st = p.stat()
    return {"name": p.name, "size_bytes": st.st_size, "sha256": _sha256(p),
            "created_at": datetime.fromtimestamp(st.st_mtime, UTC).isoformat()}


def _read(p: Path) -> dict:
    """Parse and check a backup file; returns its content."""
    try:
        with gzip.open(p, "rt", encoding="utf-8") as f:
            data = json_util.loads(f.read())
    except (OSError, ValueError, EOFError) as exc:
        raise BackupError("invalid_backup", f"קובץ הגיבוי אינו תקין: {exc}") from exc
    if not isinstance(data, dict) or data.get("format") != FORMAT or not isinstance(data.get("collections"), dict):
        raise BackupError("invalid_backup", "בדיקת תקינות קובץ הגיבוי נכשלה")
    if int(data.get("schema_version", 0)) > SCHEMA_VERSION:
        raise BackupError("invalid_backup", "הגיבוי נוצר בגרסה חדשה יותר של התוכנה")
    return data


def create_backup(label: str | None = None) -> dict:
    dest_dir = get_settings().backups_dir
    dest_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    suffix = f"-{re.sub(r'[^a-z0-9-]', '', (label or '').lower())[:40]}" if label else ""
    base = f"terrain-{stamp}{suffix.rstrip('-')}"
    dest = dest_dir / f"{base}.json.gz"
    n = 1
    while dest.exists():
        dest = dest_dir / f"{base}-{n}.json.gz"
        n += 1
    database = db.database()
    payload = {
        "format": FORMAT,
        "schema_version": schema_version(),
        "created_at": datetime.now(UTC),
        "collections": {name: list(database[name].find({})) for name in _collections()},
    }
    tmp = dest.with_suffix(".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8", compresslevel=6) as f:
        f.write(json_util.dumps(payload, json_options=json_util.RELAXED_JSON_OPTIONS))
    tmp.replace(dest)
    info = _info(dest)
    info["schema_revision"] = str(_read(dest)["schema_version"])
    return info


def list_backups() -> list[dict]:
    d = get_settings().backups_dir
    if not d.exists():
        return []
    return [_info(p) for p in sorted(d.glob("terrain-*.json.gz"), reverse=True) if NAME_RE.match(p.name)]


def _resolve(name: str) -> Path:
    if not NAME_RE.match(name):
        raise BackupError("invalid_name", "שם קובץ גיבוי לא תקין")
    p = (get_settings().backups_dir / name).resolve()
    if p.parent != get_settings().backups_dir.resolve() or not p.exists():
        raise BackupError("backup_not_found", "קובץ הגיבוי לא נמצא")
    return p


def restore_backup(name: str) -> dict:
    """Replace the content of every collection with a backup (a safety backup of the current data is made first)."""
    data = _read(_resolve(name))
    safety = create_backup("before-restore")
    from app.services.datasets import registry

    registry.close_all_handles()
    database, client, tx = db.init_engine()
    colls = data["collections"]

    def apply(session=None) -> None:
        kw = {"session": session} if session is not None else {}
        for name_ in _collections():
            c = database[name_]
            c.delete_many({}, **kw)
            docs = colls.get(name_) or []
            if docs:
                c.insert_many(docs, **kw)

    try:
        if tx:
            with client.start_session() as s:
                s.with_transaction(lambda s_: apply(s_))
        else:
            apply()
    except Exception as exc:  # noqa: BLE001 – reported to the instructor, the safety backup is named
        raise BackupError("restore_failed", f"השחזור נכשל: {exc}. גיבוי הבטיחות: {safety['name']}") from exc
    upgrade_database(data_version=int(data.get("schema_version", 0)))
    # the fixed area does not depend on any backup: recreate it / make it active again
    from app.services.fixed_area import ensure_fixed_area

    with db.get_session_factory()() as session:
        ensure_fixed_area(session)
    return {"restored": name, "safety_backup": safety["name"]}

