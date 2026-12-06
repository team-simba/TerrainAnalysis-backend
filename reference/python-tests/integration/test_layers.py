"""Layers: named groups of objects per area; membership via properties.layer_id."""

from __future__ import annotations

import pytest


@pytest.fixture()
def area_id(client):
    return client.post("/api/v1/demo/setup").json()["simulation_area"]["id"]


def _feature(client, area_id, **props):
    r = client.post("/api/v1/features", json={"role": "annotation", "label": "נ", "wkt": "POINT (0.03 0.03)",
                                              "simulation_area_id": area_id, "properties": props})
    return r


def test_layer_crud_and_membership(client, area_id):
    base = f"/api/v1/simulation-areas/{area_id}/layers"
    first = client.get(base).json()
    assert [x["name"] for x in first] == ["שכבה 1"]  # every area starts with a default layer
    assert first[0]["style"]["color"] and first[0]["style"]["fill"]
    a = client.post(base, json={"name": "דרכים"}).json()
    b = client.post(base, json={"name": "מים"}).json()
    assert [x["name"] for x in client.get(base).json()] == ["שכבה 1", "דרכים", "מים"]
    # each new layer gets its own look; any of it can be changed
    styles = [x["style"] for x in client.get(base).json()]
    assert len({(st["color"], st["fill"]) for st in styles}) == 3
    custom = {"color": "#ff0000", "fill": "cross", "opacity": 0.6, "line": "dashed", "width": 4}
    assert client.patch(f"/api/v1/layers/{a['id']}", json={"style": custom}).json()["style"] == custom
    bad = {**custom, "fill": "stars"}
    assert client.patch(f"/api/v1/layers/{a['id']}", json={"style": bad}).status_code == 422
    assert client.post(base, json={"name": "מים"}).status_code == 409  # unique per area
    assert client.patch(f"/api/v1/layers/{b['id']}", json={"name": "מקורות מים"}).json()["name"] == "מקורות מים"

    f = _feature(client, area_id, layer_id=a["id"]).json()
    assert f["properties"]["layer_id"] == a["id"]
    moved = client.patch(f"/api/v1/features/{f['id']}", json={"properties": {"layer_id": b["id"]}}).json()
    assert moved["properties"]["layer_id"] == b["id"]
    assert _feature(client, area_id, layer_id="nope").status_code == 422

    assert client.delete(f"/api/v1/layers/{b['id']}").status_code == 204
    # deleting a layer moves its objects to another layer (default: the first one) – never "no layer"
    again = client.get(f"/api/v1/features/{f['id']}").json()
    assert again["properties"]["layer_id"] == first[0]["id"]
    assert [x["name"] for x in client.get(base).json()] == ["שכבה 1", "דרכים"]
    g = _feature(client, area_id, layer_id=first[0]["id"]).json()
    assert client.delete(f"/api/v1/layers/{first[0]['id']}?move_to=nope").status_code == 422
    assert client.delete(f"/api/v1/layers/{first[0]['id']}?move_to={a['id']}").status_code == 204
    assert client.get(f"/api/v1/features/{g['id']}").json()["properties"]["layer_id"] == a["id"]


def test_layer_of_another_area_is_refused(client, area_id):
    other = client.post("/api/v1/demo/setup").json()["simulation_area"]["id"]
    foreign = client.post(f"/api/v1/simulation-areas/{other}/layers", json={"name": "x"}).json()
    assert _feature(client, area_id, layer_id=foreign["id"]).status_code == 422


def test_undo_of_delete_survives_a_deleted_layer(client, area_id):
    client.get(f"/api/v1/simulation-areas/{area_id}/layers")  # "שכבה 1" exists, so "זמני" is not the last layer
    layer = client.post(f"/api/v1/simulation-areas/{area_id}/layers", json={"name": "זמני"}).json()
    f = _feature(client, area_id, layer_id=layer["id"]).json()
    client.delete(f"/api/v1/features/{f['id']}")
    client.delete(f"/api/v1/layers/{layer['id']}")
    r = client.post("/api/v1/features", json={
        "id": f["id"], "role": "annotation", "label": f["label"], "wkt": f["geometry_wkt"],
        "simulation_area_id": area_id, "properties": f["properties"],
        "restore": {"original_wkt": f["original_wkt"], "source_crs": "EPSG:4326", "import_batch_id": None,
                    "source_sheet": None, "source_row": None}})
    assert r.status_code == 201, r.text
    assert "layer_id" not in r.json()["properties"]


def test_the_last_layer_cannot_be_deleted(client, area_id):
    base = f"/api/v1/simulation-areas/{area_id}/layers"
    only = client.get(base).json()
    assert len(only) == 1
    r = client.delete(f"/api/v1/layers/{only[0]['id']}")
    assert r.status_code == 409 and r.json()["error"]["code"] == "last_layer"
    extra = client.post(base, json={"name": "נוספת"}).json()
    assert client.delete(f"/api/v1/layers/{only[0]['id']}").status_code == 204  # fine while another layer exists
    assert client.delete(f"/api/v1/layers/{extra['id']}").status_code == 409  # now it is the last one
