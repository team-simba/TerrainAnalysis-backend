"""Raster access for terrain datasets: authoritative sampling + visual tiles.

Authoritative elevation values are read from the ORIGINAL elevation raster
(bilinear interpolation between source pixel centres). Tiles produced here
are resampled for visualization only and must never be used for measurement.
"""

from __future__ import annotations

import io
import math
import threading
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter
from pyproj import Transformer
from rasterio.enums import MaskFlags
from rasterio.transform import Affine
from rasterio.warp import Resampling, reproject, transform_bounds
from rasterio.windows import Window

from app.services.geometry.core import WGS84, resolve_crs


@dataclass
class ElevationSample:
    lon: float
    lat: float
    elevation: float | None  # None == NoData / outside coverage
    status: str  # OK | NODATA | OUTSIDE_COVERAGE
    pixel: tuple[float, float] | None = None


class RasterHandle:
    """Thread-safe wrapper around an open rasterio dataset."""

    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self._ds = rasterio.open(path)
        self.crs = self._ds.crs
        self.transform: Affine = self._ds.transform
        self.width = self._ds.width
        self.height = self._ds.height
        self.nodata = self._ds.nodata
        self.count = self._ds.count
        self.bounds_wgs84 = transform_bounds(self.crs, WGS84, *self._ds.bounds, densify_pts=21)
        self._to_src = Transformer.from_crs(resolve_crs(WGS84), self.crs, always_xy=True)
        # display reads: the base raster plus its overviews (reduced-resolution copies inside the file)
        self.overview_factors: list[int] = list(self._ds.overviews(1))
        # "no data" as an internal mask (optimized JPEG imagery) instead of a nodata value
        self._has_mask = self.nodata is None and MaskFlags.per_dataset in self._ds.mask_flag_enums[0]
        self._ovr: dict[int, rasterio.DatasetReader] = {}

    def close(self) -> None:
        with self._lock:
            for d in self._ovr.values():
                d.close()
            self._ovr.clear()
            self._ds.close()

    # --- authoritative sampling -------------------------------------------------
    def sample_bilinear(self, lon: float, lat: float) -> ElevationSample:
        x, y = self._to_src.transform(lon, lat)
        col_f, row_f = ~self.transform @ (x, y)
        # pixel centres sit at (i + 0.5); shift to centre-based coordinates
        cx, cy = col_f - 0.5, row_f - 0.5
        if cx < -0.5 or cy < -0.5 or cx > self.width - 0.5 or cy > self.height - 0.5:
            return ElevationSample(lon, lat, None, "OUTSIDE_COVERAGE")
        c0 = int(min(max(math.floor(cx), 0), self.width - 1))
        r0 = int(min(max(math.floor(cy), 0), self.height - 1))
        c1 = min(c0 + 1, self.width - 1)
        r1 = min(r0 + 1, self.height - 1)
        with self._lock:
            win = Window(c0, r0, c1 - c0 + 1, r1 - r0 + 1)
            block = self._ds.read(1, window=win, masked=True).astype("float64")
        if np.ma.is_masked(block) and block.mask.any():
            return ElevationSample(lon, lat, None, "NODATA", (col_f, row_f))
        vals = np.asarray(block)
        if vals.shape != (2, 2):
            vals = np.pad(vals, ((0, 2 - vals.shape[0]), (0, 2 - vals.shape[1])), mode="edge")
        fx = min(max(cx - c0, 0.0), 1.0)
        fy = min(max(cy - r0, 0.0), 1.0)
        top = vals[0, 0] * (1 - fx) + vals[0, 1] * fx
        bottom = vals[1, 0] * (1 - fx) + vals[1, 1] * fx
        value = float(top * (1 - fy) + bottom * fy)
        if not math.isfinite(value):
            return ElevationSample(lon, lat, None, "NODATA", (col_f, row_f))
        return ElevationSample(lon, lat, value, "OK", (col_f, row_f))

    # --- visualization tiles ----------------------------------------------------
    # Display reads never load a whole raster: each tile reads only its window, from the coarsest level (base or
    # overview) that is still at least as fine as the tile needs – so a tile costs about the same for any area size.

    def _level(self, needed_px: float) -> tuple[rasterio.DatasetReader, int | None]:
        """Dataset of the coarsest level whose pixel is ≤ ``needed_px`` (source CRS units); None = base."""
        factor = needed_px / max(abs(self.transform.a), 1e-12)
        idx = None
        for i, f in enumerate(self.overview_factors):
            if f <= factor:
                idx = i
        if idx is None:
            return self._ds, None
        if idx not in self._ovr:
            self._ovr[idx] = rasterio.open(self.path, overview_level=idx)
        return self._ovr[idx], idx

    def _read(self, ds: rasterio.DatasetReader, band: int, c0: int, r0: int, c1: int, r1: int) -> np.ndarray:
        """Window [c0, c1) × [r0, r1) of a band as float32, NoData → NaN."""
        win = Window(c0, r0, c1 - c0, r1 - r0)
        with self._lock:
            arr = ds.read(band, window=win).astype("float32")
            mask = ds.read_masks(band, window=win) if self._has_mask else None
        if self.nodata is not None:
            arr[arr == self.nodata] = np.nan
        if mask is not None:
            arr[mask == 0] = np.nan
        return arr

    def _px_size(self, west: float, south: float, east: float, north: float, n: int) -> float:
        """Pixel size of an n-pixel tile, in source CRS units."""
        sw, ss, se, sn = transform_bounds(WGS84, self.crs, west, south, east, north, densify_pts=5)
        return min(se - sw, sn - ss) / max(n, 1)

    def value_range(self) -> tuple[float, float]:
        """2nd–98th percentile of band 1 (for display tinting only), from the coarsest level."""
        if not hasattr(self, "_range"):
            ds = self._ds
            if self.overview_factors:
                ds, _ = self._level(float("inf"))
            arr = self._read(ds, 1, 0, 0, ds.width, ds.height)
            sample = arr[:: max(1, arr.shape[0] // 512), :: max(1, arr.shape[1] // 512)]
            finite = sample[np.isfinite(sample)]
            self._range = (float(np.percentile(finite, 2)), float(np.percentile(finite, 98))) if finite.size else (0.0, 1.0)
        return self._range

    def intersects_with_margin(self, west: float, south: float, east: float, north: float, margin_m: float) -> bool:
        w, s, e, n = self.bounds_wgs84
        dlat = margin_m / 110_574.0
        dlon = margin_m / (111_320.0 * max(math.cos(math.radians((s + n) / 2)), 0.05))
        return not (east < w - dlon or west > e + dlon or north < s - dlat or south > n + dlat)

    def heightmap_grid(self, west: float, south: float, east: float, north: float, size: int,
                       fade_m: float) -> np.ndarray:
        """Display heights sampled exactly at the tile's grid points (edges included).

        Inside the DEM: bilinear values. Outside: the nearest edge value faded smoothly to 0
        over ``fade_m`` metres. The result is one continuous surface, so neighbouring tiles always
        agree at their seams (no vertical "walls" at the coverage boundary). Display only.
        """
        lons = np.linspace(west, east, size)
        lats = np.linspace(north, south, size)
        lon_g, lat_g = np.meshgrid(lons, lats)
        x, y = self._to_src.transform(lon_g.ravel(), lat_g.ravel())
        ds, _ = self._level(self._px_size(west, south, east, north, size - 1))
        tr, width, height = ds.transform, ds.width, ds.height
        inv = ~tr
        col = inv.a * np.asarray(x) + inv.b * np.asarray(y) + inv.c - 0.5
        row = inv.d * np.asarray(x) + inv.e * np.asarray(y) + inv.f - 0.5
        cc = np.clip(col, 0, width - 1)
        rr = np.clip(row, 0, height - 1)
        c0 = np.floor(cc).astype(np.int64)
        r0 = np.floor(rr).astype(np.int64)
        c1 = np.minimum(c0 + 1, width - 1)
        r1 = np.minimum(r0 + 1, height - 1)
        fx = cc - c0
        fy = rr - r0
        # only the window the tile touches
        wc0, wr0 = int(c0.min()), int(r0.min())
        band = self._read(ds, 1, wc0, wr0, int(c1.max()) + 1, int(r1.max()) + 1)
        c0, c1, r0, r1 = c0 - wc0, c1 - wc0, r0 - wr0, r1 - wr0
        v00, v01 = band[r0, c0], band[r0, c1]
        v10, v11 = band[r1, c0], band[r1, c1]
        top = v00 * (1 - fx) + v01 * fx
        bottom = v10 * (1 - fx) + v11 * fx
        vals = np.nan_to_num(top * (1 - fy) + bottom * fy, nan=0.0)
        # metric distance outside the raster (pixels outside × pixel size)
        if self.crs.is_geographic:
            px_x = abs(tr.a) * 111_320.0 * np.cos(np.radians(lat_g.ravel()))
            px_y = abs(tr.e) * 110_574.0
        else:
            px_x, px_y = abs(tr.a), abs(tr.e)
        d = np.hypot((col - cc) * px_x, (row - rr) * px_y)
        t = np.clip(1.0 - d / fade_m, 0.0, 1.0)
        weight = t * t * (3.0 - 2.0 * t)  # smoothstep
        return (vals * weight).reshape(size, size).astype("float32")

    def intersects(self, west: float, south: float, east: float, north: float) -> bool:
        w, s, e, n = self.bounds_wgs84
        return not (east < w or west > e or north < s or south > n)

    def render_grid(
        self, west: float, south: float, east: float, north: float, size: int, band: int = 1,
        edge_aligned: bool = True,
    ) -> np.ndarray:
        """Resample a band to a size×size EPSG:4326 grid (NaN where no data)."""
        dst = np.full((size, size), np.nan, dtype="float32")
        if edge_aligned:
            # sample points lie exactly on tile edges (heightmap convention)
            px = (east - west) / (size - 1)
            py = (north - south) / (size - 1)
            dst_transform = Affine(px, 0, west - px / 2, 0, -py, north + py / 2)
        else:
            dst_transform = Affine((east - west) / size, 0, west, 0, -(north - south) / size, north)
        need = self._px_size(west, south, east, north, size)
        ds, _ = self._level(need)
        # source window covering the tile, clipped to the raster; the margin covers the resampling kernel, which
        # GDAL widens by the reduction ratio when downsampling
        pad = 2 + 2 * math.ceil(need / abs(ds.transform.a))
        sw, ss, se, sn = transform_bounds(WGS84, self.crs, west, south, east, north, densify_pts=5)
        inv = ~ds.transform
        cols, rows = zip(*(inv * (px_, py_) for px_, py_ in ((sw, ss), (sw, sn), (se, ss), (se, sn))), strict=True)
        c0, c1 = max(int(math.floor(min(cols))) - pad, 0), min(int(math.ceil(max(cols))) + pad, ds.width)
        r0, r1 = max(int(math.floor(min(rows))) - pad, 0), min(int(math.ceil(max(rows))) + pad, ds.height)
        if c1 <= c0 or r1 <= r0:
            return dst
        src = self._read(ds, band, c0, r0, c1, r1)
        reproject(
            source=src,
            destination=dst,
            src_transform=ds.window_transform(Window(c0, r0, c1 - c0, r1 - r0)),
            src_crs=self.crs,
            src_nodata=np.nan,
            dst_transform=dst_transform,
            dst_crs=WGS84,
            dst_nodata=np.nan,
            resampling=Resampling.bilinear,
        )
        return dst


def geographic_tile_bounds(z: int, x: int, y: int) -> tuple[float, float, float, float]:
    """Bounds of a Cesium GeographicTilingScheme tile (2×1 tiles at level 0)."""
    size = 180.0 / (2**z)
    west = -180.0 + x * size
    north = 90.0 - y * size
    return west, north - size, west + size, north


# Outside the DEM the displayed surface fades from the edge height to 0 over this distance (display only).
EDGE_FADE_M = 3000.0


def heightmap_tile(handle: RasterHandle | None, z: int, x: int, y: int, size: int) -> bytes:
    west, south, east, north = geographic_tile_bounds(z, x, y)
    if handle is None or not handle.intersects_with_margin(west, south, east, north, EDGE_FADE_M):
        return np.zeros(size * size, dtype="<f4").tobytes()
    grid = handle.heightmap_grid(west, south, east, north, size, EDGE_FADE_M)
    return grid.astype("<f4").tobytes()


def _hillshade(elev: np.ndarray, px_x_m: float, px_y_m: float) -> np.ndarray:
    gy, gx = np.gradient(elev, px_y_m, px_x_m)
    slope = np.pi / 2 - np.arctan(np.hypot(gx, gy))
    aspect = np.arctan2(-gx, gy)
    az, alt = np.radians(315), np.radians(45)
    shade = np.sin(alt) * np.sin(slope) + np.cos(alt) * np.cos(slope) * np.cos(az - aspect)
    return np.clip(shade, 0, 1)


_TRANSPARENT: bytes | None = None


def transparent_tile(size: int = 256) -> bytes:
    global _TRANSPARENT
    if _TRANSPARENT is None:
        _TRANSPARENT = _png(Image.new("RGBA", (size, size), (0, 0, 0, 0)))
    return _TRANSPARENT


def _png(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="PNG", optimize=False)
    return buf.getvalue()


def hillshade_tile(handle: RasterHandle, z: int, x: int, y: int, size: int = 256,
                   watermark: str | None = None) -> bytes | None:
    """Shaded-relief image derived from the elevation raster (NOT a photograph).

    Hypsometric tint spans the dataset's own 2nd–98th elevation percentiles.
    """
    west, south, east, north = geographic_tile_bounds(z, x, y)
    if not handle.intersects(west, south, east, north):
        return None
    elev = handle.render_grid(west, south, east, north, size, edge_aligned=False)
    valid = np.isfinite(elev)
    rgba = np.zeros((size, size, 4), dtype="uint8")
    if valid.any():
        lat_c = (north + south) / 2
        px_x = (east - west) / size * 111_320 * math.cos(math.radians(lat_c))
        px_y = (north - south) / size * 110_574
        filled = np.where(valid, elev, np.nanmean(elev))
        shade = _hillshade(filled, px_x, px_y)
        lo, hi = handle.value_range()
        t = np.clip((filled - lo) / max(hi - lo, 1.0), 0, 1)
        base = np.stack([110 + 90 * t, 140 + 50 * t, 90 + 60 * t], axis=-1)
        rgb = base * (0.45 + 0.55 * shade[..., None])
        rgba[..., :3] = np.clip(rgb, 0, 255).astype("uint8")
        rgba[..., 3] = np.where(valid, 255, 0)
    img = Image.fromarray(rgba, mode="RGBA")
    if watermark:
        draw = ImageDraw.Draw(img)
        for i in range(0, size, 128):
            draw.text((i + 8, i + 8), watermark, fill=(255, 255, 255, 140))
    return _png(img)


def demo_imagery_tile(handle: RasterHandle, z: int, x: int, y: int, size: int = 256) -> bytes | None:
    """Synthetic hillshade imagery for DEMO datasets (watermarked)."""
    return hillshade_tile(handle, z, x, y, size, watermark="DEMO")


# --- blurred surround (display only) ---------------------------------------------------------------

SURROUND_EXPAND = 1.5  # surround reaches this many coverage widths / heights beyond each side
SURROUND_CORE_PX = 384
SURROUND_STYLE = 2  # bump when the look changes (cached images are keyed by it)


def surround_bounds(cov: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    w, s, e, n = cov
    dx, dy = (e - w) * SURROUND_EXPAND, (n - s) * SURROUND_EXPAND
    return (max(-180.0, w - dx), max(-90.0, s - dy), min(180.0, e + dx), min(90.0, n + dy))


def surround_image(handle: RasterHandle, cov: tuple[float, float, float, float]) -> bytes:
    """A heavily blurred, slightly washed-out picture that continues the imagery beyond its edges.

    DISPLAY ONLY – it only fills the frame around the real data so the map has no hard edge. It is built from the
    real imagery by mirroring it outwards and blurring it so strongly that it reads as "not real terrain"; it is never
    a data source (no heights, no measurements)."""
    w, s, e, n = cov
    core = SURROUND_CORE_PX
    bands = [1, 2, 3] if handle.count >= 3 else [1]
    chans = [handle.render_grid(w, s, e, n, core, band=b, edge_aligned=False) for b in bands]
    stack = np.stack(chans if len(chans) == 3 else chans * 3, axis=-1)
    # fill holes (no data) with the mean colour so the mirror does not spread black
    mean = np.nanmean(stack.reshape(-1, 3), axis=0)
    stack = np.where(np.isfinite(stack), stack, mean)
    pad = int(round(core * SURROUND_EXPAND))
    # continue every edge outwards (no mirrored copies of real features), then blur more the further out it is
    big = np.pad(stack, ((pad, pad), (pad, pad), (0, 0)), mode="edge")
    img = Image.fromarray(np.clip(big, 0, 255).astype("uint8"), mode="RGB")
    img = img.resize((img.width // 2, img.height // 2), Image.BILINEAR)
    near = img.filter(ImageFilter.GaussianBlur(radius=16))
    far = img.filter(ImageFilter.GaussianBlur(radius=48))
    hw, hp = img.width, pad // 2
    yy, xx = np.mgrid[0:hw, 0:hw]
    out_x = np.maximum(np.maximum(hp - xx, xx - (hw - hp)), 0)
    out_y = np.maximum(np.maximum(hp - yy, yy - (hw - hp)), 0)
    dist = np.sqrt(out_x.astype("float32") ** 2 + out_y.astype("float32") ** 2) / max(hp, 1)
    mask = Image.fromarray((np.clip(dist * 3.5, 0, 1) * 255).astype("uint8"), mode="L")
    img = Image.composite(far, near, mask)
    img = ImageEnhance.Color(img).enhance(0.85)
    img = ImageEnhance.Brightness(img).enhance(0.94)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=80)
    return buf.getvalue()


def raster_imagery_tile(handle: RasterHandle, z: int, x: int, y: int, size: int = 256) -> bytes | None:
    """Imagery tile from an orthophoto GeoTIFF (1 band grey or ≥3 bands RGB)."""
    west, south, east, north = geographic_tile_bounds(z, x, y)
    if not handle.intersects(west, south, east, north):
        return None
    bands = [1, 2, 3] if handle.count >= 3 else [1]
    chans = [handle.render_grid(west, south, east, north, size, band=b, edge_aligned=False) for b in bands]
    stack = np.stack(chans if len(chans) == 3 else chans * 3, axis=-1)
    valid = np.isfinite(stack).all(axis=-1)
    rgb = np.clip(np.nan_to_num(stack), 0, 255).astype("uint8")
    if valid.all():
        # fully inside the imagery: JPEG is several times lighter than PNG (display only)
        buf = io.BytesIO()
        Image.fromarray(rgb, mode="RGB").save(buf, format="JPEG", quality=88)
        return buf.getvalue()
    rgba = np.zeros((size, size, 4), dtype="uint8")
    rgba[..., :3] = rgb
    rgba[..., 3] = np.where(valid, 255, 0)
    return _png(Image.fromarray(rgba, mode="RGBA"))


# Rendering of display tiles – bump when tiles would look different, so cached tiles are not reused.
TILE_STYLE = 1
IMAGERY_TILE_PX = 256


def imagery_max_level(handle: RasterHandle) -> int:
    """Deepest tile level that still adds detail: its pixel is about the imagery's own pixel. Deeper levels only
    magnify (the map shows them by enlarging this level – same picture, no extra requests)."""
    px = abs(handle.transform.a)
    px_deg = px if handle.crs.is_geographic else px / 111_320.0
    return max(0, round(math.log2(180.0 / (IMAGERY_TILE_PX * px_deg))))


def tile_media_type(data: bytes) -> str:
    return "image/jpeg" if data[:2] == bytes((0xFF, 0xD8)) else "image/png"
