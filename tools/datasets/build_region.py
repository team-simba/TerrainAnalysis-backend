"""Build a large-area dataset (Copernicus DEM GLO-30 + Sentinel-2 true colour) for the fixed simulation area.

    backend/.venv/Scripts/python.exe deployment/datasets/build_region.py --id <dataset id> --bbox W S E N \
        --scenes scenes.json [--work deployment/build/region] [--out seed/datasets]

Development machine, needs internet (public, offline-storable sources). Steps – each one is skipped when its output
already exists, so an interrupted run continues where it stopped:

1. Elevation: the Copernicus DEM GLO-30 1°×1° tiles covering the box are downloaded from the official AWS Open Data
   distribution. Tiles that do not exist there are open sea (Copernicus publishes no all-ocean tiles): their cells
   stay "no data" (NaN) – nothing is invented. The mosaic is clipped on the source cell grid WITHOUT resampling and
   every cell is compared with its source tile.
2. Imagery: for every Sentinel-2 L2A scene listed in ``scenes.json`` (priority order, see below) only the window
   covering the box is read from the public COG (HTTP ranges) and stored locally.
3. The imagery mosaic is built on one 10 m grid in the first scene's UTM zone: scenes of that zone are copied on the
   same grid (no resampling); scenes of a neighbouring zone are reprojected (bilinear) – imagery is display only.
   Earlier scenes win; later ones only fill what is still empty (no data / outside their swath).
4. ``dataset.json`` records every source (URL, date, cloud cover, SHA-256) and the processing.

Then run ``optimize_dataset.py`` on the folder (lossless elevation + overviews, JPEG imagery + overviews).

``scenes.json``: a list of {"id", "date", "grid", "cloud_cover", "href"} for the Sentinel-2 TCI ("visual") assets.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import sys
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform_bounds
from rasterio.windows import Window, from_bounds

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
DEM_URL = "https://copernicus-dem-30m.s3.amazonaws.com/{n}/{n}.tif"
DEM_RES = 1 / 3600  # 1 arc-second
S2_RES = 10.0
CURL_ENV = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "CPL_VSIL_CURL_ALLOWED_EXTENSIONS": ".tif",
            "GDAL_HTTP_MULTIRANGE": "YES", "GDAL_HTTP_MERGE_CONSECUTIVE_RANGES": "YES", "VSI_CACHE": "TRUE",
            "VSI_CACHE_SIZE": str(256 << 20), "GDAL_HTTP_MAX_RETRY": "5", "GDAL_HTTP_RETRY_DELAY": "2"}


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def windows(width: int, height: int, step: int):
    for r in range(0, height, step):
        for c in range(0, width, step):
            yield Window(c, r, min(step, width - c), min(step, height - r))


# --- 1. elevation -------------------------------------------------------------------------------------------

def dem_tile_name(lat: int, lon: int) -> str:
    ns, ew = ("N" if lat >= 0 else "S"), ("E" if lon >= 0 else "W")
    return f"Copernicus_DSM_COG_10_{ns}{abs(lat):02d}_00_{ew}{abs(lon):03d}_00_DEM"


def fetch_dem(bbox, work: Path) -> list[dict]:
    w, s, e, n = bbox
    out = []
    d = work / "dem"
    d.mkdir(parents=True, exist_ok=True)
    for lat in range(math.floor(s), math.ceil(n)):
        for lon in range(math.floor(w), math.ceil(e)):
            name = dem_tile_name(lat, lon)
            tif, sea = d / f"{name}.tif", d / f"{name}.sea"
            if not tif.exists() and not sea.exists():
                url = DEM_URL.format(n=name)
                try:
                    with urllib.request.urlopen(url, timeout=180) as r, (tif.with_suffix(".part")).open("wb") as f:
                        shutil.copyfileobj(r, f, 1 << 20)
                    tif.with_suffix(".part").replace(tif)
                    print("dem", name, f"{tif.stat().st_size / 1e6:.1f} MB", flush=True)
                except urllib.error.HTTPError as exc:
                    if exc.code not in (403, 404):
                        raise
                    sea.write_text(url)  # no tile published: open sea
                    print("dem", name, "– none (open sea)", flush=True)
            if tif.exists():
                out.append({"file": tif.name, "url": DEM_URL.format(n=name), "sha256": sha256(tif)})
            else:
                out.append({"file": None, "url": DEM_URL.format(n=name), "note": "not published – open sea, left as no data"})
    return out


def mosaic_dem(bbox, work: Path, dest: Path) -> tuple[Path, tuple]:
    w, s, e, n = bbox
    tiles = sorted((work / "dem").glob("*.tif"))
    srcs = [rasterio.open(t) for t in tiles]
    for x in srcs:
        if abs(x.res[0] - DEM_RES) > 1e-12 or abs(x.res[1] - DEM_RES) > 1e-12 or x.width != 3600:
            raise SystemExit(f"unexpected tile grid: {x.name} {x.res} {x.width}")
    # snap outward to the tiles' own cell grid (their cell edges sit half a cell off whole arc-seconds)
    ox, oy = srcs[0].transform.c, srcs[0].transform.f
    west = ox + math.floor((w - ox) / DEM_RES) * DEM_RES
    north = oy - math.floor((oy - n) / DEM_RES) * DEM_RES
    width = math.ceil((e - west) / DEM_RES)
    height = math.ceil((north - s) / DEM_RES)
    transform = from_origin(west, north, DEM_RES, DEM_RES)
    out = dest / f"{dest.name}-dem.tif"
    prof = dict(driver="GTiff", width=width, height=height, count=1, dtype="float32", crs="EPSG:4326",
                transform=transform, nodata=None, tiled=True, blockxsize=256, blockysize=256, compress="deflate",
                predictor=3, BIGTIFF="IF_SAFER")
    with rasterio.open(out, "w", **prof) as dst:
        for win in windows(width, height, 2048):
            block = np.full((win.height, win.width), np.nan, dtype="float32")
            wb = rasterio.windows.bounds(win, transform)
            for src in srcs:
                sw = from_bounds(*wb, transform=src.transform)
                c0, r0 = round(sw.col_off), round(sw.row_off)
                if abs(sw.col_off - c0) > 1e-4 or abs(sw.row_off - r0) > 1e-4:
                    raise SystemExit(f"grid not aligned with {src.name}")
                # intersection of the block with the tile, in tile pixels
                tc0, tr0 = max(c0, 0), max(r0, 0)
                tc1, tr1 = min(c0 + win.width, src.width), min(r0 + win.height, src.height)
                if tc1 <= tc0 or tr1 <= tr0:
                    continue
                data = src.read(1, window=Window(tc0, tr0, tc1 - tc0, tr1 - tr0)).astype("float32")
                if src.nodata is not None:
                    data[data == src.nodata] = np.nan
                block[tr0 - r0:tr1 - r0, tc0 - c0:tc1 - c0] = data  # no resampling: cell for cell
            dst.write(block, 1, window=win)
        dst.update_tags(AREA_OR_POINT="Point", SOURCE="Copernicus DEM GLO-30", PROCESSING="mosaic+clip, no resampling")
    for x in srcs:
        x.close()
    return out, (west, north - height * DEM_RES, west + width * DEM_RES, north)


# --- 2/3. imagery -------------------------------------------------------------------------------------------

def fetch_s2(scenes: list[dict], bbox, work: Path) -> list[dict]:
    d = work / "s2"
    d.mkdir(parents=True, exist_ok=True)
    out = []
    for sc in scenes:
        clip = d / f"{sc['id']}.tif"
        if not clip.exists():
            with rasterio.Env(**CURL_ENV), rasterio.open(f"/vsicurl/{sc['href']}") as src:
                b = transform_bounds("EPSG:4326", src.crs, *bbox, densify_pts=21)
                win = from_bounds(*b, transform=src.transform)
                c0, r0 = max(int(math.floor(win.col_off)), 0), max(int(math.floor(win.row_off)), 0)
                c1 = min(int(math.ceil(win.col_off + win.width)), src.width)
                r1 = min(int(math.ceil(win.row_off + win.height)), src.height)
                if c1 <= c0 or r1 <= r0:
                    print("s2", sc["id"], "– outside the box", flush=True)
                    continue
                win = Window(c0, r0, c1 - c0, r1 - r0)
                prof = src.profile.copy()
                prof.update(driver="GTiff", width=win.width, height=win.height, transform=src.window_transform(win),
                            compress="deflate", tiled=True, blockxsize=512, blockysize=512, nodata=0, BIGTIFF="IF_SAFER")
                part = clip.with_suffix(".part.tif")
                with rasterio.open(part, "w", **prof) as dst:
                    for sub in windows(win.width, win.height, 2048):
                        data = src.read(window=Window(c0 + sub.col_off, r0 + sub.row_off, sub.width, sub.height))
                        dst.write(data, window=sub)
                part.replace(clip)
            print("s2", sc["id"], f"{clip.stat().st_size / 1e6:.1f} MB", flush=True)
        out.append({**sc, "file": clip.name, "sha256": sha256(clip)})
    return out


def mosaic_s2(fetched: list[dict], bbox, work: Path, dest: Path) -> Path:
    with rasterio.open(work / "s2" / fetched[0]["file"]) as first:
        crs = first.crs
    b = transform_bounds("EPSG:4326", crs, *bbox, densify_pts=41)
    west, north = math.floor(b[0] / S2_RES) * S2_RES, math.ceil(b[3] / S2_RES) * S2_RES
    width = math.ceil((b[2] - west) / S2_RES)
    height = math.ceil((north - b[1]) / S2_RES)
    transform = from_origin(west, north, S2_RES, S2_RES)
    out = dest / f"{dest.name}-s2.tif"
    prof = dict(driver="GTiff", width=width, height=height, count=3, dtype="uint8", crs=crs, transform=transform,
                nodata=0, tiled=True, blockxsize=512, blockysize=512, compress="deflate", BIGTIFF="YES")
    srcs = []
    for f in fetched:
        src = rasterio.open(work / "s2" / f["file"])
        same = src.crs == crs
        vrt = WarpedVRT(src, crs=crs, transform=transform, width=width, height=height, nodata=0,
                        resampling=Resampling.nearest if same else Resampling.bilinear)
        srcs.append((src, vrt, rasterio.coords.BoundingBox(*transform_bounds(src.crs, crs, *src.bounds))))
    print(f"imagery mosaic {width}x{height} px", flush=True)
    with rasterio.open(out, "w", **prof) as dst:
        for win in windows(width, height, 4096):
            block = np.zeros((3, win.height, win.width), dtype="uint8")
            empty = np.ones((win.height, win.width), dtype=bool)
            wb = rasterio.windows.bounds(win, transform)
            for _src, vrt, sb in srcs:
                if not empty.any():
                    break
                if sb.right <= wb[0] or sb.left >= wb[2] or sb.top <= wb[1] or sb.bottom >= wb[3]:
                    continue
                data = vrt.read(window=win)
                valid = (data != 0).any(axis=0) & empty
                block[:, valid] = data[:, valid]
                empty &= ~valid
            dst.write(block, window=win)
    for src, vrt, _ in srcs:
        vrt.close()
        src.close()
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--bbox", nargs=4, type=float, required=True, metavar=("W", "S", "E", "N"))
    ap.add_argument("--scenes", required=True, type=Path)
    ap.add_argument("--work", type=Path, default=ROOT / "deployment" / "build" / "region")
    ap.add_argument("--out", type=Path, default=ROOT / "seed" / "datasets")
    a = ap.parse_args()
    bbox = tuple(a.bbox)
    work = a.work / a.id
    dest = a.out / a.id
    dest.mkdir(parents=True, exist_ok=True)
    scenes = json.loads(a.scenes.read_text(encoding="utf-8"))

    dem_sources = fetch_dem(bbox, work)
    dem, dem_bounds = mosaic_dem(bbox, work, dest)
    print("elevation mosaic", dem.name, f"{dem.stat().st_size / 1e6:.1f} MB", [round(v, 6) for v in dem_bounds], flush=True)
    fetched = fetch_s2(scenes, bbox, work)
    img = mosaic_s2(fetched, bbox, work, dest)
    print("imagery mosaic", img.name, f"{img.stat().st_size / 1e6:.1f} MB", flush=True)

    dates = sorted({s["date"] for s in fetched})
    manifest = {
        "id": a.id,
        "name": a.name,
        "version": f"dem-2022-05-09+s2-{dates[0]}..{dates[-1]}",
        "status": "UNVERIFIED",
        "source": ("Copernicus DEM GLO-30 (public) – mosaic of original 1°×1° tiles on their own 1\" grid, clipped to "
                   f"{[round(v, 6) for v in dem_bounds]} without resampling; open-sea cells with no published tile are "
                   "no data. Imagery: Sentinel-2 L2A true colour mosaic (display only)."),
        "horizontal_crs": "EPSG:4326",
        "vertical_datum": "EGM2008 (orthometric heights, per product specification)",
        "elevation": dem.name,
        "imagery": img.name,
        "derived_imagery": "hillshade",
        "resolution_m": 30,
        "acquisition_date": "2011–2015 (TanDEM-X acquisitions)",
        "accuracy": {
            "surface_type": "DSM – includes buildings and vegetation (not a bare-earth DTM)",
            "product_spec_absolute_vertical_le90_m": 4,
            "spec_note": "Target specification from the Copernicus DEM product documentation. NOT validated for this area.",
            "local_validation": "none",
        },
        "license": {
            "name": "Copernicus DEM licence – GLO-30 public: free of charge, worldwide, for any purpose, attribution required",
            "attribution": ("© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by "
                            "the European Union and ESA; all rights reserved · Contains modified Copernicus Sentinel data 2026"),
            "offline_storage_allowed": True,
        },
        "sources": dem_sources,
        "imagery_source": {
            "product": "Sentinel-2 L2A true colour (TCI) mosaic",
            "resolution_m": 10,
            "crs": str(rasterio.open(img).crs),
            "scenes": [{k: s[k] for k in ("id", "date", "grid", "cloud_cover", "href", "sha256")} for s in fetched],
            "processing": ("scene windows copied from the public COGs; mosaic on one 10 m grid: same-zone scenes without "
                           "resampling, other-zone scenes reprojected (bilinear); earlier scenes in the list win, later "
                           "ones fill gaps (deployment/datasets/build_region.py)"),
            "licence": "Copernicus Sentinel data – free, full and open (offline storage allowed)",
            "attribution": "Contains modified Copernicus Sentinel data 2026",
            "geometric_accuracy_note": "Sentinel-2 L2A absolute geolocation spec ~ 1 pixel (10 m); not validated locally",
        },
        "bbox": list(bbox),
    }
    (dest / "dataset.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("dataset written:", dest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
