r"""Mosaic + clip original DEM tiles to an area's coverage, WITHOUT resampling.

    backend/.venv/Scripts/python.exe deployment/datasets/build_area_mosaic.py \
        --id copernicus-glo30-helios --bbox 34.8709 32.5143 35.1326 32.7281 --margin 0.01 \
        --name "..." TILE1.tif TILE2.tif

All tiles must share CRS and pixel grid (true for Copernicus GLO-30 1°×1° tiles). Output cells are exact
copies of the source cells (verified), so measurements on the mosaic equal measurements on the originals.
Writes data/datasets/<id>/{<id>.tif, dataset.json}; provenance (source files + SHA-256) goes into the manifest.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.merge import merge
from rasterio.windows import from_bounds

ROOT = Path(__file__).resolve().parents[2]


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--bbox", nargs=4, type=float, required=True, metavar=("W", "S", "E", "N"))
    ap.add_argument("--margin", type=float, default=0.01, help="degrees added on each side")
    ap.add_argument("--template-manifest", default=str(Path(__file__).with_name("copernicus-glo30-n32e035.dataset.json")))
    ap.add_argument("--data-dir", default=str(ROOT / "data"))
    ap.add_argument("tiles", nargs="+")
    a = ap.parse_args()

    tiles = [Path(t).resolve() for t in a.tiles]
    srcs = [rasterio.open(t) for t in tiles]
    crs = {s.crs.to_string() for s in srcs}
    res = {s.res for s in srcs}
    if len(crs) != 1 or len(res) != 1:
        raise SystemExit(f"tiles differ in CRS/resolution: {crs} {res}")
    w, s_, e, n = a.bbox
    # Snap outward to the source cell grid – otherwise merge() shifts the grid by a fraction of a cell.
    rx, ry = srcs[0].res
    ox, oy = srcs[0].transform.c, srcs[0].transform.f
    bounds = (
        ox + math.floor((w - a.margin - ox) / rx) * rx,
        oy - math.ceil((oy - (s_ - a.margin)) / ry) * ry,
        ox + math.ceil((e + a.margin - ox) / rx) * rx,
        oy - math.floor((oy - (n + a.margin)) / ry) * ry,
    )
    union = (min(x.bounds.left for x in srcs), min(x.bounds.bottom for x in srcs),
             max(x.bounds.right for x in srcs), max(x.bounds.top for x in srcs))
    if not (union[0] <= bounds[0] and union[1] <= bounds[1] and union[2] >= bounds[2] and union[3] >= bounds[3]):
        raise SystemExit(f"tiles {union} do not cover requested bounds {bounds}")

    mosaic, transform = merge(srcs, bounds=bounds, nodata=None, method="first")
    for src in srcs:
        dc = (transform.c - src.transform.c) / src.res[0]
        dr = (src.transform.f - transform.f) / src.res[1]
        if abs(dc - round(dc)) > 1e-6 or abs(dr - round(dr)) > 1e-6:
            raise SystemExit(f"output grid not aligned with {src.name}: offset {dc:.4f}, {dr:.4f} cells")
    profile = srcs[0].profile.copy()
    profile.update(driver="GTiff", height=mosaic.shape[1], width=mosaic.shape[2], transform=transform, count=1,
                   compress="deflate", predictor=3, tiled=True, blockxsize=256, blockysize=256)

    # Lossless check: every output cell equals the corresponding source cell.
    for src in srcs:
        win = from_bounds(*src.bounds, transform=transform).round_offsets().round_lengths()
        r0, c0 = max(int(win.row_off), 0), max(int(win.col_off), 0)
        r1 = min(int(win.row_off + win.height), mosaic.shape[1])
        c1 = min(int(win.col_off + win.width), mosaic.shape[2])
        if r1 <= r0 or c1 <= c0:
            continue
        out_block = mosaic[0, r0:r1, c0:c1]
        x0, y0 = transform * (c0, r0)
        src_win = from_bounds(x0, y0 - (r1 - r0) * src.res[1], x0 + (c1 - c0) * src.res[0], y0, transform=src.transform)
        src_block = src.read(1, window=src_win.round_offsets().round_lengths())
        if src_block.shape != out_block.shape or not np.array_equal(src_block, out_block):
            raise SystemExit(f"mosaic differs from source {src.name} – aborting")

    dest = Path(a.data_dir) / "datasets" / a.id
    dest.mkdir(parents=True, exist_ok=True)
    out = dest / f"{a.id}.tif"
    with rasterio.open(out, "w", **profile) as dst:
        dst.write(mosaic)
        dst.update_tags(AREA_OR_POINT="Point", SOURCE="Copernicus DEM GLO-30", PROCESSING="mosaic+clip, no resampling")

    m = json.loads(Path(a.template_manifest).read_text(encoding="utf-8"))
    m.pop("download", None)
    m.update(id=a.id, name=a.name, elevation=out.name, source=(
        "Copernicus DEM GLO-30 (public) – mosaic of original 1°×1° tiles, clipped to the simulation-area coverage "
        f"{[round(v, 6) for v in bounds]} without resampling."))
    m["sources"] = [{"file": t.name, "sha256": sha256(t), "bounds": list(x.bounds)} for t, x in zip(tiles, srcs, strict=True)]
    (dest / "dataset.json").write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
    for x in srcs:
        x.close()
    print(f"ok: {out} {mosaic.shape[2]}x{mosaic.shape[1]} bounds={bounds} min={float(mosaic.min()):.1f} max={float(mosaic.max()):.1f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
