/**
 * Raster access for terrain datasets: authoritative sampling + visual tiles (port of services/datasets/raster.py).
 *
 * Authoritative elevation values are read from the ORIGINAL elevation raster (bilinear interpolation between source
 * pixel centres). Tiles produced here are resampled for visualization only and must never be used for measurement.
 *
 * Display reads never load a whole raster: each tile reads only its window, from the coarsest level (base or
 * overview) that is still at least as fine as the tile needs – so a tile costs about the same for any area size.
 */
import { fromFile, type GeoTIFF, type GeoTIFFImage } from "geotiff";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { resolveCrs, transformer, geoTiffCrs, WGS84, type Transform } from "../geometry/crs.js";

export type SampleStatus = "OK" | "NODATA" | "OUTSIDE_COVERAGE";

export interface ElevationSample {
  lon: number;
  lat: number;
  elevation: number | null; // null == NoData / outside coverage
  status: SampleStatus;
  pixel: [number, number] | null;
}

export type Bounds = [number, number, number, number]; // west/left, south/bottom, east/right, north/top

/** Python's round() (half to even) – used where the result is an integer that callers depend on. */
function pyRound(x: number): number {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

// --- affine transforms (same arithmetic as the `affine` package) -------------------------------------------------

export class Affine {
  constructor(
    readonly a: number,
    readonly b: number,
    readonly c: number,
    readonly d: number,
    readonly e: number,
    readonly f: number,
  ) {}

  /** (x, y) → (a·x + b·y + c, d·x + e·y + f) */
  apply(x: number, y: number): [number, number] {
    return [x * this.a + y * this.b + this.c, x * this.d + y * this.e + this.f];
  }

  invert(): Affine {
    const det = this.a * this.e - this.b * this.d;
    if (det === 0) throw new Error("degenerate affine transform");
    const idet = 1.0 / det;
    const ra = this.e * idet;
    const rb = -this.b * idet;
    const rd = -this.d * idet;
    const re = this.a * idet;
    return new Affine(ra, rb, -this.c * ra - this.f * rb, rd, re, -this.c * rd - this.f * re);
  }

  /** Transform of a window whose top-left pixel is (col, row). */
  window(col: number, row: number): Affine {
    const [c, f] = this.apply(col, row);
    return new Affine(this.a, this.b, c, this.d, this.e, f);
  }

  /** GDAL geotransform order. */
  toGdal(): number[] {
    return [this.c, this.a, this.b, this.f, this.d, this.e];
  }
}

/** GDALInvGeoTransform (used by the warper – slightly different arithmetic from Affine.invert). */
function invGeoTransform(gt: number[]): number[] {
  if (gt[2] === 0 && gt[4] === 0 && gt[1] !== 0 && gt[5] !== 0) {
    return [-gt[0] / gt[1], 1.0 / gt[1], 0, -gt[3] / gt[5], 0, 1.0 / gt[5]];
  }
  const det = gt[1] * gt[5] - gt[2] * gt[4];
  const inv = 1.0 / det;
  return [
    (gt[2] * gt[3] - gt[0] * gt[5]) * inv,
    gt[5] * inv,
    -gt[2] * inv,
    (-gt[1] * gt[3] + gt[0] * gt[4]) * inv,
    -gt[4] * inv,
    gt[1] * inv,
  ];
}

// --- CRS helpers ---------------------------------------------------------------------------------------------------

function isGeographicCrs(crs: string): boolean {
  const def = resolveCrs(crs);
  return /\+proj=longlat\b/.test(def) || /^\s*(GEOGCS|GEOGCRS)\[/i.test(def);
}

/**
 * Bounds of a box transformed between CRSs, densifying every edge with ``densify`` extra points (GDAL
 * OCTTransformBounds / rasterio transform_bounds, without the antimeridian / pole special cases).
 */
export function transformBounds(
  src: string,
  dst: string,
  left: number,
  bottom: number,
  right: number,
  top: number,
  densify = 21,
): Bounds {
  const tr = transformer(src, dst);
  const n = densify + 1;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (x: number, y: number) => {
    const [ox, oy] = tr(x, y);
    if (!Number.isFinite(ox) || !Number.isFinite(oy)) return;
    if (ox < minX) minX = ox;
    if (ox > maxX) maxX = ox;
    if (oy < minY) minY = oy;
    if (oy > maxY) maxY = oy;
  };
  for (let i = 0; i < n; i++) {
    const t = i / n;
    add(left + (right - left) * t, top); // top edge, west → east
    add(right, top + (bottom - top) * t); // east edge, north → south
    add(right + (left - right) * t, bottom); // bottom edge, east → west
    add(left, bottom + (top - bottom) * t); // west edge, south → north
  }
  if (!Number.isFinite(minX)) throw new Error("transform_bounds: no point could be transformed");
  return [minX, minY, maxX, maxY];
}

// --- the raster handle ---------------------------------------------------------------------------------------------

interface Level {
  image: GeoTIFFImage;
  mask: GeoTIFFImage | null;
  transform: Affine;
  width: number;
  height: number;
}

// libjpeg's YCbCr → RGB tables (jdcolor.c, 16-bit fixed point) – GDAL reads JPEG-in-TIFF as RGB this way
const CR_R = new Int32Array(256);
const CB_B = new Int32Array(256);
const CR_G = new Int32Array(256);
const CB_G = new Int32Array(256);
{
  const FIX = (x: number) => Math.round(x * 65536);
  const HALF = 1 << 15;
  for (let i = 0; i < 256; i++) {
    const x = i - 128;
    CR_R[i] = (FIX(1.402) * x + HALF) >> 16;
    CB_B[i] = (FIX(1.772) * x + HALF) >> 16;
    CR_G[i] = -FIX(0.71414) * x;
    CB_G[i] = -FIX(0.34414) * x + HALF;
  }
}

function ycbcrToRgb(y: ArrayLike<number>, cb: ArrayLike<number>, cr: ArrayLike<number>): Uint8Array[] {
  const n = y.length;
  const r = new Uint8Array(n);
  const g = new Uint8Array(n);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const yy = y[i];
    const cbv = cb[i];
    const crv = cr[i];
    r[i] = Math.min(255, Math.max(0, yy + CR_R[crv]));
    g[i] = Math.min(255, Math.max(0, yy + ((CB_G[cbv] + CR_G[crv]) >> 16)));
    b[i] = Math.min(255, Math.max(0, yy + CB_B[cbv]));
  }
  return [r, g, b];
}

export class RasterHandle {
  readonly crs: string;
  readonly transform: Affine;
  readonly width: number;
  readonly height: number;
  readonly nodata: number | null;
  readonly count: number;
  readonly boundsWgs84: Bounds;
  /** Display reads: the base raster plus its overviews (reduced-resolution copies inside the file). */
  readonly overviewFactors: number[];
  readonly isGeographic: boolean;
  /** "No data" as an internal mask (optimized JPEG imagery) instead of a nodata value. */
  readonly hasMask: boolean;
  private readonly toSrc: Transform;
  private readonly levels: Level[]; // [0] = base, [i + 1] = overview i
  private readonly ycbcr: boolean;
  private range: [number, number] | null = null;

  private constructor(
    readonly path: string,
    private readonly tiff: GeoTIFF,
    init: {
      crs: string;
      transform: Affine;
      nodata: number | null;
      count: number;
      levels: Level[];
      overviewFactors: number[];
      hasMask: boolean;
      ycbcr: boolean;
    },
  ) {
    this.crs = init.crs;
    this.transform = init.transform;
    this.levels = init.levels;
    this.width = init.levels[0].width;
    this.height = init.levels[0].height;
    this.nodata = init.nodata;
    this.count = init.count;
    this.overviewFactors = init.overviewFactors;
    this.hasMask = init.hasMask;
    this.ycbcr = init.ycbcr;
    this.isGeographic = isGeographicCrs(this.crs);
    const [l, b, r, t] = this.bounds();
    this.boundsWgs84 = transformBounds(this.crs, WGS84, l, b, r, t, 21);
    this.toSrc = transformer(WGS84, this.crs);
  }

  static async open(path: string): Promise<RasterHandle> {
    const tiff = await fromFile(path);
    try {
      const n = await tiff.getImageCount();
      const images: GeoTIFFImage[] = [];
      for (let i = 0; i < n; i++) images.push(await tiff.getImage(i));
      const base = images[0];
      const fd = base.fileDirectory;
      const subType = (im: GeoTIFFImage) => Number(im.fileDirectory.getValue("NewSubfileType") ?? 0);
      const isMask = (im: GeoTIFFImage) => (subType(im) & 4) !== 0;
      const overviews = images.slice(1).filter((im) => (subType(im) & 1) !== 0 && !isMask(im));
      const masks = images.filter(isMask);
      const crs = geoTiffCrs(base.getGeoKeys() ?? {});
      const transform = await baseTransform(base);
      const nodataText = fd.hasTag("GDAL_NODATA") ? await fd.loadValue("GDAL_NODATA") : undefined;
      let nodata: number | null = null;
      if (nodataText !== undefined && nodataText !== null) {
        const t = String(nodataText).replace(/\0/g, "").trim().toLowerCase();
        nodata = t === "nan" ? NaN : t === "inf" ? Infinity : t === "-inf" ? -Infinity : Number(t);
      }
      const width = base.getWidth();
      const height = base.getHeight();
      const maskFor = (im: GeoTIFFImage) =>
        masks.find((m) => m.getWidth() === im.getWidth() && m.getHeight() === im.getHeight()) ?? null;
      const level = (im: GeoTIFFImage): Level => {
        const w = im.getWidth();
        const h = im.getHeight();
        const rx = width / w;
        const ry = height / h;
        const t = transform;
        // GDALRescaleGeoTransform: origin kept, pixel size × (base size / overview size)
        return { image: im, mask: maskFor(im), transform: new Affine(t.a * rx, t.b * ry, t.c, t.d * rx, t.e * ry, t.f), width: w, height: h };
      };
      const levels = [level(base), ...overviews.map(level)];
      const photometric = Number(fd.getValue("PhotometricInterpretation"));
      const compression = Number(fd.getValue("Compression"));
      const count = base.getSamplesPerPixel();
      return new RasterHandle(path, tiff, {
        crs,
        transform,
        nodata,
        count,
        levels,
        overviewFactors: overviews.map((im) => pyRound(width / im.getWidth())),
        hasMask: nodata === null && levels[0].mask !== null,
        ycbcr: photometric === 6 && (compression === 7 || compression === 6) && count === 3,
      });
    } catch (err) {
      await tiff.close();
      throw err;
    }
  }

  async close(): Promise<void> {
    await this.tiff.close();
  }

  /** (left, bottom, right, top) in the raster's own CRS. */
  bounds(): Bounds {
    const { a, b, c, d, e, f } = this.transform;
    const w = this.width;
    const h = this.height;
    if (b === 0 && d === 0) return [c, f + e * h, c + a * w, f];
    const xs = [c, c + a * w, c + b * h, c + a * w + b * h];
    const ys = [f, f + d * w, f + e * h, f + d * w + e * h];
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }

  // --- authoritative sampling --------------------------------------------------------------------------------------

  async sampleBilinear(lon: number, lat: number): Promise<ElevationSample> {
    const [x, y] = this.toSrc(lon, lat);
    const [colF, rowF] = this.transform.invert().apply(x, y);
    // pixel centres sit at (i + 0.5); shift to centre-based coordinates
    const cx = colF - 0.5;
    const cy = rowF - 0.5;
    if (cx < -0.5 || cy < -0.5 || cx > this.width - 0.5 || cy > this.height - 0.5) {
      return { lon, lat, elevation: null, status: "OUTSIDE_COVERAGE", pixel: null };
    }
    const c0 = Math.min(Math.max(Math.floor(cx), 0), this.width - 1);
    const r0 = Math.min(Math.max(Math.floor(cy), 0), this.height - 1);
    const c1 = Math.min(c0 + 1, this.width - 1);
    const r1 = Math.min(r0 + 1, this.height - 1);
    const base = this.levels[0];
    const win = [c0, r0, c1 + 1, r1 + 1];
    const block = await this.readSamples(base, [1], win);
    const raw = block[0];
    const ww = c1 - c0 + 1;
    let masked = false;
    if (this.nodata !== null) {
      for (let i = 0; i < raw.length; i++) {
        const v = raw[i];
        if (Number.isNaN(this.nodata) ? Number.isNaN(v) : v === this.nodata) masked = true;
      }
    } else if (this.hasMask && base.mask) {
      const m = (await base.mask.readRasters({ window: win, samples: [0] }))[0] as ArrayLike<number>;
      for (let i = 0; i < m.length; i++) if (m[i] === 0) masked = true;
    }
    if (masked) return { lon, lat, elevation: null, status: "NODATA", pixel: [colF, rowF] };
    // edge padding (numpy pad mode="edge") when the window is 1 pixel wide / high
    const at = (r: number, c: number) => raw[Math.min(r, r1 - r0) * ww + Math.min(c, c1 - c0)];
    const fx = Math.min(Math.max(cx - c0, 0.0), 1.0);
    const fy = Math.min(Math.max(cy - r0, 0.0), 1.0);
    const top = at(0, 0) * (1 - fx) + at(0, 1) * fx;
    const bottom = at(1, 0) * (1 - fx) + at(1, 1) * fx;
    const value = top * (1 - fy) + bottom * fy;
    if (!Number.isFinite(value)) return { lon, lat, elevation: null, status: "NODATA", pixel: [colF, rowF] };
    return { lon, lat, elevation: value, status: "OK", pixel: [colF, rowF] };
  }

  // --- reads ---------------------------------------------------------------------------------------------------------

  /** Native values of the given bands (1-based) in a window [c0, r0, c1, r1); JPEG YCbCr is returned as RGB. */
  private async readSamples(lv: Level, bands: number[], win: number[]): Promise<ArrayLike<number>[]> {
    if (this.ycbcr) {
      const raw = (await lv.image.readRasters({ window: win, samples: [0, 1, 2] })) as unknown as ArrayLike<number>[];
      const rgb = ycbcrToRgb(raw[0], raw[1], raw[2]);
      return bands.map((b) => rgb[b - 1]);
    }
    const res = (await lv.image.readRasters({ window: win, samples: bands.map((b) => b - 1) })) as unknown as ArrayLike<number>[];
    return bands.map((_, i) => res[i]);
  }

  /** Window [c0, c1) × [r0, r1) of bands as float32, NoData → NaN. */
  private async read(lv: Level, bands: number[], c0: number, r0: number, c1: number, r1: number): Promise<Float32Array[]> {
    const win = [c0, r0, c1, r1];
    const raw = await this.readSamples(lv, bands, win);
    const mask = this.hasMask && lv.mask ? ((await lv.mask.readRasters({ window: win, samples: [0] }))[0] as ArrayLike<number>) : null;
    const nd = this.nodata === null ? null : Math.fround(this.nodata);
    return raw.map((src) => {
      const arr = Float32Array.from(src);
      if (nd !== null && !Number.isNaN(nd)) for (let i = 0; i < arr.length; i++) if (arr[i] === nd) arr[i] = NaN;
      if (mask) for (let i = 0; i < arr.length; i++) if (mask[i] === 0) arr[i] = NaN;
      return arr;
    });
  }

  /** Level of the coarsest overview whose pixel is ≤ ``neededPx`` (source CRS units); index null = base. */
  level(neededPx: number): { level: Level; index: number | null } {
    const factor = neededPx / Math.max(Math.abs(this.transform.a), 1e-12);
    let idx: number | null = null;
    this.overviewFactors.forEach((f, i) => {
      if (f <= factor) idx = i;
    });
    return idx === null ? { level: this.levels[0], index: null } : { level: this.levels[idx + 1], index: idx };
  }

  /** Pixel size of an n-pixel tile, in source CRS units. */
  pxSize(west: number, south: number, east: number, north: number, n: number): number {
    const [sw, ss, se, sn] = transformBounds(WGS84, this.crs, west, south, east, north, 5);
    return Math.min(se - sw, sn - ss) / Math.max(n, 1);
  }

  /** 2nd–98th percentile of band 1 (for display tinting only), from the coarsest level. */
  async valueRange(): Promise<[number, number]> {
    if (this.range === null) {
      const lv = this.overviewFactors.length ? this.level(Infinity).level : this.levels[0];
      const [arr] = await this.read(lv, [1], 0, 0, lv.width, lv.height);
      const sy = Math.max(1, Math.floor(lv.height / 512));
      const sx = Math.max(1, Math.floor(lv.width / 512));
      const finite: number[] = [];
      for (let r = 0; r < lv.height; r += sy) {
        for (let c = 0; c < lv.width; c += sx) {
          const v = arr[r * lv.width + c];
          if (Number.isFinite(v)) finite.push(v);
        }
      }
      if (finite.length) {
        const sorted = Float64Array.from(finite).sort();
        // numpy returns the percentile of a float32 array as float32
        this.range = [Math.fround(percentile(sorted, 2)), Math.fround(percentile(sorted, 98))];
      } else this.range = [0.0, 1.0];
    }
    return this.range;
  }

  intersectsWithMargin(west: number, south: number, east: number, north: number, marginM: number): boolean {
    const [w, s, e, n] = this.boundsWgs84;
    const dlat = marginM / 110_574.0;
    const dlon = marginM / (111_320.0 * Math.max(Math.cos((((s + n) / 2) * Math.PI) / 180), 0.05));
    return !(east < w - dlon || west > e + dlon || north < s - dlat || south > n + dlat);
  }

  intersects(west: number, south: number, east: number, north: number): boolean {
    const [w, s, e, n] = this.boundsWgs84;
    return !(east < w || west > e || north < s || south > n);
  }

  /**
   * Display heights sampled exactly at the tile's grid points (edges included), row-major north → south.
   *
   * Inside the DEM: bilinear values. Outside: the nearest edge value faded smoothly to 0 over ``fadeM`` metres. The
   * result is one continuous surface, so neighbouring tiles always agree at their seams. Display only.
   */
  async heightmapGrid(west: number, south: number, east: number, north: number, size: number, fadeM: number): Promise<Float32Array> {
    const lons = linspace(west, east, size);
    const lats = linspace(north, south, size);
    const n = size * size;
    const { level: ds } = this.level(this.pxSize(west, south, east, north, size - 1));
    const tr = ds.transform;
    const inv = tr.invert();
    const width = ds.width;
    const height = ds.height;
    const col = new Float64Array(n);
    const row = new Float64Array(n);
    const cc = new Float64Array(n);
    const rr = new Float64Array(n);
    const c0 = new Int32Array(n);
    const r0 = new Int32Array(n);
    let wc0 = Infinity;
    let wr0 = Infinity;
    let wc1 = -Infinity;
    let wr1 = -Infinity;
    for (let j = 0; j < size; j++) {
      for (let i = 0; i < size; i++) {
        const k = j * size + i;
        const [x, y] = this.toSrc(lons[i], lats[j]);
        col[k] = inv.a * x + inv.b * y + inv.c - 0.5;
        row[k] = inv.d * x + inv.e * y + inv.f - 0.5;
        cc[k] = Math.min(Math.max(col[k], 0), width - 1);
        rr[k] = Math.min(Math.max(row[k], 0), height - 1);
        c0[k] = Math.floor(cc[k]);
        r0[k] = Math.floor(rr[k]);
        wc0 = Math.min(wc0, c0[k]);
        wr0 = Math.min(wr0, r0[k]);
        wc1 = Math.max(wc1, Math.min(c0[k] + 1, width - 1));
        wr1 = Math.max(wr1, Math.min(r0[k] + 1, height - 1));
      }
    }
    // only the window the tile touches
    const [band] = await this.read(ds, [1], wc0, wr0, wc1 + 1, wr1 + 1);
    const bw = wc1 + 1 - wc0;
    const geographic = this.isGeographic;
    const out = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      const a0 = c0[k];
      const b0 = r0[k];
      const a1 = Math.min(a0 + 1, width - 1) - wc0;
      const b1 = Math.min(b0 + 1, height - 1) - wr0;
      const fx = cc[k] - a0;
      const fy = rr[k] - b0;
      const v00 = band[(b0 - wr0) * bw + (a0 - wc0)];
      const v01 = band[(b0 - wr0) * bw + a1];
      const v10 = band[b1 * bw + (a0 - wc0)];
      const v11 = band[b1 * bw + a1];
      const top = v00 * (1 - fx) + v01 * fx;
      const bottom = v10 * (1 - fx) + v11 * fx;
      let val = top * (1 - fy) + bottom * fy;
      if (Number.isNaN(val)) val = 0.0;
      else if (val === Infinity) val = 1.7976931348623157e308;
      else if (val === -Infinity) val = -1.7976931348623157e308;
      // metric distance outside the raster (pixels outside × pixel size)
      let pxX: number;
      let pxY: number;
      if (geographic) {
        const lat = lats[Math.floor(k / size)];
        pxX = Math.abs(tr.a) * 111_320.0 * Math.cos(lat * (Math.PI / 180));
        pxY = Math.abs(tr.e) * 110_574.0;
      } else {
        pxX = Math.abs(tr.a);
        pxY = Math.abs(tr.e);
      }
      const d = Math.hypot((col[k] - cc[k]) * pxX, (row[k] - rr[k]) * pxY);
      const t = Math.min(Math.max(1.0 - d / fadeM, 0.0), 1.0);
      const weight = t * t * (3.0 - 2.0 * t); // smoothstep
      out[k] = val * weight;
    }
    return out;
  }

  /** Resample a band to a size×size EPSG:4326 grid (NaN where no data), row-major north → south. */
  async renderGrid(
    west: number,
    south: number,
    east: number,
    north: number,
    size: number,
    band = 1,
    edgeAligned = true,
  ): Promise<Float32Array> {
    return (await this.renderGridBands(west, south, east, north, size, [band], edgeAligned))[0];
  }

  /**
   * Several bands at once (one window read – JPEG blocks are decoded once). Bilinear resampling as GDAL's warper
   * does it: source positions through an approximate transformer (0.125 px), the kernel widened by the reduction
   * ratio when downsampling, invalid source pixels left out of the weights, and a destination pixel whose source
   * pixel is invalid stays NaN.
   */
  async renderGridBands(
    west: number,
    south: number,
    east: number,
    north: number,
    size: number,
    bands: number[],
    edgeAligned = true,
  ): Promise<Float32Array[]> {
    const dsts = bands.map(() => new Float32Array(size * size).fill(NaN));
    let dstGt: number[];
    if (edgeAligned) {
      // sample points lie exactly on tile edges (heightmap convention)
      const px = (east - west) / (size - 1);
      const py = (north - south) / (size - 1);
      dstGt = [west - px / 2, px, 0, north + py / 2, 0, -py];
    } else {
      dstGt = [west, (east - west) / size, 0, north, 0, -(north - south) / size];
    }
    const need = this.pxSize(west, south, east, north, size);
    const { level: ds } = this.level(need);
    // source window covering the tile, clipped to the raster; the margin covers the resampling kernel, which GDAL
    // widens by the reduction ratio when downsampling
    const pad = 2 + 2 * Math.ceil(need / Math.abs(ds.transform.a));
    const [sw, ss, se, sn] = transformBounds(WGS84, this.crs, west, south, east, north, 5);
    const inv = ds.transform.invert();
    const corners = [
      inv.apply(sw, ss),
      inv.apply(sw, sn),
      inv.apply(se, ss),
      inv.apply(se, sn),
    ];
    const cols = corners.map((p) => p[0]);
    const rows = corners.map((p) => p[1]);
    const c0 = Math.max(Math.floor(Math.min(...cols)) - pad, 0);
    const c1 = Math.min(Math.ceil(Math.max(...cols)) + pad, ds.width);
    const r0 = Math.max(Math.floor(Math.min(...rows)) - pad, 0);
    const r1 = Math.min(Math.ceil(Math.max(...rows)) + pad, ds.height);
    if (c1 <= c0 || r1 <= r0) return dsts;
    const srcs = await this.read(ds, bands, c0, r0, c1, r1);
    const srcGt = ds.transform.window(c0, r0).toGdal();
    warpBilinear(srcs, c1 - c0, r1 - r0, srcGt, this.crs, dsts, size, size, dstGt);
    return dsts;
  }
}

