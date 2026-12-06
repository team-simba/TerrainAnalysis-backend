"""M5 backend contract: user geometry CRUD, precision, line points, stable ids."""

from __future__ import annotations

import pytest
from pyproj import Geod

from app.services.imports.fixtures import build_fixture_workbook

GEOD = Geod(ellps="WGS84")
LINE = "LINESTRING(0.020000 0.020000, 0.030000 0.020000, 0.030000 0.030000)"


@pytest.fixture()
def area_id(client, tmp_path):
    path = build_fixture_workbook(tmp_path / "f.xlsx")
    with path.open("rb") as f:
        token = client.post("/api/v1/imports/upload", files={"file": ("f.xlsx", f)}).json()["token"]
    r = client.post("/api/v1/imports/commit", json={"token": token, "source_crs": "EPSG:4326", "crs_confirmed": True})
    return r.json()["simulation_area"]["id"]


def create(client, **kw):
    body = {"role": "annotation", "label": "x", **kw}
    return client.post("/api/v1/features", json=body)


def test_coordinate_precision_round_trip(client, area_id):
    coords = [(0.0212345678901234, 0.0298765432109876), (0.0333333333333333, 0.0411111111111111),
              (0.0456789012345678, 0.0222222222222222)]
    wkt = "LINESTRING(" + ", ".join(f"{x!r} {y!r}" for x, y in coords) + ")"
    f = create(client, wkt=wkt, simulation_area_id=area_id).json()
    assert [tuple(c) for c in f["geometry_geojson"]["coordinates"]] == coords
    again = client.get(f"/api/v1/features/{f['id']}").json()
    assert [tuple(c) for c in again["geometry_geojson"]["coordinates"]] == coords
    assert again["original_wkt"] == wkt


def test_self_intersecting_polygon_saved_as_drawn(client, area_id):
    wkt = "POLYGON((0.02 0.02, 0.03 0.03, 0.03 0.02, 0.02 0.03, 0.02 0.02))"
    r = create(client, wkt=wkt, simulation_area_id=area_id)
    assert r.status_code == 201, r.text
    f = r.json()
    assert f["validity"] == "VALID" and f["original_wkt"] == wkt
    assert "self_intersecting_polygon" in {i["code"] for i in f["validation_messages"]}
    assert f["containment"] == "INSIDE"


def test_client_supplied_id_for_restore(client, area_id):
    fid = "a" * 32
    assert create(client, id=fid, wkt="POINT(0.03 0.03)").status_code == 201
    assert create(client, id=fid, wkt="POINT(0.03 0.03)").status_code == 409
    assert client.delete(f"/api/v1/features/{fid}").status_code == 204
    assert create(client, id=fid, wkt="POINT(0.03 0.03)").status_code == 201  # redo/undo restore


def test_line_point_snapping_and_along_distance(client, area_id):
    line = create(client, wkt=LINE, simulation_area_id=area_id).json()
    # ~5.5 m north of the first segment, at lon 0.025
    r = create(client, wkt="POINT(0.025 0.02005)", parent_feature_id=line["id"], snap_to_parent=True,
               simulation_area_id=area_id)
    assert r.status_code == 201, r.text
    p = r.json()
    lon, lat = p["geometry_geojson"]["coordinates"]
    assert lon == pytest.approx(0.025, abs=1e-9)
    assert lat == pytest.approx(0.02, abs=1e-9)
    _, _, expected_offset = GEOD.inv(0.025, 0.02005, 0.025, 0.02)
    assert p["properties"]["snap_offset_m"] == pytest.approx(expected_offset, rel=1e-3)
    _, _, along = GEOD.inv(0.02, 0.02, 0.025, 0.02)
    assert p["properties"]["distance_along_m"] == pytest.approx(along, rel=1e-6)
    assert p["properties"]["kind"] == "line_point" and p["properties"]["sequence"] == 1
    assert p["parent_feature_id"] == line["id"]

    # second point on the second segment → sequence 2, along = seg1 + part of seg2
    p2 = create(client, wkt="POINT(0.03 0.025)", parent_feature_id=line["id"], snap_to_parent=True).json()
    _, _, seg1 = GEOD.inv(0.02, 0.02, 0.03, 0.02)
    _, _, part = GEOD.inv(0.03, 0.02, 0.03, 0.025)
    assert p2["properties"]["sequence"] == 2
    assert p2["properties"]["distance_along_m"] == pytest.approx(seg1 + part, rel=1e-6)

    kids = client.get("/api/v1/features", params={"parent_feature_id": line["id"]}).json()
    assert {k["id"] for k in kids} == {p["id"], p2["id"]}


