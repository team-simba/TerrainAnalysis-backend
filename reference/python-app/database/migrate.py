"""Database preparation at start-up (MongoDB): connect, ensure the indexes and record the schema version.

MongoDB needs no table migrations; a schema change that needs data changes bumps ``SCHEMA_VERSION`` and adds the
conversion step here (run once, recorded in ``app_meta``).
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime

from app.database.session import init_engine

SCHEMA_VERSION = 2

log = logging.getLogger("app.migrate")


def upgrade_database(data_version: int | None = None) -> None:
    """``data_version``: the schema the data was written with when it did not come from this database's history
    (a restored backup) – its conversion steps run again."""
    db, _client, _tx = init_engine()
    meta = db["app_meta"]
    cur = meta.find_one({"_id": "schema"})
    have = data_version if data_version is not None else (cur.get("version", 0) if cur else 0)
    if have < 2:
        personal_objects_per_device(db, backup=cur is not None or data_version is not None)
    if cur is None or cur.get("version", 0) < SCHEMA_VERSION:
        meta.update_one({"_id": "schema"}, {"$set": {"version": SCHEMA_VERSION, "updated_at": datetime.now(UTC)}},
                        upsert=True)


def _personal(doc: dict) -> bool:
    p = doc.get("properties") or {}
    return (doc.get("role") in ("annotation", "measurement") and doc.get("import_batch_id") is None
            and not p.get("admin_sketch") and not p.get("question_object"))


def personal_objects_per_device(db, backup: bool) -> dict:
    """v2 (D-069): drawings and layers became per device. Earlier ones were shared by everyone and have no owner, so
    they are removed (the user's decision; a backup is taken first). Layers that exam material uses become the
    instructor's shared layers. Idempotent: only documents without an owner are touched."""
    features, layers = db["geo_features"], db["layers"]
    orphans = [d["_id"] for d in features.find({"owner_id": None}) if _personal(d)]
    stale_layers = list(layers.find({"owner_id": None}))
    if not orphans and not stale_layers:
        return {"features": 0, "layers": 0, "shared_layers": 0}
    if backup:
        from app.services.backup import create_backup

        create_backup("before-personal-objects")
    if orphans:
        features.delete_many({"_id": {"$in": orphans}})
        # line points of removed lines (also drawings, normally removed above)
        features.delete_many({"parent_feature_id": {"$in": orphans}})
    used = {(d.get("properties") or {}).get("layer_id") for d in features.find({})}
    keep = [d["_id"] for d in stale_layers if d["_id"] in used]
    drop = [d["_id"] for d in stale_layers if d["_id"] not in used]
    if keep:
        layers.update_many({"_id": {"$in": keep}}, {"$set": {"owner_id": "shared"}})
    if drop:
        layers.delete_many({"_id": {"$in": drop}})
    out = {"features": len(orphans), "layers": len(drop), "shared_layers": len(keep)}
    log.info("personal objects per device: removed %s", out)
    return out


def schema_version() -> int:
    db = init_engine()[0]
    doc = db["app_meta"].find_one({"_id": "schema"})
    return int(doc["version"]) if doc else 0