async function baseTransform(im: GeoTIFFImage): Promise<Affine> {
  const fd = im.fileDirectory;
  const mt = fd.hasTag("ModelTransformation") ? ((await fd.loadValue("ModelTransformation")) as ArrayLike<number>) : null;
  let t: Affine;
  if (mt) {
    t = new Affine(mt[0], mt[1], mt[3], mt[4], mt[5], mt[7]);
  } else {
    const scale = (await fd.loadValue("ModelPixelScale")) as ArrayLike<number> | undefined;
    const tie = (await fd.loadValue("ModelTiepoint")) as ArrayLike<number> | undefined;
    if (!scale || !tie) throw new Error("GeoTIFF without georeferencing");
    t = new Affine(scale[0], 0, tie[3] - tie[0] * scale[0], 0, -scale[1], tie[4] + tie[1] * scale[1]);
  }
  const keys = im.getGeoKeys() ?? {};
  if (Number((keys as Record<string, unknown>).GTRasterTypeGeoKey) === 2) {
    // PixelIsPoint: GDAL shifts the origin by half a pixel
    t = new Affine(t.a, t.b, t.c - 0.5 * t.a - 0.5 * t.b, t.d, t.e, t.f - 0.5 * t.d - 0.5 * t.e);
  }
  return t;
}