def test_line_point_too_far_and_bad_parent(client, area_id):
    line = create(client, wkt=LINE).json()
    r = create(client, wkt="POINT(0.025 0.025)", parent_feature_id=line["id"], snap_to_parent=True)
    assert r.status_code == 422 and r.json()["error"]["code"] == "too_far_from_line"
    poly = create(client, wkt="POLYGON((0.02 0.02, 0.03 0.02, 0.03 0.03, 0.02 0.02))").json()
    r = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=poly["id"], snap_to_parent=True)
    assert r.status_code == 422 and r.json()["error"]["code"] == "parent_not_line"


def test_line_point_on_imported_reference_line(client, area_id):
    ref = next(f for f in client.get(f"/api/v1/simulation-areas/{area_id}/features").json() if f["label"] == "ציר תנועה ראשי")
    r = create(client, wkt="POINT(0.025 0.025)", parent_feature_id=ref["id"], snap_to_parent=True)
    assert r.status_code == 201


def test_line_point_limit(client, area_id, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "max_line_points_per_line", 2)
    line = create(client, wkt=LINE).json()
    for lon in (0.021, 0.022):
        assert create(client, wkt=f"POINT({lon} 0.02)", parent_feature_id=line["id"], snap_to_parent=True).status_code == 201
    r = create(client, wkt="POINT(0.023 0.02)", parent_feature_id=line["id"], snap_to_parent=True)
    assert r.status_code == 409


def test_line_edit_flags_line_points_and_drag_resnaps(client, area_id):
    line = create(client, wkt=LINE).json()
    p = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=line["id"], snap_to_parent=True).json()
    # move the line away – the point is flagged, not moved
    client.patch(f"/api/v1/features/{line['id']}", json={"wkt": "LINESTRING(0.02 0.021, 0.03 0.021)"})
    p_after = client.get(f"/api/v1/features/{p['id']}").json()
    assert p_after["geometry_geojson"]["coordinates"] == p["geometry_geojson"]["coordinates"]
    assert "off_parent_line" in {m["code"] for m in p_after["validation_messages"]}
    # dragging the line point re-snaps it to the (new) line and clears the flag on next line edit
    r = client.patch(f"/api/v1/features/{p['id']}", json={"wkt": "POINT(0.026 0.0211)", "snap_tolerance_m": 50})
    assert r.status_code == 200, r.text
    assert r.json()["geometry_geojson"]["coordinates"][1] == pytest.approx(0.021, abs=1e-9)
    client.patch(f"/api/v1/features/{line['id']}", json={"label": "renamed"})
    client.patch(f"/api/v1/features/{line['id']}", json={"wkt": "LINESTRING(0.02 0.021, 0.03 0.021, 0.031 0.025)"})
    assert "off_parent_line" not in {m["code"] for m in client.get(f"/api/v1/features/{p['id']}").json()["validation_messages"]}


def test_delete_line_cascades_to_line_points(client, area_id):
    line = create(client, wkt=LINE).json()
    p = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=line["id"], snap_to_parent=True).json()
    assert client.delete(f"/api/v1/features/{line['id']}").status_code == 204
    assert client.get(f"/api/v1/features/{p['id']}").status_code == 404


def test_properties_patch_keeps_line_point_metadata(client, area_id):
    line = create(client, wkt=LINE).json()
    p = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=line["id"], snap_to_parent=True).json()
    r = client.patch(f"/api/v1/features/{p['id']}", json={"properties": {"sequence": 7}}).json()
    assert r["properties"]["kind"] == "line_point" and r["properties"]["sequence"] == 7
    assert "distance_along_m" in r["properties"]


def test_unsnapped_line_point_off_line_is_flagged_not_moved(client, area_id):
    line = create(client, wkt=LINE).json()
    r = create(client, wkt="POINT(0.025 0.0201)", parent_feature_id=line["id"], properties={"kind": "line_point"})
    assert r.status_code == 201
    p = r.json()
    assert p["geometry_geojson"]["coordinates"] == [0.025, 0.0201]
    assert "off_parent_line" in {m["code"] for m in p["validation_messages"]}


def test_line_point_only_on_a_line_in_the_same_layer(client, area_id):
    def layer(name):
        return client.post(f"/api/v1/simulation-areas/{area_id}/layers", json={"name": name}).json()["id"]

    L1, L2 = layer("א"), layer("ב")  # noqa: N806
    line = create(client, wkt=LINE, simulation_area_id=area_id, properties={"layer_id": L1}).json()
    other = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=line["id"], snap_to_parent=True,
                   simulation_area_id=area_id, properties={"layer_id": L2})
    assert other.status_code == 422 and other.json()["error"]["code"] == "line_point_other_layer"
    none = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=line["id"], snap_to_parent=True,
                  simulation_area_id=area_id)
    assert none.status_code == 422
    same = create(client, wkt="POINT(0.025 0.02)", parent_feature_id=line["id"], snap_to_parent=True,
                  simulation_area_id=area_id, properties={"layer_id": L1})
    assert same.status_code == 201, same.text
