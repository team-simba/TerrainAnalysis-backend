"""MongoDB preparation: every model has its collection indexes (unique constraints included) and a schema version."""

from __future__ import annotations


def test_indexes_and_schema_version(data_dir):
    import pytest
    from pymongo.errors import DuplicateKeyError

    from app.database.migrate import SCHEMA_VERSION, schema_version, upgrade_database
    from app.database.session import database

    upgrade_database()
    assert schema_version() == SCHEMA_VERSION
    db = database()
    names = {i["name"] for i in db["answers"].list_indexes()}
    assert "uq_answer_question" in names and "attempt_id_1" in names
    db["answers"].insert_one({"_id": "a1", "attempt_id": "t", "question_id": "q"})
    with pytest.raises(DuplicateKeyError):  # unique (attempt_id, question_id), as the SQL constraint was
        db["answers"].insert_one({"_id": "a2", "attempt_id": "t", "question_id": "q"})