/** numpy.linspace (the last value is exactly ``stop``). */
function linspace(start: number, stop: number, num: number): Float64Array {
  const out = new Float64Array(num);
  if (num === 1) {
    out[0] = start;
    return out;
  }
  const step = (stop - start) / (num - 1);
  for (let i = 0; i < num; i++) out[i] = i * step + start;
  out[num - 1] = stop;
  return out;
}

/** numpy.percentile, method "linear", of a sorted array. */
function percentile(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  const idx = (q / 100) * (n - 1);
  const lo = Math.floor(idx);
  const hi = Math.min(lo + 1, n - 1);
  const t = idx - lo;
  const a = sorted[lo];
  const b = sorted[hi];
  const diff = b - a;
  return t >= 0.5 ? b - diff * (1 - t) : a + diff * t;
}

/** GDALApproxTransform: dst pixel row → src pixel, linear interpolation where the error stays ≤ maxError. */
function approxRow(xs: Float64Array, y: number, exact: (x: number, y: number) => [number, number], outX: Float64Array, outY: Float64Array, from: number, to: number, maxError: number): void {
  const nPoints = to - from + 1;
  if (nPoints <= 5) {
    for (let i = from; i <= to; i++) [outX[i], outY[i]] = exact(xs[i], y);
    return;
  }
  const mid = from + Math.floor((nPoints - 1) / 2);
  const [x0, y0] = exact(xs[from], y);
  const [xm, ym] = exact(xs[mid], y);
  const [x2, y2] = exact(xs[to], y);
  const span = xs[to] - xs[from];
  const dX = (x2 - x0) / span;
  const dY = (y2 - y0) / span;
  const err = Math.abs(x0 + dX * (xs[mid] - xs[from]) - xm) + Math.abs(y0 + dY * (xs[mid] - xs[from]) - ym);
  if (!(err <= maxError)) {
    approxRow(xs, y, exact, outX, outY, from, mid, maxError);
    approxRow(xs, y, exact, outX, outY, mid, to, maxError);
    return;
  }
  for (let i = from; i <= to; i++) {
    const dx = xs[i] - xs[from];
    outX[i] = x0 + dX * dx;
    outY[i] = y0 + dY * dx;
  }
}

