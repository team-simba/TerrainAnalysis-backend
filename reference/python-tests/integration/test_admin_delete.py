"""Instructor deletions of areas and maps: complete, protected, and recoverable."""

from __future__ import annotations

H = "X-Admin-Token"


def _area_with_submission(client):
    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    ex = client.get("/api/v1/exercises", params={"simulation_area_id": area["id"]}).json()[0]
    at = client.post("/api/v1/attempts", json={"exercise_id": ex["id"], "participant_name": "נ"}).json()
    client.post(f"/api/v1/attempts/{at['id']}/submit", json={"allow_unconfirmed": True})
    return area, ex, at


def test_delete_area_removes_everything_and_is_recoverable(client):
    area, ex, at = _area_with_submission(client)
    other = client.post("/api/v1/demo/setup").json()["simulation_area"]
    imp = client.get(f"/api/v1/admin/areas/{area['id']}/impact").json()
    assert imp["features"] > 0 and imp["exercises"] == 1 and imp["attempts"] == 1

    token = client.headers.pop(H)
    assert client.delete(f"/api/v1/admin/areas/{area['id']}").status_code == 401
    client.headers[H] = token

    r = client.delete(f"/api/v1/admin/areas/{area['id']}")
    assert r.status_code == 200, r.text
    assert "before-delete-area" in r.json()["safety_backup"]
    ids = [a["id"] for a in client.get("/api/v1/simulation-areas").json()]
    assert area["id"] not in ids and other["id"] in ids
    assert client.get(f"/api/v1/exercises/{ex['id']}").status_code == 404
    assert client.get(f"/api/v1/attempts/{at['id']}").status_code == 404
    assert client.get("/api/v1/features", params={"simulation_area_id": area["id"]}).json() == []
    # the other area is untouched
    assert client.get(f"/api/v1/simulation-areas/{other['id']}/features").json()

    # recoverable from the automatic safety backup
    client.post(f"/api/v1/admin/backups/{r.json()['safety_backup']}/restore")
    assert area["id"] in [a["id"] for a in client.get("/api/v1/simulation-areas").json()]
    assert client.get(f"/api/v1/attempts/{at['id']}").status_code == 200
    assert client.delete("/api/v1/admin/areas/nope").status_code == 404


def test_delete_dataset_moves_files_and_unlinks_areas(client, data_dir):
    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    ds_id = area["dataset_id"]
    assert ds_id
    imp = client.get(f"/api/v1/admin/datasets/{ds_id}/impact").json()
    assert area["name"] in imp["areas"] and imp["folder"]
    r = client.delete(f"/api/v1/admin/datasets/{ds_id}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["files_moved_to"].startswith("_deleted")
    assert ds_id not in [d["id"] for d in client.get("/api/v1/datasets").json()]
    a2 = next(a for a in client.get("/api/v1/simulation-areas").json() if a["id"] == area["id"])
    assert a2["dataset_id"] is None
    # a rescan does not resurrect the deleted map from the _deleted folder
    client.post("/api/v1/datasets/scan")
    assert ds_id not in [d["id"] for d in client.get("/api/v1/datasets").json()]
