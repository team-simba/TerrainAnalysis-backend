"""Measurement tests against a raster with an analytically known surface.

The test DEM is the plane  z = 100 + 1000 * (lon - 0.01)  (metres), stored at
pixel centres. Bilinear interpolation of a plane is exact, so expected values
are computed independently of the code under test.
"""

from __future__ import annotations

import json
import math

import numpy as np
import pytest
import rasterio
from fastapi.testclient import TestClient
from rasterio.transform import from_origin

from app.services.imports.fixtures import build_fixture_workbook


def plane(lon):
    return 100 + 1000 * (lon - 0.01)


def make_plane_dataset(datasets_dir, status="UNVERIFIED"):
    folder = datasets_dir / "plane"
    folder.mkdir(parents=True, exist_ok=True)
    res = 0.0005
    west, north = -0.05, 0.12
    w = h = 320
    lon = west + (np.arange(w) + 0.5) * res
    z = np.tile(plane(lon), (h, 1)).astype("float64")
    z[0:5, 0:5] = -9999  # NoData corner
    with rasterio.open(folder / "dem.tif", "w", driver="GTiff", width=w, height=h, count=1,
                       dtype="float64", crs="EPSG:4326", transform=from_origin(west, north, res, res),
                       nodata=-9999) as dst:
        dst.write(z, 1)
    (folder / "dataset.json").write_text(json.dumps({
        "id": "plane-test", "name": "Plane test", "status": status, "version": "7",
        "horizontal_crs": "EPSG:4326", "vertical_datum": "TEST", "elevation": "dem.tif",
        "resolution_m": 55.0, "accuracy": {"vertical_rmse_m": 0.5},
    }), encoding="utf-8")


@pytest.fixture()
def area_with_plane(client, data_dir, tmp_path):
    from app.config import get_settings

    make_plane_dataset(get_settings().datasets_dir)
    path = build_fixture_workbook(tmp_path / "f.xlsx")
    with path.open("rb") as f:
        token = client.post("/api/v1/imports/upload", files={"file": ("f.xlsx", f)}).json()["token"]
    c = client.post("/api/v1/imports/commit", json={"token": token, "source_crs": "EPSG:4326",
                                                    "crs_confirmed": True}).json()
    scan = client.post("/api/v1/datasets/scan").json()
    assert not scan["errors"], scan
    assert scan["assigned"][0]["dataset_id"] == "plane-test"
    return c["simulation_area"]["id"]


def test_elevation_sampling(client, area_with_plane):
    r = client.post("/api/v1/measure/elevation", json={"point": {"lon": 0.0337, "lat": 0.03}})
    assert r.status_code == 200, r.text
    m = r.json()
    assert m["value"] == pytest.approx(plane(0.0337), abs=1e-6)
    assert m["dataset_id"] == "plane-test" and m["dataset_version"] == "7"
    assert m["quality_status"] == "UNVERIFIED"
    assert m["crs_context"]["vertical_datum"] == "TEST"
    assert m["uncertainty"] == {"vertical_rmse_m": 0.5}