/** GDAL warp, bilinear, float32 with NaN as nodata (rasterio.warp.reproject). */
function warpBilinear(
  srcs: Float32Array[],
  sw: number,
  sh: number,
  srcGt: number[],
  srcCrs: string,
  dsts: Float32Array[],
  dw: number,
  dh: number,
  dstGt: number[],
): void {
  const toSrc = transformer(WGS84, srcCrs);
  const srcInv = invGeoTransform(srcGt);
  const exact = (px: number, py: number): [number, number] => {
    const gx = dstGt[0] + px * dstGt[1] + py * dstGt[2];
    const gy = dstGt[3] + px * dstGt[4] + py * dstGt[5];
    const [x, y] = toSrc(gx, gy);
    return [srcInv[0] + x * srcInv[1] + y * srcInv[2], srcInv[3] + x * srcInv[4] + y * srcInv[5]];
  };
  // validity of each source pixel: valid in every band (GDAL's unified source validity)
  const valid = new Uint8Array(sw * sh).fill(1);
  for (const s of srcs) for (let i = 0; i < valid.length; i++) if (Number.isNaN(s[i])) valid[i] = 0;

  // reduction ratio of the whole tile (GDAL: destination size / source window size)
  const edge: [number, number][] = [];
  for (let i = 0; i <= 20; i++) {
    const t = (i / 20) * dw;
    const u = (i / 20) * dh;
    edge.push(exact(t, 0), exact(t, dh), exact(0, u), exact(dw, u));
  }
  const ex = edge.map((p) => p[0]).filter(Number.isFinite);
  const ey = edge.map((p) => p[1]).filter(Number.isFinite);
  const xScale = dw / Math.max(Math.max(...ex) - Math.min(...ex), 1e-12);
  const yScale = dh / Math.max(Math.max(...ey) - Math.min(...ey), 1e-12);
  const use4 = xScale >= 0.95 && yScale >= 0.95;
  const xRadius = xScale < 1 ? Math.ceil(1 / xScale) : 1;
  const yRadius = yScale < 1 ? Math.ceil(1 / yScale) : 1;
  const tri = (x: number) => {
    const a = Math.abs(x);
    return a <= 1 ? 1 - a : 0;
  };

  const xs = new Float64Array(dw);
  for (let i = 0; i < dw; i++) xs[i] = i + 0.5;
  const sxRow = new Float64Array(dw);
  const syRow = new Float64Array(dw);
  const nb = srcs.length;
  const acc = new Float64Array(nb);
  const wx = new Float64Array(2 * xRadius + 2);
  for (let j = 0; j < dh; j++) {
    approxRow(xs, j + 0.5, exact, sxRow, syRow, 0, dw - 1, 0.125);
    for (let i = 0; i < dw; i++) {
      const sx = sxRow[i];
      const sy = syRow[i];
      if (!(sx >= 0 && sy >= 0 && sx < sw && sy < sh)) continue;
      const ix = Math.floor(sx);
      const iy = Math.floor(sy);
      if (!valid[iy * sw + ix]) continue; // do not apply invalid source pixels to the destination
      const bx = Math.floor(sx - 0.5);
      const by = Math.floor(sy - 0.5);
      const dx = sx - 0.5 - bx;
      const dy = sy - 0.5 - by;
      acc.fill(0);
      let wsum = 0;
      if (use4) {
        for (let jj = 0; jj <= 1; jj++) {
          const yy = by + jj;
          if (yy < 0 || yy >= sh) continue;
          const wyv = jj === 0 ? 1 - dy : dy;
          for (let ii = 0; ii <= 1; ii++) {
            const xx = bx + ii;
            if (xx < 0 || xx >= sw) continue;
            const o = yy * sw + xx;
            if (!valid[o]) continue;
            const w = wyv * (ii === 0 ? 1 - dx : dx);
            for (let b = 0; b < nb; b++) acc[b] += srcs[b][o] * w;
            wsum += w;
          }
        }
        if (wsum < 0.00001) continue;
      } else {
        const iMin = Math.max(-xRadius, -bx);
        const iMax = Math.min(xRadius, sw - bx - 1);
        const jMin = Math.max(-yRadius, -by);
        const jMax = Math.min(yRadius, sh - by - 1);
        for (let ii = iMin; ii <= iMax; ii++) wx[ii + xRadius] = xScale < 1 ? tri((ii - dx) * xScale) : tri(ii - dx);
        for (let jj = jMin; jj <= jMax; jj++) {
          const w1 = yScale < 1 ? tri((jj - dy) * yScale) : tri(jj - dy);
          if (w1 === 0) continue;
          const rowOff = (by + jj) * sw + bx;
          for (let ii = iMin; ii <= iMax; ii++) {
            const o = rowOff + ii;
            if (!valid[o]) continue;
            const w = w1 * wx[ii + xRadius];
            for (let b = 0; b < nb; b++) acc[b] += srcs[b][o] * w;
            wsum += w;
          }
        }
        if (wsum < 0.000001) continue;
      }
      const k = j * dw + i;
      const exactOne = wsum >= 0.99999 && wsum <= 1.00001 && !use4;
      for (let b = 0; b < nb; b++) dsts[b][k] = exactOne || (use4 && wsum === 1) ? acc[b] : acc[b] / wsum;
    }
  }
}

