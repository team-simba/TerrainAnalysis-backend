"""Database sessions – MongoDB (see ``app.database.mongo``)."""

from __future__ import annotations

from collections.abc import Callable, Iterator

from app.config import get_settings
from app.database import mongo
from app.database.mongo import MongoSession


class DatabaseNotConfigured(RuntimeError):
    pass


def init_engine(uri: str | None = None, db_name: str | None = None):
    """Connect (once per URI) and ensure indexes. Kept under its old name for the callers."""
    s = get_settings()
    uri = uri or s.mongo_uri
    if not uri:
        raise DatabaseNotConfigured("TA_MONGO_URI is not set – the MongoDB connection is configured in .env / config.env")
    return mongo.connect(uri, db_name or s.mongo_db)


def _new_session() -> MongoSession:
    db, client, tx = init_engine()
    return MongoSession(db, client, tx)


def get_session() -> Iterator[MongoSession]:
    session = _new_session()
    try:
        yield session
    finally:
        session.close()


def get_session_factory() -> Callable[[], MongoSession]:
    """Session factory for code that runs outside a request (start-up, restore)."""
    return _new_session


def database():
    """The MongoDB database object (backups, health)."""
    return init_engine()[0]


def dispose() -> None:
    mongo.disconnect()
