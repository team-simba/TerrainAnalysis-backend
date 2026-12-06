"""The fixed simulation area (seed/area.json): present and active on every start-up and after any restore."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

H = "X-Admin-Token"
AREA_ID = "fixedtestarea0000000000000000001"
DS_ID = "fixed-test-terrain"


@pytest.fixture()
def seeded(data_dir, tmp_path, monkeypatch):
    """A seed folder with an area and a (synthetic, DEMO-labelled) dataset that covers it."""
    from app.config import get_settings
    from app.services.datasets import registry

    seed = tmp_path / "seed"
    (seed / "datasets").mkdir(parents=True)
    folder = registry.generate_demo_dataset(tmp_path / "gen", (0.0, 0.0, 0.1, 0.1))
    manifest = json.loads((folder / "dataset.json").read_text(encoding="utf-8"))
    manifest["id"] = DS_ID  # its own id: /demo/setup regenerates the shared demo dataset
    (folder / "dataset.json").write_text(json.dumps(manifest), encoding="utf-8")
    folder.rename(seed / "datasets" / DS_ID)
    (seed / "area.json").write_text(json.dumps({
        "area_id": AREA_ID,
        "name": "[DEMO] אזור קבוע לבדיקה",
        "source_crs": "EPSG:4326",
        "boundary_wkt": "LINESTRING(0.03 0.03, 0.07 0.03, 0.07 0.07, 0.03 0.07, 0.03 0.03)",
        "dataset_id": DS_ID,
    }), encoding="utf-8")
    monkeypatch.setenv("TA_SEED_DIR", str(seed))
    get_settings.cache_clear()
    return seed


def _start():
    from app.main import create_app

    return TestClient(create_app())


def _areas(c):
    return c.get("/api/v1/simulation-areas").json()


def _admin(c, setup: bool):
    r = c.post(f"/api/v1/admin/auth/{'setup' if setup else 'login'}", json={"password": "test-pass"})
    c.headers[H] = r.json()["token"]


def test_created_on_start_active_with_its_terrain(seeded, data_dir):
    with _start() as c:
        areas = _areas(c)
        assert [a["id"] for a in areas] == [AREA_ID]
        a = areas[0]
        assert a["is_fixed"] and a["is_active"] and a["validation_status"] == "VALID"
        assert a["dataset_id"] == DS_ID
        assert a["original_geometry_type"] == "LineString" and a["area_m2"] > 0
        # the dataset was copied from the seed into the data folder
        assert (data_dir / "datasets" / DS_ID / "dataset.json").exists()
        feats = c.get(f"/api/v1/simulation-areas/{AREA_ID}/features").json()
        assert [f["role"] for f in feats] == ["simulation_boundary"]


def _without_lock(monkeypatch, seed, data_dir):
    """Run with the seed switched off (an older installation / an older backup), then switch it back on."""
    from app.config import get_settings

    monkeypatch.setenv("TA_SEED_DIR", str(data_dir / "no-seed"))
    get_settings.cache_clear()

    def back_on():
        monkeypatch.setenv("TA_SEED_DIR", str(seed))
        get_settings.cache_clear()

    return back_on


def test_active_again_after_restart_and_never_duplicated(seeded, data_dir, monkeypatch):
    with _start() as c:
        _admin(c, setup=True)
    back_on = _without_lock(monkeypatch, seeded, data_dir)
    with _start() as c:
        _admin(c, setup=False)
        demo = c.post("/api/v1/demo/setup").json()["simulation_area"]  # an older area, active
        assert demo["is_active"]
    back_on()
    with _start() as c:
        areas = {a["id"]: a for a in _areas(c)}
        assert areas[AREA_ID]["is_active"] and not areas[demo["id"]]["is_active"]
        assert sum(a["is_fixed"] for a in areas.values()) == 1


def test_no_new_or_other_area_and_fixed_boundary_is_immutable(seeded, data_dir, monkeypatch, fixture_xlsx):
    with _start() as c:
        _admin(c, setup=True)
    back_on = _without_lock(monkeypatch, seeded, data_dir)
    with _start() as c:
        _admin(c, setup=False)
        other = c.post("/api/v1/demo/setup").json()["simulation_area"]
    back_on()
    with _start() as c:
        _admin(c, setup=False)
        locked = lambda r: r.status_code == 409 and r.json()["error"]["code"] == "areas_locked"  # noqa: E731
        assert locked(c.post("/api/v1/demo/setup"))
        assert locked(c.post(f"/api/v1/simulation-areas/{other['id']}/activate"))
        assert c.post(f"/api/v1/simulation-areas/{AREA_ID}/activate").status_code == 200
        # Excel import always creates an area: refused at commit
        with open(fixture_xlsx, "rb") as fh:
            token = c.post("/api/v1/imports/upload", files={"file": ("f.xlsx", fh)}).json()["token"]
        r = c.post("/api/v1/imports/commit", json={"token": token, "source_crs": "EPSG:4326", "crs_confirmed": True})
        assert locked(r)
        # the fixed area's boundary: no geometry change, no delete, no second boundary
        b = next(f for f in c.get(f"/api/v1/simulation-areas/{AREA_ID}/features").json() if f["role"] == "simulation_boundary")
        wkt = "POLYGON((0.03 0.03, 0.06 0.03, 0.06 0.06, 0.03 0.06, 0.03 0.03))"
        assert locked(c.patch(f"/api/v1/features/{b['id']}", json={"wkt": wkt}))
        assert locked(c.delete(f"/api/v1/features/{b['id']}"))
        assert locked(c.post("/api/v1/features", json={"role": "simulation_boundary", "simulation_area_id": AREA_ID,
                                                       "label": "x", "wkt": wkt, "source_crs": "EPSG:4326"}))
        # objects inside the area are still drawn and edited normally
        r = c.post("/api/v1/features", json={"role": "annotation", "simulation_area_id": AREA_ID, "label": "נקודה",
                                             "wkt": "POINT(0.05 0.05)", "source_crs": "EPSG:4326"})
        assert r.status_code == 201, r.text
        assert [a["id"] for a in _areas(c) if a["is_active"]] == [AREA_ID]


def test_cannot_be_deleted(seeded):
    with _start() as c:
        _admin(c, setup=True)
        r = c.delete(f"/api/v1/admin/areas/{AREA_ID}")
        assert r.status_code == 409 and r.json()["error"]["code"] == "fixed_area"
        r = c.delete(f"/api/v1/admin/datasets/{DS_ID}")
        assert r.status_code == 409 and r.json()["error"]["code"] == "fixed_dataset"
        assert [a["id"] for a in _areas(c)] == [AREA_ID]


def test_restore_keeps_it_active_and_recreates_it_when_missing(seeded, data_dir, monkeypatch):
    with _start() as c:
        _admin(c, setup=True)
    back_on = _without_lock(monkeypatch, seeded, data_dir)
    with _start() as c:
        _admin(c, setup=False)
        c.post("/api/v1/demo/setup")  # another area becomes active
        b = c.post("/api/v1/admin/backups", json={}).json()
    back_on()
    with _start() as c:
        _admin(c, setup=False)
        r = c.post(f"/api/v1/admin/backups/{b['name']}/restore")
        assert r.status_code == 200
        assert next(a for a in _areas(c) if a["id"] == AREA_ID)["is_active"]

    # a database without the area (e.g. an old backup): it is recreated on the next start
    from app.database.session import database

    database()["geo_features"].delete_many({"simulation_area_id": AREA_ID})
    database()["simulation_areas"].delete_many({"_id": AREA_ID})
    with _start() as c:
        a = next(a for a in _areas(c) if a["id"] == AREA_ID)
        assert a["is_active"] and a["dataset_id"] == DS_ID


def test_invalid_seed_boundary_is_not_repaired(seeded):
    spec = json.loads((seeded / "area.json").read_text(encoding="utf-8"))
    spec["boundary_wkt"] = "LINESTRING(0.03 0.03, 0.07 0.03, 0.07 0.07)"  # not closed
    (seeded / "area.json").write_text(json.dumps(spec), encoding="utf-8")
    with _start() as c:
        assert c.get("/api/v1/health").status_code == 200
        assert _areas(c) == []


def test_no_seed_no_fixed_area(client):
    assert _areas(client) == []


def test_lost_boundary_restored_on_start_and_objects_reclassified(seeded, data_dir):
    """A boundary lost before the area was locked comes back from the seed; objects stop reading "ללא תיחום"."""
    from sqlalchemy import delete

    from app.database.session import get_session_factory
    from app.models import orm

    with _start() as c:
        r = c.post("/api/v1/features", json={"wkt": "POINT(0.05 0.05)", "source_crs": "EPSG:4326",
                                             "label": "נקודה", "role": "annotation", "simulation_area_id": AREA_ID})
        assert r.status_code in (200, 201), r.text
        assert r.json()["containment"] == "INSIDE"
    with get_session_factory()() as s:
        s.execute(delete(orm.GeoFeature).where(orm.GeoFeature.role == "simulation_boundary"))
        s.execute(orm.GeoFeature.__table__.update().values(containment="UNKNOWN"))
        s.commit()
    with _start() as c:
        feats = c.get(f"/api/v1/simulation-areas/{AREA_ID}/features").json()
        assert sorted(f["role"] for f in feats) == ["annotation", "simulation_boundary"]
        assert next(f for f in feats if f["role"] == "annotation")["containment"] == "INSIDE"


def test_newer_seed_data_replaces_the_installed_copy(seeded, data_dir):
    """A program update that ships the area's data re-packed (new version) replaces the copy in the data folder."""
    with _start() as c:
        old = _areas(c)[0]["dataset_version"]
    m_path = seeded / "datasets" / DS_ID / "dataset.json"
    m = json.loads(m_path.read_text(encoding="utf-8"))
    m["version"] = f"{m['version']}+cog1"
    m_path.write_text(json.dumps(m), encoding="utf-8")
    stale = data_dir / "tiles" / DS_ID / "old" / "x.bin"
    stale.parent.mkdir(parents=True)
    stale.write_bytes(b"x")
    with _start() as c:
        a = _areas(c)[0]
        assert a["dataset_version"] == f"{old}+cog1" != old
        assert c.get(f"/api/v1/datasets/{DS_ID}").json()["version"] == a["dataset_version"]
    installed = json.loads((data_dir / "datasets" / DS_ID / "dataset.json").read_text(encoding="utf-8"))
    assert installed["version"] == f"{old}+cog1" and not stale.exists()