// --- tiles -----------------------------------------------------------------------------------------------------------

/** Bounds of a Cesium GeographicTilingScheme tile (2×1 tiles at level 0). */
export function geographicTileBounds(z: number, x: number, y: number): Bounds {
  const size = 180.0 / 2 ** z;
  const west = -180.0 + x * size;
  const north = 90.0 - y * size;
  return [west, north - size, west + size, north];
}

/** Outside the DEM the displayed surface fades from the edge height to 0 over this distance (display only). */
export const EDGE_FADE_M = 3000.0;

/** Visualization heightmap tile: Float32 LE, size×size, north → south. NOT for measurement. */
export async function heightmapTile(handle: RasterHandle | null, z: number, x: number, y: number, size: number): Promise<Buffer> {
  const [west, south, east, north] = geographicTileBounds(z, x, y);
  if (handle === null || !handle.intersectsWithMargin(west, south, east, north, EDGE_FADE_M)) {
    return Buffer.alloc(size * size * 4);
  }
  const grid = await handle.heightmapGrid(west, south, east, north, size, EDGE_FADE_M);
  return float32Le(grid);
}

function float32Le(arr: Float32Array): Buffer {
  const buf = Buffer.alloc(arr.length * 4);
  for (let i = 0; i < arr.length; i++) buf.writeFloatLE(arr[i], i * 4);
  return buf;
}

