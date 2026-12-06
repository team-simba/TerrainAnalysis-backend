from __future__ import annotations

from pathlib import Path

from app.services.imports.fixtures import BOUNDARY_NAME, build_fixture_workbook


def upload(client, path: Path):
    with path.open("rb") as f:
        r = client.post("/api/v1/imports/upload", files={"file": (path.name, f, "application/octet-stream")})
    assert r.status_code == 200, r.text
    return r.json()


def opts(token, **kw):
    return {"token": token, "source_crs": "EPSG:4326", "crs_confirmed": True, **kw}


def test_health(client):
    r = client.get("/api/v1/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok" and body["offline"] is True


def test_upload_lists_sheets(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    assert [s["name"] for s in up["sheets"]] == ["אובייקטים", "README"]


def test_preview_full_fixture(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    r = client.post("/api/v1/imports/preview", json=opts(up["token"]))
    assert r.status_code == 200, r.text
    pv = r.json()
    assert pv["can_commit"] is True
    assert pv["header_rows"] == 1
    assert pv["boundary_converted_from_linestring"] is True
    rows = {row["name"]: row for row in pv["rows"]}
    assert rows[BOUNDARY_NAME]["is_boundary"]
    assert rows["מעיין"]["containment"] == "INSIDE"
    assert rows["נקודה מחוץ לתיחום"]["containment"] == "OUTSIDE"
    assert rows["קו חוצה תיחום"]["containment"] == "PARTIALLY_OUTSIDE"
    assert rows["נקודה על קו התיחום"]["containment"] == "TOUCHES_BOUNDARY"
    assert rows["פוליגון ארוך (720 קודקודים)"]["vertex_count"] == 721
    assert rows["שטח עם חור"]["validity"] == "VALID"
    assert rows["WKT שגוי"]["validity"] == "INVALID"
    assert rows["פוליגון חותך את עצמו"]["validity"] == "VALID"  # allowed, flagged (D-043)
    assert "self_intersecting_polygon" in {i["code"] for i in rows["פוליגון חותך את עצמו"]["issues"]}
    assert rows["גאומטריה חסרה"]["validity"] == "INVALID"
    assert rows["ציר תנועה ראשי"]["source_row" if False else "row_number"] == 6


def test_crs_must_be_confirmed(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    r = client.post("/api/v1/imports/preview", json={"token": up["token"], "source_crs": "EPSG:4326"})
    assert r.status_code == 422
    assert r.json()["error"]["code"] == "crs_not_confirmed"


def test_token_path_traversal_rejected(client):
    r = client.post("/api/v1/imports/preview", json=opts("../../etc/passwd"))
    assert r.status_code == 422  # pydantic pattern
    r = client.post("/api/v1/imports/preview", json=opts("0" * 32))
    assert r.status_code == 400 and r.json()["error"]["code"] == "upload_not_found"


def test_non_xlsx_rejected(client, tmp_path):
    f = tmp_path / "x.txt"
    f.write_text("hello")
    with f.open("rb") as fh:
        r = client.post("/api/v1/imports/upload", files={"file": ("x.txt", fh)})
    assert r.status_code == 400


def test_corrupt_xlsx_rejected(client, tmp_path):
    f = tmp_path / "bad.xlsx"
    f.write_bytes(b"not a zip")
    with f.open("rb") as fh:
        r = client.post("/api/v1/imports/upload", files={"file": ("bad.xlsx", fh)})
    assert r.status_code == 400 and r.json()["error"]["code"] == "unreadable_xlsx"


def test_commit_and_read_back(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    r = client.post("/api/v1/imports/commit", json=opts(up["token"]))
    assert r.status_code == 200, r.text
    c = r.json()
    area = c["simulation_area"]
    assert area["name"] == BOUNDARY_NAME and area["is_active"]
    assert area["original_geometry_type"] == "LineString"
    assert area["original_wkt"].startswith("LINESTRING(")
    assert area["geometry_geojson"]["type"] == "Polygon"
    assert area["dataset_id"] is None  # no real dataset installed
    assert area["coverage_bbox"][0] < area["bbox"][0]

    feats = client.get(f"/api/v1/simulation-areas/{area['id']}/features").json()
    assert len(feats) == c["feature_count"] == 15  # invalid rows preserved too
    by = {f["label"]: f for f in feats}
    assert by[BOUNDARY_NAME]["role"] == "simulation_boundary"
    assert by["WKT שגוי"]["validity"] == "INVALID" and by["WKT שגוי"]["geometry_geojson"] is None
    assert by["WKT שגוי"]["original_wkt"] == "POLYGON((0.020000 0.020000, 0.030000"
    assert by["מעיין"]["source_sheet"] == "אובייקטים" and by["מעיין"]["source_row"] == 5
    assert by["מעיין"]["import_batch_id"] == c["import_batch_id"]

    # coordinate precision preserved
    assert by["מעיין"]["geometry_geojson"]["coordinates"] == [0.025, 0.03]

    v = client.post(f"/api/v1/simulation-areas/{area['id']}/validate-features").json()
    assert {x["label"]: x["containment"] for x in v}["נקודה מחוץ לתיחום"] == "OUTSIDE"


def test_duplicate_import_warning(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    assert client.post("/api/v1/imports/commit", json=opts(up["token"])).status_code == 200
    up2 = upload(client, fixture_xlsx)
    pv = client.post("/api/v1/imports/preview", json=opts(up2["token"])).json()
    assert "duplicate_import" in {i["code"] for i in pv["file_issues"]}
    # second commit allowed; previous area deactivated
    c2 = client.post("/api/v1/imports/commit", json=opts(up2["token"])).json()
    areas = client.get("/api/v1/simulation-areas").json()
    assert len(areas) == 2
    assert [a["id"] for a in areas if a["is_active"]] == [c2["simulation_area"]["id"]]


def test_missing_boundary_blocks_commit(client, tmp_path):
    path = build_fixture_workbook(tmp_path / "nob.xlsx", rows=[("נקודה", "POINT(0.01 0.01)")])
    up = upload(client, path)
    pv = client.post("/api/v1/imports/preview", json=opts(up["token"])).json()
    assert not pv["can_commit"]
    assert "boundary_not_found" in {i["code"] for i in pv["file_issues"]}
    r = client.post("/api/v1/imports/commit", json=opts(up["token"]))
    assert r.status_code == 409


def test_open_boundary_blocks_commit(client, tmp_path):
    path = build_fixture_workbook(tmp_path / "open.xlsx", rows=[(BOUNDARY_NAME, "LINESTRING(0 0, 1 0, 1 1, 0 1)")])
    up = upload(client, path)
    pv = client.post("/api/v1/imports/preview", json=opts(up["token"])).json()
    assert not pv["can_commit"]
    assert "boundary_not_closed" in {i["code"] for i in pv["boundary_issues"]}


def test_ambiguous_boundary(client, tmp_path):
    ring = "LINESTRING(0 0, 1 0, 1 1, 0 1, 0 0)"
    path = build_fixture_workbook(tmp_path / "amb.xlsx", rows=[(BOUNDARY_NAME, ring), (BOUNDARY_NAME, ring)])
    up = upload(client, path)
    pv = client.post("/api/v1/imports/preview", json=opts(up["token"])).json()
    assert "boundary_ambiguous" in {i["code"] for i in pv["file_issues"]}


def test_configurable_columns_and_boundary_name(client, tmp_path):
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "Sheet2"
    ws.append(["WKT", "x", "name"])
    ws.append(["POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))", None, "גבול אחר"])
    ws.append(["POINT(0.5 0.5)", None, "נקודה"])
    path = tmp_path / "cols.xlsx"
    wb.save(path)
    up = upload(client, path)
    pv = client.post("/api/v1/imports/preview", json=opts(
        up["token"], sheet="Sheet2", name_column="C", geometry_column="A", boundary_name="גבול אחר")).json()
    assert pv["can_commit"], pv
    assert {r["name"]: r["containment"] for r in pv["rows"]}["נקודה"] == "INSIDE"


def test_projected_crs_import(client, tmp_path):
    ring = "LINESTRING(500000 0, 501000 0, 501000 1000, 500000 1000, 500000 0)"
    path = build_fixture_workbook(tmp_path / "utm.xlsx", rows=[(BOUNDARY_NAME, ring), ("נ", "POINT(500500 500)")])
    up = upload(client, path)
    r = client.post("/api/v1/imports/commit", json={**opts(up["token"]), "source_crs": "EPSG:32631"})
    assert r.status_code == 200, r.text
    area = r.json()["simulation_area"]
    assert area["source_crs"] == "EPSG:32631"
    assert 2.99 < area["representative_point"][0] < 3.02
    assert abs(area["area_m2"] - 1_000_000) / 1_000_000 < 0.002  # UTM scale factor ~0.9996


def test_features_crud(client, fixture_xlsx):
    up = upload(client, fixture_xlsx)
    area = client.post("/api/v1/imports/commit", json=opts(up["token"])).json()["simulation_area"]
    r = client.post("/api/v1/features", json={
        "role": "annotation", "label": "הערה", "wkt": "POINT(0.030000001 0.040000001)",
        "simulation_area_id": area["id"]})
    assert r.status_code == 201, r.text
    f = r.json()
    assert f["containment"] == "INSIDE"
    assert f["geometry_geojson"]["coordinates"] == [0.030000001, 0.040000001]
    r = client.patch(f"/api/v1/features/{f['id']}", json={"wkt": "POINT(0.5 0.5)", "expected_revision": 1})
    assert r.status_code == 200 and r.json()["containment"] == "OUTSIDE" and r.json()["revision"] == 2
    assert client.patch(f"/api/v1/features/{f['id']}", json={"label": "x", "expected_revision": 1}).status_code == 409
    bad = client.post("/api/v1/features", json={"role": "annotation", "label": "x",
                                                "wkt": "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))"})  # hole outside the shell
    assert bad.status_code == 422
    assert client.delete(f"/api/v1/features/{f['id']}").status_code == 204
    boundary = [x for x in client.get("/api/v1/features", params={"role": "simulation_boundary"}).json()][0]
    assert client.delete(f"/api/v1/features/{boundary['id']}").status_code == 204  # everything is deletable