def test_a_new_seed_boundary_replaces_the_installed_one(seeded, data_dir):
    """The program may ship the fixed area larger: the installed boundary follows; objects keep their coordinates."""
    with _start() as c:
        _admin(c, setup=True)
        p = c.post("/api/v1/features", json={"wkt": "POINT(0.08 0.05)", "source_crs": "EPSG:4326", "label": "מחוץ",
                                             "role": "annotation", "simulation_area_id": AREA_ID}).json()
        assert p["containment"] == "OUTSIDE"
    spec = json.loads((seeded / "area.json").read_text(encoding="utf-8"))
    spec["boundary_wkt"] = "LINESTRING(0.02 0.02, 0.09 0.02, 0.09 0.08, 0.02 0.08, 0.02 0.02)"
    (seeded / "area.json").write_text(json.dumps(spec), encoding="utf-8")
    with _start() as c:
        a = _areas(c)[0]
        assert a["bbox"] == [0.02, 0.02, 0.09, 0.08]
        feats = {f["id"]: f for f in c.get(f"/api/v1/simulation-areas/{AREA_ID}/features").json()}
        assert feats[p["id"]]["containment"] == "INSIDE" and feats[p["id"]]["geometry_wkt"] == p["geometry_wkt"]
        assert sum(f["role"] == "simulation_boundary" for f in feats.values()) == 1