/** numpy.gradient(elev, pxY, pxX) + the shading formula; returns shade in [0, 1]. */
function hillshade(elev: Float64Array, size: number, pxX: number, pxY: number): Float64Array {
  const out = new Float64Array(size * size);
  const az = (315 * Math.PI) / 180;
  const alt = (45 * Math.PI) / 180;
  const at = (r: number, c: number) => elev[r * size + c];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      let gy: number;
      let gx: number;
      if (size < 2) gy = gx = 0;
      else {
        gy = r === 0 ? (at(1, c) - at(0, c)) / pxY : r === size - 1 ? (at(r, c) - at(r - 1, c)) / pxY : (at(r + 1, c) - at(r - 1, c)) / (2 * pxY);
        gx = c === 0 ? (at(r, 1) - at(r, 0)) / pxX : c === size - 1 ? (at(r, c) - at(r, c - 1)) / pxX : (at(r, c + 1) - at(r, c - 1)) / (2 * pxX);
      }
      const slope = Math.PI / 2 - Math.atan(Math.hypot(gx, gy));
      const aspect = Math.atan2(-gx, gy);
      const shade = Math.sin(alt) * Math.sin(slope) + Math.cos(alt) * Math.cos(slope) * Math.cos(az - aspect);
      out[r * size + c] = Math.min(Math.max(shade, 0), 1);
    }
  }
  return out;
}

const transparentCache = new Map<number, Buffer>();

export function transparentTile(size = 256): Buffer {
  let hit = transparentCache.get(size);
  if (!hit) {
    hit = encodePng(new Uint8Array(size * size * 4), size, size);
    transparentCache.set(size, hit);
  }
  return hit;
}

function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const png = new PNG({ width, height, colorType: 6, inputColorType: 6, bitDepth: 8 });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return PNG.sync.write(png, { colorType: 6, inputColorType: 6, bitDepth: 8 });
}

function encodeJpeg(rgb: Uint8Array, width: number, height: number, quality: number): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0, j = 0; i < width * height; i++, j += 3) {
    rgba[i * 4] = rgb[j];
    rgba[i * 4 + 1] = rgb[j + 1];
    rgba[i * 4 + 2] = rgb[j + 2];
    rgba[i * 4 + 3] = 255;
  }
  return jpeg.encode({ data: rgba, width, height }, quality).data as Buffer;
}

