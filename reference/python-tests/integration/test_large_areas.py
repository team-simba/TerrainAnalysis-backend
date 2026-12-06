"""Large areas: datasets re-packed with overviews (lossless elevation), display tiles that read only their window,
and a disk cache of display tiles keyed by dataset version."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin
from test_measure_and_demo import make_plane_dataset

ROOT = Path(__file__).resolve().parents[2]


def _optimizer():
    spec = importlib.util.spec_from_file_location("optimize_dataset", ROOT / "deployment" / "datasets" / "optimize_dataset.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _rgb(folder: Path) -> None:
    rng = np.random.default_rng(1)
    rgb = rng.integers(1, 255, size=(3, 1200, 1200), dtype="uint8")
    rgb[:, :40, :40] = 0  # "no data" corner
    with rasterio.open(folder / "rgb.tif", "w", driver="GTiff", width=1200, height=1200, count=3, dtype="uint8",
                       crs="EPSG:4326", transform=from_origin(-0.05, 0.12, 0.0001, 0.0001), nodata=0) as dst:
        dst.write(rgb)


def test_optimizer_keeps_elevation_lossless_and_adds_overviews(tmp_path):
    from app.services.datasets import raster

    make_plane_dataset(tmp_path)
    folder = tmp_path / "plane"
    _rgb(folder)
    m = json.loads((folder / "dataset.json").read_text(encoding="utf-8"))
    m["imagery"] = "rgb.tif"
    (folder / "dataset.json").write_text(json.dumps(m), encoding="utf-8")
    with rasterio.open(folder / "dem.tif") as src:
        original = src.read(1)
    opt = _optimizer()
    import sys

    argv = sys.argv
    sys.argv = ["optimize_dataset.py", str(folder)]
    try:
        assert opt.main() == 0
    finally:
        sys.argv = argv
    m = json.loads((folder / "dataset.json").read_text(encoding="utf-8"))
    assert m["version"] == "7+cog1" and m["elevation"] == "dem.cog1.tif" and not (folder / "dem.tif").exists()
    with rasterio.open(folder / m["elevation"]) as d:
        assert np.array_equal(d.read(1), original) and d.overviews(1)  # same pixels, plus overviews
    with rasterio.open(folder / m["imagery"]) as d:
        assert d.compression.name == "jpeg" and d.nodata is None and d.overviews(1)
        assert (d.read_masks(1)[:40, :40] == 0).all() and (d.read_masks(1)[100:, 100:] == 255).all()
    # authoritative sampling is unchanged; a wide display tile reads an overview, a close one the base raster
    h = raster.RasterHandle(folder / m["elevation"])
    assert h.sample_bilinear(0.03, 0.03).elevation == raster.RasterHandle(folder / m["elevation"]).sample_bilinear(0.03, 0.03).elevation
    assert h._level(1.0)[1] is not None and h._level(h.transform.a)[1] is None
    img = raster.RasterHandle(folder / m["imagery"])
    grid = img.render_grid(-0.05, 0.116, -0.046, 0.12, 64, band=1, edge_aligned=False)
    assert np.isnan(grid[:8, :8]).all()  # the masked corner stays "no data", no dark JPEG fringe


def test_display_tiles_are_cached_per_dataset_version(client, data_dir):
    from app.config import get_settings

    make_plane_dataset(get_settings().datasets_dir)
    assert not client.post("/api/v1/datasets/scan").json()["errors"]
    z = 12
    size = 180 / 2**z
    x, y = int((0.03 + 180) / size), int((90 - 0.03) / size)
    first = client.get(f"/api/v1/datasets/plane-test/terrain/{z}/{x}/{y}?size=33")
    cached = list((get_settings().resolved_data_dir / "tiles" / "plane-test").rglob("*.bin"))
    assert first.status_code == 200 and len(cached) == 1 and "7-s" in str(cached[0])
    cached[0].write_bytes(b"\0" * len(first.content))  # served from the cache from now on
    assert client.get(f"/api/v1/datasets/plane-test/terrain/{z}/{x}/{y}?size=33").content == b"\0" * len(first.content)
