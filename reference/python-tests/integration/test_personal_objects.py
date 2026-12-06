"""Personal objects (D-069): drawings and layers belong to the device that made them; shared data stays shared."""

from __future__ import annotations

import pytest

PHONE = {"X-TA-Client": "phone-0000-1111"}
LAPTOP = {"X-TA-Client": "laptop-2222-3333"}
POINT = "POINT (0.03 0.03)"
LINE = "LINESTRING (0.02 0.02, 0.04 0.02)"


@pytest.fixture()
def area_id(client):
    return client.post("/api/v1/demo/setup").json()["simulation_area"]["id"]


def _draw(client, area_id, headers, wkt=POINT, **props):
    return client.post("/api/v1/features", headers=headers, json={
        "role": "annotation", "label": "שלי", "wkt": wkt, "simulation_area_id": area_id, "properties": props})


def _ids(client, area_id, headers):
    return {f["id"] for f in client.get(f"/api/v1/simulation-areas/{area_id}/features", headers=headers).json()}


def test_drawings_are_per_device(client, area_id):
    shared_before = _ids(client, area_id, PHONE)  # imported DEMO objects + boundary: seen by everyone
    assert shared_before == _ids(client, area_id, LAPTOP)
    mine = _draw(client, area_id, LAPTOP).json()
    assert mine["id"] in _ids(client, area_id, LAPTOP)
    assert mine["id"] not in _ids(client, area_id, PHONE)  # first visit from the phone: nothing of the laptop's
    assert all(f["id"] != mine["id"] for f in client.get("/api/v1/features", headers=PHONE).json())
    # another device can neither read, change nor delete it
    assert client.get(f"/api/v1/features/{mine['id']}", headers=PHONE).status_code == 404
    assert client.patch(f"/api/v1/features/{mine['id']}", headers=PHONE, json={"label": "x"}).status_code == 404
    assert client.delete(f"/api/v1/features/{mine['id']}", headers=PHONE).status_code == 404
    assert client.patch(f"/api/v1/features/{mine['id']}", headers=LAPTOP, json={"label": "x"}).status_code == 200
    # a line point cannot be hung on another device's line
    line = _draw(client, area_id, LAPTOP, wkt=LINE).json()
    r = client.post("/api/v1/features", headers=PHONE, json={
        "role": "annotation", "label": "נק", "wkt": "POINT (0.03 0.02)", "simulation_area_id": area_id,
        "parent_feature_id": line["id"], "snap_to_parent": True, "properties": {"kind": "line_point"}})
    assert r.status_code == 404
    assert client.delete(f"/api/v1/features/{mine['id']}", headers=LAPTOP).status_code == 204


def test_exam_material_stays_shared(client, area_id):
    q = client.post("/api/v1/features", headers=LAPTOP, json={
        "role": "reference", "label": "שאלה", "wkt": POINT, "simulation_area_id": area_id,
        "properties": {"question_object": True}}).json()
    sketch = _draw(client, area_id, LAPTOP, admin_sketch="object").json()
    assert {q["id"], sketch["id"]} <= _ids(client, area_id, PHONE)


def test_layers_are_per_device(client, area_id):
    base = f"/api/v1/simulation-areas/{area_id}/layers"
    laptop = client.get(base, headers=LAPTOP).json()
    assert [x["name"] for x in laptop] == ["שכבה 1"] and not laptop[0]["shared"]
    roads = client.post(base, headers=LAPTOP, json={"name": "דרכים"}).json()
    phone = client.get(base, headers=PHONE).json()
    assert [x["name"] for x in phone] == ["שכבה 1"]  # its own default layer, none of the laptop's
    assert phone[0]["id"] != laptop[0]["id"]
    assert client.post(base, headers=PHONE, json={"name": "דרכים"}).status_code == 201  # names are per device
    assert client.patch(f"/api/v1/layers/{roads['id']}", headers=PHONE, json={"name": "x"}).status_code == 404
    assert client.delete(f"/api/v1/layers/{roads['id']}", headers=PHONE).status_code == 404
    # a drawing may only go to a layer this device sees
    assert _draw(client, area_id, PHONE, layer_id=roads["id"]).status_code == 422
    assert _draw(client, area_id, LAPTOP, layer_id=roads["id"]).status_code == 201


def test_shared_instructor_layers(client, area_id):
    base = f"/api/v1/simulation-areas/{area_id}/layers"
    exam_layer = client.post(f"{base}?scope=shared", headers=LAPTOP, json={"name": "מבחן"}).json()
    assert exam_layer["shared"]
    token = client.headers.pop("X-Admin-Token")  # a trainee: reads shared layers, cannot change them
    try:
        assert exam_layer["id"] in {x["id"] for x in client.get(f"{base}?scope=shared", headers=PHONE).json()}
        assert exam_layer["id"] not in {x["id"] for x in client.get(base, headers=PHONE).json()}
        assert client.post(f"{base}?scope=shared", headers=PHONE, json={"name": "y"}).status_code == 401
        assert client.patch(f"/api/v1/layers/{exam_layer['id']}", headers=PHONE, json={"name": "y"}).status_code == 401
    finally:
        client.headers["X-Admin-Token"] = token


def test_invalid_device_id_rejected(client, area_id):
    assert _draw(client, area_id, {"X-TA-Client": "bad id!"}).status_code == 400


def test_upgrade_removes_old_shared_drawings(client, area_id):
    """Data from before D-069: drawings and layers without an owner are removed; exam layers become shared."""
    from app.database.migrate import personal_objects_per_device
    from app.database.session import database

    db = database()
    q = client.post("/api/v1/features", json={
        "role": "reference", "label": "שאלה", "wkt": POINT, "simulation_area_id": area_id,
        "properties": {"question_object": True}}).json()
    old = _draw(client, area_id, {}).json()
    db["geo_features"].update_many({"_id": old["id"]}, {"$unset": {"owner_id": ""}})
    db["layers"].insert_many([
        {"_id": "old-exam-layer", "simulation_area_id": area_id, "name": "מבחן", "position": 0},
        {"_id": "old-own-layer", "simulation_area_id": area_id, "name": "שלי", "position": 1},
    ])
    db["geo_features"].update_one({"_id": q["id"]}, {"$set": {"properties.layer_id": "old-exam-layer"}})
    imported = [f["id"] for f in client.get(f"/api/v1/simulation-areas/{area_id}/features").json()
                if f["import_batch_id"]]
    assert imported

    out = personal_objects_per_device(db, backup=False)
    assert out["features"] == 1 and out["shared_layers"] == 1
    assert db["geo_features"].find_one({"_id": old["id"]}) is None
    assert db["geo_features"].find_one({"_id": q["id"]}) is not None
    assert all(db["geo_features"].find_one({"_id": i}) for i in imported)  # imported data untouched
    assert db["layers"].find_one({"_id": "old-exam-layer"})["owner_id"] == "shared"
    assert db["layers"].find_one({"_id": "old-own-layer"}) is None
    assert personal_objects_per_device(db, backup=False) == {"features": 0, "layers": 0, "shared_layers": 0}
