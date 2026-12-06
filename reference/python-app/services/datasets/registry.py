"""Dataset registry.

Datasets live in ``data/datasets/<folder>/`` with a ``dataset.json`` manifest.
The backend only reads files from its own datasets directory; browsers never
supply file paths.
"""

from __future__ import annotations

import hashlib
import json
import logging
import threading
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin
from shapely.geometry import box
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import orm
from app.services.datasets.raster import RasterHandle
from app.services.geometry import core

log = logging.getLogger(__name__)

STATUSES = {"DEMO", "UNVERIFIED", "VERIFIED"}
DEMO_DATASET_ID = "demo-synthetic-terrain"

_handles: dict[str, RasterHandle] = {}
_handles_lock = threading.Lock()


class DatasetError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _safe_child(base: Path, rel: str) -> Path:
    # stored paths are "/"-separated; one registered on Windows ("\\") still resolves on a Linux server
    p = (base / rel.replace("\\", "/")).resolve()
    if base.resolve() not in p.parents:
        raise DatasetError("path_outside_datasets", f"נתיב קובץ מחוץ לתיקיית הנתונים: {rel}")
    return p


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def get_handle(datasets_dir: Path, ds: orm.Dataset, kind: str = "elevation") -> RasterHandle | None:
    rel = ds.elevation_path if kind == "elevation" else ds.imagery_path
    if not rel:
        return None
    key = f"{ds.id}:{ds.version}:{kind}"
    with _handles_lock:
        h = _handles.get(key)
        if h is None:
            path = _safe_child(datasets_dir, rel)
            if not path.exists():
                raise DatasetError("dataset_file_missing", f"קובץ הנתונים חסר: {rel}")
            h = RasterHandle(path)
            _handles[key] = h
        return h


# Map tiles ask for their dataset on every request; with a remote database (~150 ms a round trip) that read is cached
# for a short while. Datasets only change on a scan / start-up / restore, which clear the cache (close_all_handles).
_DS_TTL_S = 30.0
_ds_cache: dict[str, tuple[float, orm.Dataset]] = {}


def dataset_for_tiles(session: Session, dataset_id: str) -> orm.Dataset | None:
    import time

    hit = _ds_cache.get(dataset_id)
    if hit and time.monotonic() - hit[0] < _DS_TTL_S:
        return hit[1]
    d = session.get(orm.Dataset, dataset_id)
    if d is not None:
        _ds_cache[dataset_id] = (time.monotonic(), d)
    return d


def close_all_handles() -> None:
    _ds_cache.clear()
    with _handles_lock:
        for h in _handles.values():
            h.close()
        _handles.clear()


def register_from_manifest(session: Session, datasets_dir: Path, folder: Path) -> orm.Dataset:
    manifest_path = folder / "dataset.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise DatasetError("bad_manifest", f"קובץ manifest לא תקין ({folder.name}): {exc}") from exc

    status = manifest.get("status", "UNVERIFIED")
    if status not in STATUSES:
        raise DatasetError("bad_status", f"סטטוס לא חוקי: {status}")
    if status == "VERIFIED" and not manifest.get("accuracy", {}).get("validation_report"):
        raise DatasetError(
            "verified_without_evidence",
            "לא ניתן לסמן מאגר כ-VERIFIED ללא accuracy.validation_report",
        )
    derived = manifest.get("derived_imagery")
    if derived not in (None, "hillshade"):
        raise DatasetError("bad_derived_imagery", f"derived_imagery לא נתמך: {derived}")
    if derived and not manifest.get("elevation"):
        raise DatasetError("bad_derived_imagery", "derived_imagery דורש מודל גובה")
    if not manifest.get("vertical_datum") and manifest.get("elevation"):
        log.warning("dataset %s has no vertical datum declared", folder.name)

    rel_folder = folder.resolve().relative_to(datasets_dir.resolve())
    elev_rel = (rel_folder / manifest["elevation"]).as_posix() if manifest.get("elevation") else None
    img_rel = (rel_folder / manifest["imagery"]).as_posix() if manifest.get("imagery") else None

    checksums: dict[str, str] = {}
    coverage_wkt = None
    resolution_m = manifest.get("resolution_m")
    horizontal_crs = manifest.get("horizontal_crs")
    # SHA-256 recorded when the files were prepared (optimize_dataset.py) – used when the size still matches, so a
    # start-up does not read hundreds of MB (a small server has little memory for the page cache); else computed.
    declared = {f.get("file"): f for f in (manifest.get("optimized") or {}).get("files", {}).values() if isinstance(f, dict)}
    for rel in (elev_rel, img_rel):
        if rel:
            p = _safe_child(datasets_dir, rel)
            if not p.exists():
                raise DatasetError("dataset_file_missing", f"קובץ הנתונים חסר: {rel}")
            d = declared.get(p.name)
            if d and d.get("sha256") and d.get("bytes_after") == p.stat().st_size:
                checksums[rel] = d["sha256"]
            else:
                checksums[rel] = _sha256(p)
    if elev_rel:
        with rasterio.open(_safe_child(datasets_dir, elev_rel)) as src:
            if src.crs is None:
                raise DatasetError("raster_without_crs", "לקובץ הגובה אין CRS מוגדר")
            file_crs = src.crs.to_string()
            if horizontal_crs and core.resolve_crs(horizontal_crs) != core.resolve_crs(file_crs):
                raise DatasetError(
                    "crs_mismatch",
                    f"ה-CRS שהוצהר ({horizontal_crs}) שונה מה-CRS בקובץ ({file_crs})",
                )
            horizontal_crs = horizontal_crs or file_crs
            from rasterio.warp import transform_bounds

            coverage_wkt = box(*transform_bounds(src.crs, core.WGS84, *src.bounds, densify_pts=21)).wkt

    ds_id = manifest.get("id") or folder.name
    ds = session.get(orm.Dataset, ds_id) or orm.Dataset(id=ds_id)
    ds.name = manifest.get("name", folder.name)
    ds.source = manifest.get("source", "")
    ds.version = str(manifest.get("version", "1"))
    ds.status = status
    ds.horizontal_crs = horizontal_crs or "UNKNOWN"
    ds.vertical_datum = manifest.get("vertical_datum")
    ds.coverage_wkt = coverage_wkt
    ds.resolution_m = resolution_m
    ds.accuracy = manifest.get("accuracy", {})
    ds.license = manifest.get("license", {})
    ds.acquisition_date = manifest.get("acquisition_date")
    ds.elevation_path = elev_rel
    ds.imagery_path = img_rel
    ds.derived_imagery = derived
    ds.checksums = checksums
    session.add(ds)
    return ds