// 5×7 bitmap glyphs for the DEMO watermark (PIL's default font is not available here)
const GLYPHS: Record<string, string[]> = {
  D: ["1110", "1001", "1001", "1001", "1001", "1001", "1110"],
  E: ["1111", "1000", "1000", "1110", "1000", "1000", "1111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  O: ["0110", "1001", "1001", "1001", "1001", "1001", "0110"],
};

function drawText(rgba: Uint8Array, size: number, x0: number, y0: number, text: string, fill: [number, number, number, number]): void {
  let x = x0;
  for (const ch of text.toUpperCase()) {
    const g = GLYPHS[ch];
    if (!g) {
      x += 4;
      continue;
    }
    g.forEach((line, dy) => {
      for (let dx = 0; dx < line.length; dx++) {
        if (line[dx] !== "1") continue;
        const px = x + dx;
        const py = y0 + dy;
        if (px < 0 || py < 0 || px >= size || py >= size) continue;
        rgba.set(fill, (py * size + px) * 4);
      }
    });
    x += g[0].length + 1;
  }
}

/**
 * Shaded-relief image derived from the elevation raster (NOT a photograph). Hypsometric tint spans the dataset's own
 * 2nd–98th elevation percentiles.
 */
export async function hillshadeTile(
  handle: RasterHandle,
  z: number,
  x: number,
  y: number,
  size = 256,
  watermark: string | null = null,
): Promise<Buffer | null> {
  const [west, south, east, north] = geographicTileBounds(z, x, y);
  if (!handle.intersects(west, south, east, north)) return null;
  const elev = await handle.renderGrid(west, south, east, north, size, 1, false);
  const n = size * size;
  const rgba = new Uint8Array(n * 4);
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) if (Number.isFinite(elev[i])) (sum += elev[i]), cnt++;
  if (cnt > 0) {
    const latC = (north + south) / 2;
    const pxX = ((east - west) / size) * 111_320 * Math.cos((latC * Math.PI) / 180);
    const pxY = ((north - south) / size) * 110_574;
    const mean = sum / cnt;
    const filled = new Float64Array(n);
    for (let i = 0; i < n; i++) filled[i] = Number.isFinite(elev[i]) ? elev[i] : mean;
    const shade = hillshade(filled, size, pxX, pxY);
    const [lo, hi] = await handle.valueRange();
    const u8 = (v: number) => Math.trunc(Math.min(Math.max(v, 0), 255));
    for (let i = 0; i < n; i++) {
      const t = Math.min(Math.max((filled[i] - lo) / Math.max(hi - lo, 1.0), 0), 1);
      const k = 0.45 + 0.55 * shade[i];
      rgba[i * 4] = u8((110 + 90 * t) * k);
      rgba[i * 4 + 1] = u8((140 + 50 * t) * k);
      rgba[i * 4 + 2] = u8((90 + 60 * t) * k);
      rgba[i * 4 + 3] = Number.isFinite(elev[i]) ? 255 : 0;
    }
  }
  if (watermark) {
    for (let i = 0; i < size; i += 128) drawText(rgba, size, i + 8, i + 8, watermark, [255, 255, 255, 140]);
  }
  return encodePng(rgba, size, size);
}

/** Synthetic hillshade imagery for DEMO datasets (watermarked). */
export function demoImageryTile(handle: RasterHandle, z: number, x: number, y: number, size = 256): Promise<Buffer | null> {
  return hillshadeTile(handle, z, x, y, size, "DEMO");
}

// --- blurred surround (display only) -----------------------------------------------------------------------------

export const SURROUND_EXPAND = 1.5; // surround reaches this many coverage widths / heights beyond each side
export const SURROUND_CORE_PX = 384;
export const SURROUND_STYLE = 2; // bump when the look changes (cached images are keyed by it)

export function surroundBounds(cov: Bounds): Bounds {
  const [w, s, e, n] = cov;
  const dx = (e - w) * SURROUND_EXPAND;
  const dy = (n - s) * SURROUND_EXPAND;
  return [Math.max(-180.0, w - dx), Math.max(-90.0, s - dy), Math.min(180.0, e + dx), Math.min(90.0, n + dy)];
}

/** Pillow's resampling coefficients (antialiased; bilinear = triangle filter, support 1). */
function resampleCoeffs(inSize: number, outSize: number): { bounds: Int32Array; weights: Float64Array[] } {
  const scale = inSize / outSize;
  const filterscale = Math.max(scale, 1.0);
  const support = 1.0 * filterscale;
  const bounds = new Int32Array(outSize * 2);
  const weights: Float64Array[] = [];
  for (let xx = 0; xx < outSize; xx++) {
    const center = (xx + 0.5) * scale;
    const ss = 1.0 / filterscale;
    const xmin = Math.max(Math.trunc(center - support + 0.5), 0);
    const xmax = Math.min(Math.trunc(center + support + 0.5), inSize) - xmin;
    const w = new Float64Array(xmax);
    let total = 0;
    for (let x = 0; x < xmax; x++) {
      const v = Math.abs((x + xmin - center + 0.5) * ss);
      w[x] = v < 1 ? 1 - v : 0;
      total += w[x];
    }
    if (total !== 0) for (let x = 0; x < xmax; x++) w[x] /= total;
    bounds[xx * 2] = xmin;
    bounds[xx * 2 + 1] = xmax;
    weights.push(w);
  }
  return { bounds, weights };
}

const clip8 = (v: number) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

/** Image.resize(..., BILINEAR) for an RGB uint8 image (3 channels interleaved). */
function resizeBilinear(src: Uint8Array, w: number, h: number, ow: number, oh: number): Uint8Array {
  const cx = resampleCoeffs(w, ow);
  const tmp = new Uint8Array(ow * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < ow; x++) {
      const xmin = cx.bounds[x * 2];
      const ws = cx.weights[x];
      for (let ch = 0; ch < 3; ch++) {
        let s = 0;
        for (let k = 0; k < ws.length; k++) s += src[(y * w + xmin + k) * 3 + ch] * ws[k];
        tmp[(y * ow + x) * 3 + ch] = clip8(s);
      }
    }
  }
  const cy = resampleCoeffs(h, oh);
  const out = new Uint8Array(ow * oh * 3);
  for (let y = 0; y < oh; y++) {
    const ymin = cy.bounds[y * 2];
    const ws = cy.weights[y];
    for (let x = 0; x < ow; x++) {
      for (let ch = 0; ch < 3; ch++) {
        let s = 0;
        for (let k = 0; k < ws.length; k++) s += tmp[((ymin + k) * ow + x) * 3 + ch] * ws[k];
        out[(y * ow + x) * 3 + ch] = clip8(s);
      }
    }
  }
  return out;
}

