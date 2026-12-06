"""Backup and restore of the MongoDB data (gzip JSON files in <data>/backups)."""

from __future__ import annotations


def test_backup_and_restore_round_trip(client):
    assert client.post("/api/v1/demo/setup").status_code == 200
    before = client.get("/api/v1/simulation-areas").json()
    b = client.post("/api/v1/admin/backups", json={"label": "Test 1"}).json()
    assert b["name"].startswith("terrain-") and b["name"].endswith("-test1.json.gz")
    assert b["schema_revision"] == str(_schema()) and len(b["sha256"]) == 64
    # change data after the backup
    assert client.post("/api/v1/demo/setup").status_code == 200
    assert len(client.get("/api/v1/simulation-areas").json()) == len(before) + 1
    r = client.post(f"/api/v1/admin/backups/{b['name']}/restore").json()
    assert r["restored"] == b["name"] and "before-restore" in r["safety_backup"]
    after = client.get("/api/v1/simulation-areas").json()
    assert [a["id"] for a in after] == [a["id"] for a in before]
    names = [x["name"] for x in client.get("/api/v1/admin/backups").json()]
    assert b["name"] in names and r["safety_backup"] in names


def test_restore_rejects_paths_and_garbage(client, data_dir):
    assert client.post("/api/v1/admin/backups/..%5C..%5Cetc/restore").status_code in (404, 422)
    assert client.post("/api/v1/admin/backups/terrain-20260101-000000.json.gz/restore").status_code == 404
    from app.config import get_settings

    d = get_settings().backups_dir
    d.mkdir(parents=True, exist_ok=True)
    (d / "terrain-20260101-000000.json.gz").write_bytes(b"not a backup")
    r = client.post("/api/v1/admin/backups/terrain-20260101-000000.json.gz/restore")
    assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_backup"
    assert client.get("/api/v1/health").status_code == 200  # live database untouched


def _schema() -> int:
    from app.database.migrate import SCHEMA_VERSION

    return SCHEMA_VERSION


def test_restore_replaces_every_collection(client):
    """Objects created after the backup are gone after restoring it; objects deleted after it are back."""
    assert client.post("/api/v1/demo/setup").status_code == 200
    area = next(a for a in client.get("/api/v1/simulation-areas").json() if a["is_active"])
    feats = client.get(f"/api/v1/simulation-areas/{area['id']}/features").json()
    b = client.post("/api/v1/admin/backups", json={}).json()
    gone = feats[0]["id"]
    assert client.delete(f"/api/v1/features/{gone}").status_code == 204
    new = client.post("/api/v1/features", json={"wkt": "POINT(0.05 0.05)", "source_crs": "EPSG:4326", "label": "חדש",
                                               "role": "annotation", "simulation_area_id": area["id"]}).json()
    assert client.post(f"/api/v1/admin/backups/{b['name']}/restore").status_code == 200
    ids = {f["id"] for f in client.get(f"/api/v1/simulation-areas/{area['id']}/features").json()}
    assert gone in ids and new["id"] not in ids and ids == {f["id"] for f in feats}
