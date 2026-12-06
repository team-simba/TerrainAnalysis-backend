/**
 * Backend-authoritative measurements.
 *
 * Every result carries value, unit, method, dataset reference, CRS context and quality status. Elevations come from
 * the original elevation raster (bilinear interpolation), never from the rendering mesh.
 */
import type { DatasetDoc } from "../../db/models.js";
import type { RasterHandle } from "../datasets/raster.js";
import { GEOD, WGS84 } from "../geometry/core.js";

export class MeasurementError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export class Context {
  constructor(
    public dataset: DatasetDoc | null,
    public handle: RasterHandle | null,
  ) {}

  qualityStatus(): string {
    return this.dataset === null ? "NO_DATASET" : this.dataset.status;
  }

  meta() {
    const d = this.dataset;
    const acc = d?.accuracy;
    return {
      dataset_id: d ? d._id : null,
      dataset_version: d ? d.version : null,
      quality_status: this.qualityStatus(),
      crs_context: {
        input_crs: WGS84,
        geodesic_ellipsoid: "WGS84",
        dataset_horizontal_crs: d ? d.horizontal_crs : null,
        vertical_datum: d ? (d.vertical_datum ?? null) : null,
      },
      uncertainty: d ? (acc && Object.keys(acc).length ? acc : null) : null,
    };
  }
}

export class Result {
  constructor(
    public value: number | null,
    public unit: string,
    public method: string,
    public ctx: Context,
    public details: Record<string, unknown> = {},
    public warnings: string[] = [],
  ) {}

  toDict() {
    return {
      value: this.value,
      unit: this.unit,
      method: this.method,
      ...this.ctx.meta(),
      details: this.details,
      warnings: this.warnings,
    };
  }
}

export type LonLat = [number, number];

/** Python's repr of a float in messages ("35.0", "1e-05" …) – close enough for an error text. */
function pyNum(v: number): string {
  if (Number.isNaN(v)) return "nan";
  if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
  return Number.isInteger(v) ? v.toFixed(1) : String(v);
}

function validateLonLat(lon: number, lat: number): void {
  if (!(Number.isFinite(lon) && Number.isFinite(lat)) || !(lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90)) {
    throw new MeasurementError("invalid_coordinate", `קואורדינטה לא תקינה: (${pyNum(lon)}, ${pyNum(lat)})`);
  }
}

async function requireElevation(ctx: Context, lon: number, lat: number): Promise<number> {
  if (ctx.handle === null) {
    throw new MeasurementError(
      "no_elevation_dataset",
      "אין מודל גובה מקומי לאזור זה – לא ניתן לחשב גובה. יש להתקין מאגר נתוני גובה",
    );
  }
  const s = await ctx.handle.sampleBilinear(lon, lat);
  if (s.elevation === null) {
    const msg = s.status === "OUTSIDE_COVERAGE" ? "הנקודה מחוץ לכיסוי מודל הגובה" : "אין ערך גובה (NoData) בנקודה";
    throw new MeasurementError(s.status.toLowerCase(), `${msg}: (${lon.toFixed(6)}, ${lat.toFixed(6)})`);
  }
  return s.elevation;
}

export async function elevation(ctx: Context, lon: number, lat: number): Promise<Result> {
  validateLonLat(lon, lat);
  const h = await requireElevation(ctx, lon, lat);
  const r = new Result(h, "m", "raster_bilinear_original_dem", ctx, { lon, lat });
  if (ctx.dataset?.status === "DEMO") r.warnings.push("נתוני DEMO סינתטיים – אינם מייצגים שטח אמיתי");
  return r;
}

/** pyproj `Geod.inv(lon1, lat1, lon2, lat2)` → [azimuth 1, distance]. */
export function inv(lon1: number, lat1: number, lon2: number, lat2: number): [number, number] {
  const r = GEOD.Inverse(lat1, lon1, lat2, lon2);
  return [r.azi1!, r.s12!];
}

/** pyproj `Geod.fwd(lon, lat, az, dist)` → [lon, lat]. */
export function fwd(lon: number, lat: number, az: number, dist: number): LonLat {
  const r = GEOD.Direct(lat, lon, az, dist);
  return [r.lon2!, r.lat2!];
}

export function geodesicDistance(points: LonLat[]): [number, number[]] {
  const segs: number[] = [];
  for (let i = 0; i + 1 < points.length; i++) segs.push(inv(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1])[1]);
  return [segs.reduce((a, b) => a + b, 0), segs];
}

const A = 6378137.0;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);

/** WGS84 geodetic (lon, lat, ellipsoidal h) → ECEF (EPSG:4979 → 4978). */
export function ecef(lon: number, lat: number, h: number): [number, number, number] {
  const phi = (lat * Math.PI) / 180;
  const lam = (lon * Math.PI) / 180;
  const sp = Math.sin(phi);
  const n = A / Math.sqrt(1 - E2 * sp * sp);
  return [(n + h) * Math.cos(phi) * Math.cos(lam), (n + h) * Math.cos(phi) * Math.sin(lam), (n * (1 - E2) + h) * sp];
}