/** Pillow's GaussianBlur: three passes of an (extended, fractional-radius) box blur per axis, edges extended. */
function gaussianBlur(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  const passes = 3;
  const sigma2 = (radius * radius) / passes;
  const L = Math.sqrt(12.0 * sigma2 + 1.0);
  const l = Math.floor((L - 1.0) / 2.0);
  let a = (2 * l + 1) * (l * (l + 1) - 3 * sigma2);
  a /= 6 * (sigma2 - (l + 1) * (l + 1));
  const r = l + a;
  const ri = Math.floor(r);
  const frac = r - ri;
  const norm = 1 / (2 * r + 1);
  const data = Float64Array.from(src);
  const line = new Float64Array(Math.max(w, h));
  const blurLine = (get: (i: number) => number, set: (i: number, v: number) => void, n: number) => {
    for (let i = 0; i < n; i++) line[i] = get(i);
    const px = (i: number) => line[i < 0 ? 0 : i >= n ? n - 1 : i];
    let acc = 0;
    for (let i = -ri; i <= ri; i++) acc += px(i);
    for (let i = 0; i < n; i++) {
      set(i, (acc + frac * (px(i - ri - 1) + px(i + ri + 1))) * norm);
      acc += px(i + ri + 1) - px(i - ri);
    }
  };
  for (let ch = 0; ch < 3; ch++) {
    for (let p = 0; p < passes; p++) {
      for (let y = 0; y < h; y++) blurLine((i) => data[(y * w + i) * 3 + ch], (i, v) => (data[(y * w + i) * 3 + ch] = v), w);
    }
    for (let p = 0; p < passes; p++) {
      for (let x = 0; x < w; x++) blurLine((i) => data[(i * w + x) * 3 + ch], (i, v) => (data[(i * w + x) * 3 + ch] = v), h);
    }
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = clip8(data[i]);
  return out;
}

/**
 * A heavily blurred, slightly washed-out picture that continues the imagery beyond its edges (JPEG).
 *
 * DISPLAY ONLY – it only fills the frame around the real data so the map has no hard edge. It is built from the real
 * imagery by continuing its edges outwards and blurring so strongly that it reads as "not real terrain"; it is never
 * a data source (no heights, no measurements).
 */
export async function surroundImage(handle: RasterHandle, cov: Bounds): Promise<Buffer> {
  const [w, s, e, n] = cov;
  const core = SURROUND_CORE_PX;
  const bands = handle.count >= 3 ? [1, 2, 3] : [1];
  const got = await handle.renderGridBands(w, s, e, n, core, bands, false);
  const chans = got.length === 3 ? got : [got[0], got[0], got[0]];
  // fill holes (no data) with the mean colour so the edges do not spread black
  const mean = chans.map((c) => {
    let sum = 0;
    let cnt = 0;
    for (const v of c) if (Number.isFinite(v)) (sum += v), cnt++;
    return cnt ? sum / cnt : 0;
  });
  const pad = pyRound(core * SURROUND_EXPAND);
  const big = core + 2 * pad;
  // continue every edge outwards (no mirrored copies of real features), then blur more the further out it is
  let img: Uint8Array = new Uint8Array(big * big * 3);
  for (let y = 0; y < big; y++) {
    const sy = Math.min(Math.max(y - pad, 0), core - 1);
    for (let x = 0; x < big; x++) {
      const sx = Math.min(Math.max(x - pad, 0), core - 1);
      for (let ch = 0; ch < 3; ch++) {
        let v = chans[ch][sy * core + sx];
        if (!Number.isFinite(v)) v = mean[ch];
        img[(y * big + x) * 3 + ch] = Math.trunc(Math.min(Math.max(v, 0), 255));
      }
    }
  }
  const hw = Math.floor(big / 2);
  img = resizeBilinear(img, big, big, hw, hw);
  const near = gaussianBlur(img, hw, hw, 16);
  const far = gaussianBlur(img, hw, hw, 48);
  const hp = Math.floor(pad / 2);
  const out = new Uint8Array(hw * hw * 3);
  for (let yy = 0; yy < hw; yy++) {
    for (let xx = 0; xx < hw; xx++) {
      const ox = Math.max(Math.max(hp - xx, xx - (hw - hp)), 0);
      const oy = Math.max(Math.max(hp - yy, yy - (hw - hp)), 0);
      const dist = Math.fround(Math.sqrt(ox * ox + oy * oy)) / Math.max(hp, 1);
      const m = Math.trunc(Math.min(Math.max(dist * 3.5, 0), 1) * 255);
      const o = (yy * hw + xx) * 3;
      // composite(far, near, mask), then Color(0.85) and Brightness(0.94)
      const px = [0, 1, 2].map((ch) => Math.round((far[o + ch] * m + near[o + ch] * (255 - m)) / 255));
      const grey = (px[0] * 19595 + px[1] * 38470 + px[2] * 7471 + 0x8000) >> 16;
      for (let ch = 0; ch < 3; ch++) {
        const c = Math.min(255, Math.max(0, Math.trunc(grey + 0.85 * (px[ch] - grey))));
        out[o + ch] = Math.min(255, Math.max(0, Math.trunc(0.94 * c)));
      }
    }
  }
  return encodeJpeg(out, hw, hw, 80);
}

/** Imagery tile from an orthophoto GeoTIFF (1 band grey or ≥3 bands RGB). */
export async function rasterImageryTile(handle: RasterHandle, z: number, x: number, y: number, size = 256): Promise<Buffer | null> {
  const [west, south, east, north] = geographicTileBounds(z, x, y);
  if (!handle.intersects(west, south, east, north)) return null;
  const bands = handle.count >= 3 ? [1, 2, 3] : [1];
  const got = await handle.renderGridBands(west, south, east, north, size, bands, false);
  const chans = got.length === 3 ? got : [got[0], got[0], got[0]];
  const n = size * size;
  const rgb = new Uint8Array(n * 3);
  const valid = new Uint8Array(n);
  let allValid = true;
  for (let i = 0; i < n; i++) {
    let ok = 1;
    for (let ch = 0; ch < 3; ch++) {
      let v = chans[ch][i];
      if (Number.isNaN(v)) {
        ok = 0;
        v = 0;
      }
      rgb[i * 3 + ch] = Math.trunc(Math.min(Math.max(v, 0), 255));
    }
    valid[i] = ok;
    if (!ok) allValid = false;
  }
  if (allValid) {
    // fully inside the imagery: JPEG is several times lighter than PNG (display only)
    return encodeJpeg(rgb, size, size, 88);
  }
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    rgba[i * 4] = rgb[i * 3];
    rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2];
    rgba[i * 4 + 3] = valid[i] ? 255 : 0;
  }
  return encodePng(rgba, size, size);
}

/** Rendering of display tiles – bump when tiles would look different, so cached tiles are not reused. */
export const TILE_STYLE = 1;
export const IMAGERY_TILE_PX = 256;

/**
 * Deepest tile level that still adds detail: its pixel is about the imagery's own pixel. Deeper levels only magnify
 * (the map shows them by enlarging this level – same picture, no extra requests).
 */
export function imageryMaxLevel(handle: RasterHandle): number {
  const px = Math.abs(handle.transform.a);
  const pxDeg = handle.isGeographic ? px : px / 111_320.0;
  return Math.max(0, pyRound(Math.log2(180.0 / (IMAGERY_TILE_PX * pxDeg))));
}

export function tileMediaType(data: Uint8Array): "image/jpeg" | "image/png" {
  return data.length >= 2 && data[0] === 0xff && data[1] === 0xd8 ? "image/jpeg" : "image/png";
}
