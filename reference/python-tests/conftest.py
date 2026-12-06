from __future__ import annotations

import os
import tempfile

import pytest
from fastapi.testclient import TestClient


def pytest_configure(config):
    """Tests never reach the developer's real database: the environment (inherited by every process a test starts,
    e.g. the launcher) points at in-memory MongoDB – or at TA_TEST_MONGO_URI – before any setting is read, so the
    git-ignored .env with the real connection is never used. No fixed area / seed either."""
    os.environ["TA_MONGO_URI"] = os.environ.get("TA_TEST_MONGO_URI") or "mongomock://"
    os.environ.setdefault("TA_MONGO_DB", "tatest_default")
    os.environ["TA_SEED_DIR"] = tempfile.mkdtemp(prefix="ta-no-seed-")


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    d = tmp_path / "data"
    monkeypatch.setenv("TA_DATA_DIR", str(d))
    monkeypatch.setenv("TA_WEB_DIST_DIR", str(tmp_path / "no-dist"))
    monkeypatch.setenv("TA_SEED_DIR", str(tmp_path / "no-seed"))  # no fixed area unless a test sets one up
    # in-memory MongoDB, a fresh database per test (never the .env connection). TA_TEST_MONGO_URI runs the tests
    # against a real server instead – each test in its own database, dropped afterwards.
    import os

    real = os.environ.get("TA_TEST_MONGO_URI")
    monkeypatch.setenv("TA_MONGO_URI", real or "mongomock://")
    monkeypatch.setenv("TA_MONGO_DB", f"tatest_{tmp_path.name}"[:60])
    from app.config import get_settings
    from app.database import session as db
    from app.services.datasets import registry

    get_settings.cache_clear()
    registry.close_all_handles()
    db.dispose()
    db.init_engine()
    yield d
    registry.close_all_handles()
    if real:
        database, client, _tx = db.init_engine()
        client.drop_database(database.name)
    db.dispose()
    get_settings.cache_clear()


@pytest.fixture()
def client(data_dir):
    from app.main import create_app

    with TestClient(create_app()) as c:
        # Tests act as the instructor by default (authoring endpoints need the admin token);
        # tests of the trainee view drop the header explicitly.
        r = c.post("/api/v1/admin/auth/setup", json={"password": "test-pass"})
        c.headers["X-Admin-Token"] = r.json()["token"]
        yield c


@pytest.fixture()
def fixture_xlsx(tmp_path):
    from app.services.imports.fixtures import build_fixture_workbook

    return build_fixture_workbook(tmp_path / "fixture.xlsx")