def test_elevation_nodata_and_outside(client, area_with_plane):
    r = client.post("/api/v1/measure/elevation", json={"point": {"lon": -0.049, "lat": 0.119}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "nodata"
    r = client.post("/api/v1/measure/elevation", json={"point": {"lon": 1.0, "lat": 1.0}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "outside_coverage"


def test_slope(client, area_with_plane):
    a, b = {"lon": 0.02, "lat": 0.03}, {"lon": 0.03, "lat": 0.03}
    m = client.post("/api/v1/measure/slope", json={"a": a, "b": b}).json()
    d = m["details"]
    from pyproj import Geod

    _, _, hd = Geod(ellps="WGS84").inv(0.02, 0.03, 0.03, 0.03)
    dh = plane(0.03) - plane(0.02)
    assert d["elevation_difference_m"] == pytest.approx(dh, abs=1e-6)
    assert d["horizontal_distance_m"] == pytest.approx(hd, abs=1e-6)
    assert d["slope_percent"] == pytest.approx(dh / hd * 100, abs=1e-9)
    assert d["slope_degrees"] == pytest.approx(math.degrees(math.atan2(dh, hd)), abs=1e-9)
    assert d["direction"] == "UPHILL"
    m2 = client.post("/api/v1/measure/slope", json={"a": b, "b": a}).json()
    assert m2["details"]["direction"] == "DOWNHILL"


def test_distances(client, area_with_plane):
    pts = [{"lon": 0.02, "lat": 0.03}, {"lon": 0.03, "lat": 0.03}]
    h = client.post("/api/v1/measure/distance", json={"points": pts, "mode": "horizontal"}).json()
    s3 = client.post("/api/v1/measure/distance", json={"points": pts, "mode": "straight_3d"}).json()
    sf = client.post("/api/v1/measure/distance", json={"points": pts, "mode": "surface"}).json()
    dh = 10.0
    # ECEF chord: the horizontal arc is lifted to the mean height above the ellipsoid
    # (equatorial radius a=6378137 m at lat 0.03°), which adds ~h/a relative length.
    lifted = h["value"] * (1 + 115.0 / 6378137.0)
    assert s3["value"] == pytest.approx(math.hypot(lifted, dh), rel=1e-6)
    assert sf["value"] == pytest.approx(math.hypot(h["value"], dh), rel=1e-6)  # planar surface
    assert sf["value"] >= h["value"]


def test_measure_without_dataset_reports_missing(client, tmp_path):
    path = build_fixture_workbook(tmp_path / "f.xlsx")
    with path.open("rb") as f:
        token = client.post("/api/v1/imports/upload", files={"file": ("f.xlsx", f)}).json()["token"]
    client.post("/api/v1/imports/commit", json={"token": token, "source_crs": "EPSG:4326", "crs_confirmed": True})
    r = client.post("/api/v1/measure/elevation", json={"point": {"lon": 0.03, "lat": 0.03}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "no_elevation_dataset"
    # horizontal geodesic distance needs no elevation dataset
    r = client.post("/api/v1/measure/distance", json={"points": [{"lon": 0, "lat": 0}, {"lon": 1, "lat": 0}]})
    assert r.status_code == 200 and r.json()["quality_status"] == "NO_DATASET"


def test_verified_requires_evidence(client, data_dir):
    from app.config import get_settings

    make_plane_dataset(get_settings().datasets_dir, status="VERIFIED")
    scan = client.post("/api/v1/datasets/scan").json()
    assert scan["errors"][0]["code"] == "verified_without_evidence"


def test_demo_setup_and_tiles(client):
    r = client.post("/api/v1/demo/setup")
    assert r.status_code == 200, r.text
    c = r.json()
    area = c["simulation_area"]
    assert area["is_demo"] and area["name"].startswith("[DEMO]")
    ds = client.get(f"/api/v1/datasets/{c['dataset_assigned']}").json()
    assert ds["status"] == "DEMO" and ds["imagery_kind"] == "demo_hillshade"

    # tile covering the fixture at level 12 (geographic scheme)
    z = 12
    size = 180 / 2**z
    x = int((0.04 + 180) / size)
    y = int((90 - 0.035) / size)
    t = client.get(f"/api/v1/datasets/{ds['id']}/terrain/{z}/{x}/{y}?size=33")
    assert t.status_code == 200 and len(t.content) == 33 * 33 * 4
    heights = np.frombuffer(t.content, dtype="<f4")
    assert heights.max() > 100
    img = client.get(f"/api/v1/datasets/{ds['id']}/imagery/{z}/{x}/{y}.png")
    assert img.status_code == 200 and img.content[:4] == b"\x89PNG"
    far = client.get(f"/api/v1/datasets/{ds['id']}/imagery/{z}/0/0.png")
    assert far.status_code == 200 and far.content[:4] == img.content[:4]  # PNG signature; transparent, never stretched
    import io as _io

    from PIL import Image as _Img

    assert _Img.open(_io.BytesIO(far.content)).getextrema()[3] == (0, 0)  # fully transparent
    zero = np.frombuffer(client.get(f"/api/v1/datasets/{ds['id']}/terrain/0/0/0?size=9").content, dtype="<f4")
    assert zero.shape == (81,)
    assert client.get(f"/api/v1/datasets/{ds['id']}/terrain/1/99/0").status_code == 400

    e = client.post("/api/v1/measure/elevation", json={"point": {"lon": 0.04, "lat": 0.035}}).json()
    assert e["quality_status"] == "DEMO" and e["warnings"]


def test_geo_transform(client):
    r = client.post("/api/v1/geo/transform", json={"source_crs": "EPSG:4326", "target_crs": "EPSG:32631",
                                                   "coordinates": [[3.0, 0.0]]})
    assert r.status_code == 200
    (e, n), = r.json()["coordinates"]
    assert e == pytest.approx(500000) and n == pytest.approx(0, abs=1e-6)


def test_derived_hillshade_for_real_dem(client, data_dir):
    """A non-DEMO DEM may declare derived_imagery=hillshade: tiles are shaded relief, labelled as such."""
    from app.config import get_settings

    make_plane_dataset(get_settings().datasets_dir)
    folder = get_settings().datasets_dir / "plane"
    m = json.loads((folder / "dataset.json").read_text(encoding="utf-8"))
    m["derived_imagery"] = "hillshade"
    (folder / "dataset.json").write_text(json.dumps(m), encoding="utf-8")
    scan = client.post("/api/v1/datasets/scan").json()
    assert not scan["errors"], scan
    ds = client.get("/api/v1/datasets/plane-test").json()
    assert ds["imagery_kind"] == "dem_hillshade" and ds["has_imagery"] and ds["status"] == "UNVERIFIED"
    z = 10
    size = 180 / 2**z
    x, y = int((0.03 + 180) / size), int((90 - 0.03) / size)
    img = client.get(f"/api/v1/datasets/plane-test/imagery/{z}/{x}/{y}.png")
    assert img.status_code == 200 and img.content[:4] == b"\x89PNG"
    m["derived_imagery"] = "photo"
    (folder / "dataset.json").write_text(json.dumps(m), encoding="utf-8")
    assert client.post("/api/v1/datasets/scan").json()["errors"][0]["code"] == "bad_derived_imagery"


def test_heightmap_edge_is_continuous_no_walls(client, data_dir):
    """Display heights fade smoothly to 0 outside the DEM and adjacent tiles share identical seams."""
    from app.config import get_settings

    make_plane_dataset(get_settings().datasets_dir)  # plane covers lon -0.05..0.11, heights ~50..210 m
    client.post("/api/v1/datasets/scan")
    z = 12
    size = 180 / 2**z
    y = int((90 - 0.03) / size)
    x_edge = int((0.11 + 180) / size)  # tile containing the east edge of the DEM
    tiles = []
    for x in range(x_edge, x_edge + 4):
        r = client.get(f"/api/v1/datasets/plane-test/terrain/{z}/{x}/{y}?size=33")
        tiles.append(np.frombuffer(r.content, dtype="<f4").reshape(33, 33))
    for a, b in zip(tiles, tiles[1:], strict=False):
        assert np.abs(a[:, -1] - b[:, 0]).max() < 1e-3  # seams identical
    row = np.concatenate([t[16] for t in tiles])
    assert np.abs(np.diff(row)).max() < 40  # no cliff (previously ~200 m drop to 0 in one step)
    assert tiles[-1].max() == 0.0  # > 3 km beyond the edge: flat 0


def test_profile_slopes_on_plane(client, area_with_plane):
    """Plane z = 100 + 1000*(lon-0.01): going east the slope is constant and known analytically."""
    from pyproj import Geod

    pts = [{"lon": 0.02, "lat": 0.03}, {"lon": 0.03, "lat": 0.03}, {"lon": 0.03, "lat": 0.035}]
    r = client.post("/api/v1/measure/profile", json={"points": pts})
    assert r.status_code == 200, r.text
    d = r.json()["details"]
    s = d["samples"]
    assert s[0]["d"] == 0 and abs(s[-1]["d"] - d["length_m"]) < 1e-6
    assert len(d["segment_slopes_percent"]) == len(s) - 1
    _, _, east = Geod(ellps="WGS84").inv(0.02, 0.03, 0.03, 0.03)
    expected_east = 10.0 / east * 100  # +10 m over the eastward leg
    n_east = sum(1 for b in s[1:] if b["d"] <= east + 1e-6)  # intervals on the eastward leg
    east_slopes = d["segment_slopes_percent"][:n_east]
    assert n_east > 5 and all(abs(v - expected_east) < 1e-3 for v in east_slopes)
    north = d["segment_slopes_percent"][n_east:]
    assert north and all(abs(v) < 1e-3 for v in north)  # plane is flat north–south
    assert abs(d["max_abs_slope_percent"] - expected_east) < 1e-3


def test_import_template_is_importable(client, tmp_path):
    r = client.get("/api/v1/imports/template")
    assert r.status_code == 200 and r.content[:2] == b"PK"
    assert "filename*=UTF-8''" in r.headers["content-disposition"]
    p = tmp_path / "t.xlsx"
    p.write_bytes(r.content)
    with p.open("rb") as f:
        up = client.post("/api/v1/imports/upload", files={"file": ("t.xlsx", f)}).json()
    assert [s["name"] for s in up["sheets"]] == ["אובייקטים", "הסבר"]
    pv = client.post("/api/v1/imports/preview", json={"token": up["token"], "source_crs": "EPSG:4326", "crs_confirmed": True}).json()
    assert pv["can_commit"] and pv["boundary_converted_from_linestring"]
    assert {r["containment"] for r in pv["rows"] if not r["is_boundary"]} == {"INSIDE"}


def test_import_template_for_area_matches_its_boundary(client, tmp_path):
    from shapely import wkt as swkt

    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    r = client.get("/api/v1/imports/template", params={"area_id": area["id"]})
    assert r.status_code == 200
    p = tmp_path / "t.xlsx"
    p.write_bytes(r.content)
    with p.open("rb") as f:
        up = client.post("/api/v1/imports/upload", files={"file": ("t.xlsx", f)}).json()
    pv = client.post("/api/v1/imports/preview", json={"token": up["token"], "source_crs": "EPSG:4326", "crs_confirmed": True}).json()
    assert pv["can_commit"]
    src = swkt.loads(area["geometry_wkt"])
    from shapely.geometry import shape

    got = shape(pv["boundary_geojson"])
    assert got.symmetric_difference(src).area < 1e-10
    others = [r for r in pv["rows"] if not r["is_boundary"]]
    assert len(others) == 3 and {r["containment"] for r in others} == {"INSIDE"}
    assert client.get("/api/v1/imports/template", params={"area_id": "nope"}).status_code == 404


def test_template_samples_inside_concave_boundary():
    from shapely import wkt as swkt
    from shapely.geometry import Polygon

    from app.services.imports.template import sample_objects

    u_shape = Polygon([(0, 0), (3, 0), (3, 3), (2, 3), (2, 1), (1, 1), (1, 3), (0, 3)])
    rows = sample_objects(u_shape)
    assert len(rows) == 3
    for _name, w in rows:
        assert u_shape.contains(swkt.loads(w))


def test_unknown_api_path_is_404_not_web_page(data_dir, tmp_path, monkeypatch):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<!doctype html><title>app</title>", encoding="utf-8")
    (dist / "assets").mkdir()
    (dist / "assets" / "index-abc123.js").write_text("1", encoding="utf-8")
    monkeypatch.setenv("TA_WEB_DIST_DIR", str(dist))
    from app.config import get_settings

    get_settings.cache_clear()
    from app.main import create_app

    with TestClient(create_app()) as c:
        page = c.get("/some/page")
        assert page.text.startswith("<!doctype html>")  # SPA routes still served
        assert page.headers["cache-control"] == "no-cache"  # an updated app is picked up on the next load
        r = c.get("/api/v1/no-such-route")
        assert r.status_code == 404 and r.headers["content-type"].startswith("application/json")
        assert c.get("/api/v1/imports/template").content[:2] == b"PK"
        assert "immutable" in c.get("/assets/index-abc123.js").headers["cache-control"]
