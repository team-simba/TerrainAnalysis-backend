"""Prepare a terrain dataset folder for large areas: overviews + display-friendly compression.

    backend/.venv/Scripts/python.exe deployment/datasets/optimize_dataset.py <dataset folder> [--jpeg-quality 90]

What it does (offline, in place, one-time):
* Elevation (authoritative – measurements and grading read it): rewritten LOSSLESSLY – same pixels, same grid, same
  CRS – as a tiled GeoTIFF (deflate + floating-point predictor) with internal overviews. The base pixels are compared
  with the original afterwards; any difference aborts. Overviews are only used for display tiles (never sampled).
* Imagery (display only, never a data source): tiled GeoTIFF, JPEG (YCbCr) – several times smaller – with internal
  overviews; "no data" moves from the value 0 to an internal mask, so JPEG cannot turn the edges into dark fringes.
* dataset.json: points to the new files, version gets "+cog<N>", and an "optimized" block records what was done
  (with the new files' SHA256). Old files are removed only after the new ones verified.

With overviews a display tile reads about the same amount of data whatever the area size, so a much larger area
stays smooth; without them a zoomed-out tile has to read the whole raster.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.windows import Window

OPT_TAG = "cog1"


def _sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _factors(width: int, height: int, tile: int) -> list[int]:
    out, f = [], 2
    while max(width, height) / f >= tile / 2:
        out.append(f)
        f *= 2
    return out


def _windows(width: int, height: int, step: int):
    for r in range(0, height, step):
        for c in range(0, width, step):
            yield Window(c, r, min(step, width - c), min(step, height - r))


def optimize_elevation(src_path: Path, dst_path: Path) -> list[int]:
    with rasterio.open(src_path) as src:
        prof = src.profile.copy()
        prof.update(driver="GTiff", tiled=True, blockxsize=256, blockysize=256, compress="deflate",
                    predictor=3 if np.dtype(src.dtypes[0]).kind == "f" else 2, BIGTIFF="IF_SAFER")
        factors = _factors(src.width, src.height, 256)
        with rasterio.Env(GDAL_TIFF_OVR_BLOCKSIZE=256), rasterio.open(dst_path, "w", **prof) as dst:
            for w in _windows(src.width, src.height, 1024):
                dst.write(src.read(window=w), window=w)
            if factors:
                dst.build_overviews(factors, Resampling.average)
                dst.update_tags(ns="rio_overview", resampling="average")
    # lossless check: every base pixel identical (NaN == NaN), same grid
    with rasterio.open(src_path) as a, rasterio.open(dst_path) as b:
        if (a.width, a.height, a.count, a.crs, a.transform, a.nodata) != (b.width, b.height, b.count, b.crs, b.transform, b.nodata):
            raise SystemExit("elevation: grid / CRS / nodata changed – aborted")
        for w in _windows(a.width, a.height, 1024):
            x, y = a.read(window=w), b.read(window=w)
            if not np.array_equal(x, y, equal_nan=np.dtype(a.dtypes[0]).kind == "f"):
                raise SystemExit("elevation: pixel values changed – aborted")
    return factors


def optimize_imagery(src_path: Path, dst_path: Path, quality: int) -> list[int]:
    with rasterio.open(src_path) as src:
        if src.count < 3 or src.dtypes[0] != "uint8":
            raise SystemExit("imagery: expected 3-band uint8 RGB")
        prof = src.profile.copy()
        nodata = prof.pop("nodata", None)
        prof.update(driver="GTiff", count=3, tiled=True, blockxsize=512, blockysize=512, compress="JPEG",
                    photometric="YCBCR", jpeg_quality=quality, interleave="pixel", BIGTIFF="IF_SAFER")
        factors = _factors(src.width, src.height, 512)
        env = {"GDAL_TIFF_INTERNAL_MASK": True, "GDAL_TIFF_OVR_BLOCKSIZE": 512, "COMPRESS_OVERVIEW": "JPEG",
                   "PHOTOMETRIC_OVERVIEW": "YCBCR", "INTERLEAVE_OVERVIEW": "PIXEL", "JPEG_QUALITY_OVERVIEW": quality}
        with rasterio.Env(**env), rasterio.open(dst_path, "w", **prof) as dst:
            for w in _windows(src.width, src.height, 2048):
                rgb = src.read([1, 2, 3], window=w)
                dst.write(rgb, window=w)
                # valid where the source is not "no data" (0 in all bands for Sentinel-2 TCI)
                valid = src.dataset_mask(window=w) if nodata is None else (rgb != nodata).any(axis=0).astype("uint8") * 255
                dst.write_mask(valid, window=w)
            if factors:
                dst.build_overviews(factors, Resampling.average)
                dst.update_tags(ns="rio_overview", resampling="average")
    with rasterio.open(src_path) as a, rasterio.open(dst_path) as b:
        if (a.width, a.height, a.crs, a.transform) != (b.width, b.height, b.crs, b.transform):
            raise SystemExit("imagery: grid / CRS changed – aborted")
    return factors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", type=Path)
    ap.add_argument("--jpeg-quality", type=int, default=90)
    args = ap.parse_args()
    folder: Path = args.folder.resolve()
    mpath = folder / "dataset.json"
    manifest = json.loads(mpath.read_text(encoding="utf-8"))
    if OPT_TAG in str(manifest.get("version", "")):
        print("already optimized:", manifest["version"])
        return 0
    done: dict = {"tool": "deployment/datasets/optimize_dataset.py", "tag": OPT_TAG, "files": {}}
    replaced: list[Path] = []
    for key in ("elevation", "imagery"):
        name = manifest.get(key)
        if not name:
            continue
        src = folder / name
        dst = folder / f"{src.stem}.{OPT_TAG}.tif"
        before = src.stat().st_size
        if key == "elevation":
            factors = optimize_elevation(src, dst)
            note = "lossless (deflate + predictor); base pixels verified identical; overviews (average) for display only"
        else:
            factors = optimize_imagery(src, dst, args.jpeg_quality)
            note = f"display only: JPEG YCbCr q{args.jpeg_quality}; no-data as internal mask; overviews (average)"
        after = dst.stat().st_size
        done["files"][key] = {"file": dst.name, "from": name, "sha256": _sha256(dst), "overview_factors": factors,
                              "bytes_before": before, "bytes_after": after, "note": note}
        manifest[key] = dst.name
        replaced.append(src)
        print(f"{key}: {name} {before / 1e6:.1f} MB -> {dst.name} {after / 1e6:.1f} MB, overviews {factors}")
    manifest["version"] = f"{manifest.get('version', '1')}+{OPT_TAG}"
    manifest["optimized"] = done
    mpath.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    for p in replaced:
        p.unlink()
    print("version:", manifest["version"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
