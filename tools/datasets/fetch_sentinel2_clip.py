"""Download ONLY the area window of a Sentinel-2 L2A true-colour (TCI) COG and store it locally.

    backend/.venv/Scripts/python.exe deployment/datasets/fetch_sentinel2_clip.py \
        --href https://sentinel-cogs.s3.us-west-2.amazonaws.com/.../TCI.tif \
        --bbox 34.8607 32.5040 35.1426 32.7382 --out data/datasets/<id>/sentinel2_tci.tif

The COG is read with HTTP range requests (GDAL /vsicurl/), so only the blocks covering the
window are transferred. Pixels are copied in the native CRS (UTM) without resampling.
Data: Copernicus Sentinel-2 (free, full and open licence) – "Contains modified Copernicus Sentinel data".
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.warp import transform_bounds
from rasterio.windows import Window, from_bounds


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--href", required=True)
    ap.add_argument("--bbox", nargs=4, type=float, required=True, metavar=("W", "S", "E", "N"))
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)

    env = dict(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif",
               GDAL_HTTP_MULTIRANGE="YES", GDAL_HTTP_MERGE_CONSECUTIVE_RANGES="YES", VSI_CACHE="TRUE")
    with rasterio.Env(**env), rasterio.open(f"/vsicurl/{a.href}") as src:
        b = transform_bounds("EPSG:4326", src.crs, *a.bbox, densify_pts=21)
        win = from_bounds(*b, transform=src.transform)
        c0, r0 = int(np.floor(win.col_off)), int(np.floor(win.row_off))
        c1, r1 = int(np.ceil(win.col_off + win.width)), int(np.ceil(win.row_off + win.height))
        if c0 < 0 or r0 < 0 or c1 > src.width or r1 > src.height:
            raise SystemExit(f"area window {c0},{r0}–{c1},{r1} exceeds the scene {src.width}x{src.height}")
        win = Window(c0, r0, c1 - c0, r1 - r0)
        data = src.read(window=win)
        profile = src.profile.copy()
        profile.update(driver="GTiff", width=win.width, height=win.height, transform=src.window_transform(win),
                       compress="deflate", tiled=True, blockxsize=256, blockysize=256, nodata=0)
        crs = src.crs.to_string()
        res = src.res
    empty = float((data == 0).all(axis=0).mean())
    with rasterio.open(out, "w", **profile) as dst:
        dst.write(data)
        dst.update_tags(SOURCE=a.href, LICENCE="Copernicus Sentinel data – free, full and open",
                        ATTRIBUTION="Contains modified Copernicus Sentinel data", PROCESSING="window copy, no resampling")
    info = {"file": out.name, "href": a.href, "crs": crs, "resolution_m": res[0], "width": win.width,
            "height": win.height, "nodata_fraction": empty, "sha256": sha256(out), "size_bytes": out.stat().st_size}
    print(json.dumps(info, indent=2))
    return 0 if empty < 0.001 else 2


if __name__ == "__main__":
    sys.exit(main())
