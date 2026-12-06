"""Backend-authoritative measurements.

Every result carries value, unit, method, dataset reference, CRS context and
quality status. Elevations come from the original elevation raster (bilinear
interpolation), never from the rendering mesh.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from pyproj import Transformer

from app.models import orm
from app.services.datasets.raster import RasterHandle
from app.services.geometry.core import GEOD, WGS84, resolve_crs

_ECEF = Transformer.from_crs(resolve_crs("EPSG:4979"), resolve_crs("EPSG:4978"), always_xy=True)


class MeasurementError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Context:
    dataset: orm.Dataset | None
    handle: RasterHandle | None

    def quality_status(self) -> str:
        if self.dataset is None:
            return "NO_DATASET"
        return self.dataset.status

    def meta(self) -> dict:
        d = self.dataset
        return {
            "dataset_id": d.id if d else None,
            "dataset_version": d.version if d else None,
            "quality_status": self.quality_status(),
            "crs_context": {
                "input_crs": WGS84,
                "geodesic_ellipsoid": "WGS84",
                "dataset_horizontal_crs": d.horizontal_crs if d else None,
                "vertical_datum": d.vertical_datum if d else None,
            },
            "uncertainty": (d.accuracy or None) if d else None,
        }


@dataclass
class Result:
    value: float | None
    unit: str
    method: str
    ctx: Context
    details: dict = field(default_factory=dict)
    warnings: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "value": self.value,
            "unit": self.unit,
            "method": self.method,
            **self.ctx.meta(),
            "details": self.details,
            "warnings": self.warnings,
        }


def _validate_lonlat(lon: float, lat: float) -> None:
    if not (math.isfinite(lon) and math.isfinite(lat)) or not (-180 <= lon <= 180 and -90 <= lat <= 90):
        raise MeasurementError("invalid_coordinate", f"קואורדינטה לא תקינה: ({lon}, {lat})")


def _require_elevation(ctx: Context, lon: float, lat: float) -> float:
    if ctx.handle is None:
        raise MeasurementError(
            "no_elevation_dataset",
            "אין מודל גובה מקומי לאזור זה – לא ניתן לחשב גובה. יש להתקין מאגר נתוני גובה",
        )
    s = ctx.handle.sample_bilinear(lon, lat)
    if s.elevation is None:
        msg = "הנקודה מחוץ לכיסוי מודל הגובה" if s.status == "OUTSIDE_COVERAGE" else "אין ערך גובה (NoData) בנקודה"
        raise MeasurementError(s.status.lower(), f"{msg}: ({lon:.6f}, {lat:.6f})")
    return s.elevation


def elevation(ctx: Context, lon: float, lat: float) -> Result:
    _validate_lonlat(lon, lat)
    h = _require_elevation(ctx, lon, lat)
    r = Result(h, "m", "raster_bilinear_original_dem", ctx, {"lon": lon, "lat": lat})
    if ctx.dataset and ctx.dataset.status == "DEMO":
        r.warnings.append("נתוני DEMO סינתטיים – אינם מייצגים שטח אמיתי")
    return r


def geodesic_distance(points: list[tuple[float, float]]) -> tuple[float, list[float]]:
    segs = []
    for (lon1, lat1), (lon2, lat2) in zip(points, points[1:], strict=False):
        _az1, _az2, d = GEOD.inv(lon1, lat1, lon2, lat2)
        segs.append(float(d))
    return sum(segs), segs


def _ecef(lon: float, lat: float, h: float) -> tuple[float, float, float]:
    return _ECEF.transform(lon, lat, h)


def distance(ctx: Context, points: list[tuple[float, float]], mode: str) -> Result:
    if len(points) < 2:
        raise MeasurementError("too_few_points", "נדרשות לפחות שתי נקודות למדידת מרחק")
    for lon, lat in points:
        _validate_lonlat(lon, lat)

    total, segs = geodesic_distance(points)
    if mode == "horizontal":
        return Result(
            total, "m", "geodesic_wgs84_karney", ctx,
            {"segments_m": segs, "vertex_count": len(points)},
        )

    if mode == "straight_3d":
        hs = [_require_elevation(ctx, lon, lat) for lon, lat in points]
        segs3d = []
        for (p, hp), (q, hq) in zip(zip(points, hs, strict=True), list(zip(points, hs, strict=True))[1:], strict=False):
            a, b = _ecef(*p, hp), _ecef(*q, hq)
            segs3d.append(math.dist(a, b))
        r = Result(
            sum(segs3d), "m", "ecef_chord_with_dem_heights", ctx,
            {"segments_m": segs3d, "vertex_elevations_m": hs, "horizontal_m": total},
        )
        r.warnings.append(
            "גבהי DEM משמשים כגובה אליפסואידי בקירוב; ההפרש זניח למרחקים קצרים אך אינו מתוקן לגאואיד"
        )
        return r

    if mode == "surface":
        if ctx.handle is None or ctx.dataset is None:
            _require_elevation(ctx, *points[0])
        step = max(float(ctx.dataset.resolution_m or 30.0), 1.0)
        surface = 0.0
        samples = 0
        for (lon1, lat1), (lon2, lat2) in zip(points, points[1:], strict=False):
            az, _baz, d = GEOD.inv(lon1, lat1, lon2, lat2)
            n = max(1, math.ceil(d / step))
            prev = (lon1, lat1, _require_elevation(ctx, lon1, lat1))
            for i in range(1, n + 1):
                if i == n:
                    lon, lat = lon2, lat2
                else:
                    lon, lat, _ = GEOD.fwd(lon1, lat1, az, d * i / n)
                cur = (lon, lat, _require_elevation(ctx, lon, lat))
                _a, _b, dh = GEOD.inv(prev[0], prev[1], cur[0], cur[1])
                surface += math.hypot(dh, cur[2] - prev[2])
                prev = cur
                samples += 1
        return Result(
            surface, "m", "dem_profile_sampling_geodesic", ctx,
            {"horizontal_m": total, "sample_step_m": step, "samples": samples},
        )

    raise MeasurementError("bad_mode", f"סוג מדידה לא נתמך: {mode}")


MAX_PROFILE_SAMPLES = 4000


def profile(ctx: Context, points: list[tuple[float, float]]) -> Result:
    """Elevation profile along a path, sampled from the original DEM at its resolution.

    Returns samples (distance along, lon, lat, elevation) and, for every interval between
    consecutive samples, the signed slope in percent (positive = uphill in drawing direction).
    """
    if len(points) < 2:
        raise MeasurementError("too_few_points", "נדרשות לפחות שתי נקודות לפרופיל")
    for lon, lat in points:
        _validate_lonlat(lon, lat)
    if ctx.handle is None or ctx.dataset is None:
        _require_elevation(ctx, *points[0])
    total, _ = geodesic_distance(points)
    step = max(float(ctx.dataset.resolution_m or 30.0), 1.0)
    step = max(step, total / MAX_PROFILE_SAMPLES)
    samples: list[dict] = []
    along = 0.0
    for i, ((lon1, lat1), (lon2, lat2)) in enumerate(zip(points, points[1:], strict=False)):
        az, _baz, d = GEOD.inv(lon1, lat1, lon2, lat2)
        n = max(1, math.ceil(d / step))
        for k in range(0 if i == 0 else 1, n + 1):
            if k == n:
                lon, lat = lon2, lat2
            elif k == 0:
                lon, lat = lon1, lat1
            else:
                lon, lat, _ = GEOD.fwd(lon1, lat1, az, d * k / n)
            samples.append({"d": along + d * k / n, "lon": lon, "lat": lat, "h": _require_elevation(ctx, lon, lat)})
        along += d
    slopes = []
    for a, b in zip(samples, samples[1:], strict=False):
        dd = b["d"] - a["d"]
        slopes.append((b["h"] - a["h"]) / dd * 100.0 if dd > 0 else 0.0)
    abs_slopes = [abs(s) for s in slopes]
    return Result(
        max(abs_slopes) if abs_slopes else 0.0, "percent", "dem_profile_sampling_geodesic", ctx,
        {
            "samples": samples,
            "segment_slopes_percent": slopes,
            "max_abs_slope_percent": max(abs_slopes) if abs_slopes else 0.0,
            "mean_abs_slope_percent": sum(abs_slopes) / len(abs_slopes) if abs_slopes else 0.0,
            "length_m": total,
            "sample_step_m": step,
            "min_elevation_m": min(s["h"] for s in samples),
            "max_elevation_m": max(s["h"] for s in samples),
        },
    )


def slope(ctx: Context, a: tuple[float, float], b: tuple[float, float]) -> Result:
    _validate_lonlat(*a)
    _validate_lonlat(*b)
    ha = _require_elevation(ctx, *a)
    hb = _require_elevation(ctx, *b)
    az, _baz, d = GEOD.inv(a[0], a[1], b[0], b[1])
    if d == 0:
        raise MeasurementError("zero_distance", "הנקודות זהות – לא ניתן לחשב שיפוע")
    dh = hb - ha
    pct = dh / d * 100.0
    deg = math.degrees(math.atan2(dh, d))
    direction = "UPHILL" if dh > 0 else ("DOWNHILL" if dh < 0 else "FLAT")
    return Result(
        pct, "percent", "average_slope_endpoints_dem", ctx,
        {
            "slope_percent": pct,
            "slope_degrees": deg,
            "direction": direction,
            "horizontal_distance_m": d,
            "azimuth_deg": (az + 360) % 360,
            "elevation_a_m": ha,
            "elevation_b_m": hb,
            "elevation_difference_m": dh,
        },
    )
