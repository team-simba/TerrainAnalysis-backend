"""Everything is editable and deletable – imported objects and the simulation boundary included."""

from __future__ import annotations

from test_import_api import opts, upload


def _area(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    return client.post("/api/v1/imports/commit", json=opts(up["token"])).json()["simulation_area"]


def _features(client, area_id):
    return client.get(f"/api/v1/simulation-areas/{area_id}/features").json()


def _ring(x0, y0, x1, y1):
    return f"POLYGON(({x0} {y0}, {x1} {y0}, {x1} {y1}, {x0} {y1}, {x0} {y0}))"


def test_imported_feature_edit_keeps_provenance(client, fixture_xlsx):
    area = _area(client, fixture_xlsx)
    ref = next(f for f in _features(client, area["id"]) if f["role"] == "reference" and f["geometry_type"] == "Point")
    r = client.patch(f"/api/v1/features/{ref['id']}", json={"wkt": "POINT(0.04 0.03)", "label": "שונה"})
    assert r.status_code == 200, r.text
    f = r.json()
    assert f["label"] == "שונה" and f["geometry_geojson"]["coordinates"] == [0.04, 0.03]
    assert f["source_row"] == ref["source_row"] and f["import_batch_id"] == ref["import_batch_id"]
    assert f["properties"]["edited_after_import"] is True
    assert f["properties"]["imported_wkt"] == ref["original_wkt"]
    assert f["properties"]["imported_label"] == ref["label"]


def test_imported_feature_delete_and_restore(client, fixture_xlsx):
    area = _area(client, fixture_xlsx)
    feats = _features(client, area["id"])
    ref = next(f for f in feats if f["role"] == "reference" and f["validity"] == "VALID")
    assert client.delete(f"/api/v1/features/{ref['id']}").status_code == 204
    r = client.post("/api/v1/features", json={
        "id": ref["id"], "role": "reference", "label": ref["label"], "wkt": ref["geometry_wkt"],
        "simulation_area_id": area["id"],
        "restore": {"original_wkt": ref["original_wkt"], "source_crs": ref["source_crs"],
                    "import_batch_id": ref["import_batch_id"], "source_sheet": ref["source_sheet"],
                    "source_row": ref["source_row"]}})
    assert r.status_code == 201, r.text
    back = r.json()
    for k in ("id", "original_wkt", "source_row", "source_sheet", "import_batch_id", "containment"):
        assert back[k] == ref[k], k

    # an imported INVALID row can be deleted too, and restored as it was (no geometry, flagged)
    bad = next(f for f in feats if f["validity"] == "INVALID")
    assert client.delete(f"/api/v1/features/{bad['id']}").status_code == 204
    r = client.post("/api/v1/features", json={
        "id": bad["id"], "role": bad["role"], "label": bad["label"], "wkt": "", "simulation_area_id": area["id"],
        "restore": {"original_wkt": bad["original_wkt"], "source_row": bad["source_row"],
                    "source_sheet": bad["source_sheet"], "import_batch_id": bad["import_batch_id"],
                    "validation_messages": bad["validation_messages"]}})
    assert r.status_code == 201, r.text
    assert r.json()["validity"] == "INVALID" and r.json()["geometry_wkt"] is None
    assert r.json()["original_wkt"] == bad["original_wkt"]


def test_boundary_edit_updates_area_and_containment(client, fixture_xlsx):
    area = _area(client, fixture_xlsx)
    bnd = next(f for f in _features(client, area["id"]) if f["role"] == "simulation_boundary")
    x0, y0, x1, y1 = area["bbox"]
    mx = (x0 + x1) / 2
    # shrink to the western half: objects in the east become OUTSIDE
    r = client.patch(f"/api/v1/features/{bnd['id']}", json={"wkt": _ring(x0, y0, mx, y1)})
    assert r.status_code == 200, r.text
    a2 = next(a for a in client.get("/api/v1/simulation-areas").json() if a["id"] == area["id"])
    assert abs(a2["bbox"][2] - mx) < 1e-9 and a2["area_m2"] < area["area_m2"]
    after = {f["id"]: f for f in _features(client, area["id"])}
    east = client.post("/api/v1/features", json={"role": "annotation", "label": "מזרח",
                                                 "wkt": f"POINT({(mx + x1) / 2} {(y0 + y1) / 2})",
                                                 "simulation_area_id": area["id"]}).json()
    assert east["containment"] == "OUTSIDE"
    assert any(f["containment"] != "INSIDE" for f in after.values() if f["role"] == "reference" and f["geometry_wkt"])

    # invalid boundaries are refused, never repaired; the area is unchanged
    for wkt in ("LINESTRING(0.01 0.01, 0.05 0.01, 0.05 0.05)", "POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))"):
        assert client.patch(f"/api/v1/features/{bnd['id']}", json={"wkt": wkt}).status_code == 422
    a3 = next(a for a in client.get("/api/v1/simulation-areas").json() if a["id"] == area["id"])
    assert a3["bbox"] == a2["bbox"]


def test_boundary_delete_and_recreate(client, fixture_xlsx):
    area = _area(client, fixture_xlsx)
    bnd = next(f for f in _features(client, area["id"]) if f["role"] == "simulation_boundary")
    assert client.delete(f"/api/v1/features/{bnd['id']}").status_code == 204
    feats = _features(client, area["id"])
    assert all(f["role"] != "simulation_boundary" for f in feats)
    assert {f["containment"] for f in feats} == {"UNKNOWN"}
    assert any(a["id"] == area["id"] for a in client.get("/api/v1/simulation-areas").json())  # area kept
    p = client.post("/api/v1/features", json={"role": "annotation", "label": "n", "wkt": "POINT(0.03 0.03)",
                                              "simulation_area_id": area["id"]}).json()
    assert p["containment"] == "UNKNOWN"

    # undo: the boundary comes back with the same id and containment is restored
    r = client.post("/api/v1/features", json={
        "id": bnd["id"], "role": "simulation_boundary", "label": bnd["label"], "wkt": bnd["geometry_wkt"],
        "simulation_area_id": area["id"], "restore": {"original_wkt": bnd["original_wkt"]}})
    assert r.status_code == 201, r.text
    assert r.json()["original_wkt"] == bnd["original_wkt"]
    again = {f["id"]: f for f in _features(client, area["id"])}
    assert again[p["id"]]["containment"] == "INSIDE"
    # only one boundary per area
    dup = client.post("/api/v1/features", json={"role": "simulation_boundary", "label": "x",
                                                "wkt": bnd["geometry_wkt"], "simulation_area_id": area["id"]})
    assert dup.status_code == 409