def scan_datasets(session: Session, datasets_dir: Path) -> tuple[list[orm.Dataset], list[dict]]:
    datasets_dir.mkdir(parents=True, exist_ok=True)
    registered, errors = [], []
    # folders starting with "_" are not datasets (e.g. "_deleted" – maps removed by the instructor)
    for folder in sorted(p for p in datasets_dir.iterdir() if p.is_dir() and not p.name.startswith("_")):
        if not (folder / "dataset.json").exists():
            continue
        try:
            registered.append(register_from_manifest(session, datasets_dir, folder))
        except DatasetError as exc:
            errors.append({"folder": folder.name, "code": exc.code, "message": exc.message})
    session.commit()
    return registered, errors


def dataset_covers(ds: orm.Dataset, area: orm.SimulationArea) -> bool:
    if not ds.coverage_wkt:
        return False
    from shapely import wkt as swkt

    return swkt.loads(ds.coverage_wkt).covers(swkt.loads(area.coverage_wkt))


def auto_assign_dataset(session: Session, area: orm.SimulationArea) -> orm.Dataset | None:
    """Assign the best covering dataset (VERIFIED > UNVERIFIED > DEMO).

    DEMO datasets are only assigned to areas that come from DEMO fixtures.
    """
    order = {"VERIFIED": 0, "UNVERIFIED": 1, "DEMO": 2}
    candidates = [
        d
        for d in session.scalars(select(orm.Dataset))
        if dataset_covers(d, area) and (d.status != "DEMO" or area.name.startswith("[DEMO]"))
    ]
    candidates.sort(key=lambda d: order.get(d.status, 9))
    if candidates:
        area.dataset_id = candidates[0].id
        area.dataset_version = candidates[0].version
        return candidates[0]
    return None


# --- DEMO dataset ----------------------------------------------------------------

def generate_demo_dataset(datasets_dir: Path, bounds: tuple[float, float, float, float]) -> Path:
    """Write a SYNTHETIC elevation raster for software testing only.

    The terrain is a deterministic sum of Gaussian hills. It does not represent
    any real place and is labelled DEMO everywhere it appears.
    """
    folder = datasets_dir / DEMO_DATASET_ID
    folder.mkdir(parents=True, exist_ok=True)
    west, south, east, north = bounds
    res = 1.0 / 3600.0  # 1 arc-second (~30 m)
    width = int(np.ceil((east - west) / res))
    height = int(np.ceil((north - south) / res))
    lon = west + (np.arange(width) + 0.5) * res
    lat = north - (np.arange(height) + 0.5) * res
    LON, LAT = np.meshgrid(lon, lat)
    rng = np.random.default_rng(20261105)
    elev = np.full(LON.shape, 150.0)
    cx, cy = (west + east) / 2, (south + north) / 2
    span = max(east - west, north - south)
    for _ in range(14):
        hx = cx + (rng.random() - 0.5) * span
        hy = cy + (rng.random() - 0.5) * span
        sigma = span * (0.04 + rng.random() * 0.12)
        amp = 80 + rng.random() * 600
        elev += amp * np.exp(-(((LON - hx) ** 2 + (LAT - hy) ** 2) / (2 * sigma**2)))
    # a valley along the diagonal
    elev -= 120 * np.exp(-(((LON - cx) - (LAT - cy)) ** 2) / (2 * (span * 0.03) ** 2))
    elev = elev.astype("float32")
    path = folder / "demo_dem.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=width,
        height=height,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(west, north, res, res),
        nodata=-9999.0,
        compress="deflate",
    ) as dst:
        dst.write(elev, 1)
        dst.update_tags(DATA_KIND="SYNTHETIC_DEMO", WARNING="NOT REAL TERRAIN")
    manifest = {
        "id": DEMO_DATASET_ID,
        "name": "DEMO – שטח סינתטי לבדיקות תוכנה",
        "source": "Generated by TerrainAnalysis (synthetic Gaussian hills). NOT REAL TERRAIN.",
        "version": "1",
        "status": "DEMO",
        "horizontal_crs": "EPSG:4326",
        "vertical_datum": "SYNTHETIC (none)",
        "elevation": "demo_dem.tif",
        "imagery": None,
        "resolution_m": 30.9,
        "accuracy": {"note": "Synthetic data – no real-world accuracy."},
        "license": {"name": "Generated internally", "offline_storage_allowed": True},
        "acquisition_date": None,
    }
    (folder / "dataset.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return folder