export async function distance(ctx: Context, points: LonLat[], mode: string): Promise<Result> {
  if (points.length < 2) throw new MeasurementError("too_few_points", "נדרשות לפחות שתי נקודות למדידת מרחק");
  for (const [lon, lat] of points) validateLonLat(lon, lat);
  const [total, segs] = geodesicDistance(points);
  if (mode === "horizontal") {
    return new Result(total, "m", "geodesic_wgs84_karney", ctx, { segments_m: segs, vertex_count: points.length });
  }
  if (mode === "straight_3d") {
    const hs: number[] = [];
    for (const [lon, lat] of points) hs.push(await requireElevation(ctx, lon, lat));
    const segs3d: number[] = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const a = ecef(points[i][0], points[i][1], hs[i]);
      const b = ecef(points[i + 1][0], points[i + 1][1], hs[i + 1]);
      segs3d.push(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
    }
    const r = new Result(segs3d.reduce((x, y) => x + y, 0), "m", "ecef_chord_with_dem_heights", ctx, {
      segments_m: segs3d,
      vertex_elevations_m: hs,
      horizontal_m: total,
    });
    r.warnings.push("גבהי DEM משמשים כגובה אליפסואידי בקירוב; ההפרש זניח למרחקים קצרים אך אינו מתוקן לגאואיד");
    return r;
  }
  if (mode === "surface") {
    if (ctx.handle === null || ctx.dataset === null) await requireElevation(ctx, points[0][0], points[0][1]);
    const step = Math.max(Number(ctx.dataset!.resolution_m || 30), 1);
    let surface = 0;
    let samples = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const [lon1, lat1] = points[i];
      const [lon2, lat2] = points[i + 1];
      const [az, d] = inv(lon1, lat1, lon2, lat2);
      const n = Math.max(1, Math.ceil(d / step));
      let prev: [number, number, number] = [lon1, lat1, await requireElevation(ctx, lon1, lat1)];
      for (let k = 1; k <= n; k++) {
        const [lon, lat] = k === n ? [lon2, lat2] : fwd(lon1, lat1, az, (d * k) / n);
        const cur: [number, number, number] = [lon, lat, await requireElevation(ctx, lon, lat)];
        const dh = inv(prev[0], prev[1], cur[0], cur[1])[1];
        surface += Math.hypot(dh, cur[2] - prev[2]);
        prev = cur;
        samples++;
      }
    }
    return new Result(surface, "m", "dem_profile_sampling_geodesic", ctx, {
      horizontal_m: total,
      sample_step_m: step,
      samples,
    });
  }
  throw new MeasurementError("bad_mode", `סוג מדידה לא נתמך: ${mode}`);
}

export const MAX_PROFILE_SAMPLES = 4000;

/**
 * Elevation profile along a path, sampled from the original DEM at its resolution: samples (distance along, lon, lat,
 * elevation) and, for every interval, the signed slope in percent (positive = uphill in drawing direction).
 */
export async function profile(ctx: Context, points: LonLat[]): Promise<Result> {
  if (points.length < 2) throw new MeasurementError("too_few_points", "נדרשות לפחות שתי נקודות לפרופיל");
  for (const [lon, lat] of points) validateLonLat(lon, lat);
  if (ctx.handle === null || ctx.dataset === null) await requireElevation(ctx, points[0][0], points[0][1]);
  const [total] = geodesicDistance(points);
  let step = Math.max(Number(ctx.dataset!.resolution_m || 30), 1);
  step = Math.max(step, total / MAX_PROFILE_SAMPLES);
  const samples: { d: number; lon: number; lat: number; h: number }[] = [];
  let along = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const [lon1, lat1] = points[i];
    const [lon2, lat2] = points[i + 1];
    const [az, d] = inv(lon1, lat1, lon2, lat2);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = i === 0 ? 0 : 1; k <= n; k++) {
      const [lon, lat] = k === n ? [lon2, lat2] : k === 0 ? [lon1, lat1] : fwd(lon1, lat1, az, (d * k) / n);
      samples.push({ d: along + (d * k) / n, lon, lat, h: await requireElevation(ctx, lon, lat) });
    }
    along += d;
  }
  const slopes: number[] = [];
  for (let i = 0; i + 1 < samples.length; i++) {
    const dd = samples[i + 1].d - samples[i].d;
    slopes.push(dd > 0 ? ((samples[i + 1].h - samples[i].h) / dd) * 100 : 0);
  }
  const abs = slopes.map(Math.abs);
  const maxAbs = abs.length ? Math.max(...abs) : 0;
  return new Result(maxAbs, "percent", "dem_profile_sampling_geodesic", ctx, {
    samples,
    segment_slopes_percent: slopes,
    max_abs_slope_percent: maxAbs,
    mean_abs_slope_percent: abs.length ? abs.reduce((a, b) => a + b, 0) / abs.length : 0,
    length_m: total,
    sample_step_m: step,
    min_elevation_m: Math.min(...samples.map((s) => s.h)),
    max_elevation_m: Math.max(...samples.map((s) => s.h)),
  });
}

export async function slope(ctx: Context, a: LonLat, b: LonLat): Promise<Result> {
  validateLonLat(a[0], a[1]);
  validateLonLat(b[0], b[1]);
  const ha = await requireElevation(ctx, a[0], a[1]);
  const hb = await requireElevation(ctx, b[0], b[1]);
  const [az, d] = inv(a[0], a[1], b[0], b[1]);
  if (d === 0) throw new MeasurementError("zero_distance", "הנקודות זהות – לא ניתן לחשב שיפוע");
  const dh = hb - ha;
  const pct = (dh / d) * 100;
  return new Result(pct, "percent", "average_slope_endpoints_dem", ctx, {
    slope_percent: pct,
    slope_degrees: (Math.atan2(dh, d) * 180) / Math.PI,
    direction: dh > 0 ? "UPHILL" : dh < 0 ? "DOWNHILL" : "FLAT",
    horizontal_distance_m: d,
    azimuth_deg: (((az + 360) % 360) + 360) % 360,
    elevation_a_m: ha,
    elevation_b_m: hb,
    elevation_difference_m: dh,
  });
}
