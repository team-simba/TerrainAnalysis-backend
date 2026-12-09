/**
 * Versioned REST API (`/api/v1`): health, simulation areas, datasets + display tiles, geo transform, measurements and
 * the DEMO environment. (The `/imports/*` endpoints live in `imports.ts`.)
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { VERSION, dirs, getSettings } from "../config.js";
import { newId, type DatasetDoc, type GeoFeatureDoc } from "../db/models.js";
import { col, count, db, find, get, opts, upd, updMany, withTransaction } from "../db/mongo.js";
import { ApiError, h, parse } from "../http/errors.js";
import * as raster from "../services/datasets/raster.js";
import type { RasterHandle } from "../services/datasets/raster.js";
import * as registry from "../services/datasets/registry.js";
import { fixedAreaId } from "../services/fixedArea.js";
import { safeName } from "../services/datasets/safeName.js";
import { areaBoundary } from "../services/geometry/boundary.js";
import { CrsValidationError, bbox, classifyContainment, readWkt, transformCoords } from "../services/geometry/core.js";
import * as engine from "../services/measurement/engine.js";
import {
  areaOut,
  clientId,
  datasetOut,
  ensureAreasUnlocked,
  featureOut,
  getAreaOr404,
  q,
  resolveArea,
  visibleTo,
} from "./common.js";

export const router = Router();

// --- health -------------------------------------------------------------------------------------------------------

const req_ = createRequire(import.meta.url);
const versions = new Map<string, string>();

/** Version of an installed package (from its package.json; "unknown" when it cannot be read). */
function pkgVersion(name: string): string {
  const hit = versions.get(name);
  if (hit) return hit;
  let v = "unknown";
  try {
    v = String(req_(`${name}/package.json`).version);
  } catch {
    try {
      let dir = path.dirname(req_.resolve(name));
      for (let i = 0; i < 8; i++) {
        const p = path.join(dir, "package.json");
        if (fs.existsSync(p)) {
          const pkg = JSON.parse(fs.readFileSync(p, "utf-8"));
          if (pkg.name === name) {
            v = String(pkg.version);
            break;
          }
        }
        dir = path.dirname(dir);
      }
    } catch {
      /* not resolvable */
    }
  }
  versions.set(name, v);
  return v;
}

router.get(
  "/health",
  h(async () => {
    await db().command({ ping: 1 });
    return {
      status: "ok",
      version: VERSION,
      database: "mongodb",
      gdal_version: pkgVersion("geotiff"),
      proj_version: pkgVersion("proj4"),
      offline: true,
    };
  }),
);

// --- simulation areas -----------------------------------------------------------------------------------------------

router.get(
  "/simulation-areas",
  h(async () => (await find("simulation_areas", {}, { created_at: -1 })).map(areaOut)),
);

router.get("/simulation-areas/:area_id", h(async (req) => areaOut(await getAreaOr404(String(req.params.area_id)))));

router.post(
  "/simulation-areas/:area_id/activate",
  h(async (req) => {
    const areaId = String(req.params.area_id);
    const area = await getAreaOr404(areaId);
    if (areaId !== fixedAreaId()) ensureAreasUnlocked();
    if (area.validation_status !== "VALID") {
      throw new ApiError(409, "area_invalid", "לא ניתן להפעיל אזור סימולציה שתיחומו אינו תקין");
    }
    await withTransaction(async () => {
      await updMany("simulation_areas", { is_active: true, _id: { $ne: area._id } }, { is_active: false });
      if (!area.is_active) await upd("simulation_areas", area, { is_active: true });
    });
    return areaOut(area);
  }),
);

router.get(
  "/simulation-areas/:area_id/features",
  h(async (req) => {
    const areaId = String(req.params.area_id);
    await getAreaOr404(areaId);
    const client = clientId(req);
    const feats = await find("geo_features", { simulation_area_id: areaId });
    // source_row IS NULL last, then source_row, then created_at
    const key = (f: GeoFeatureDoc) => (f.source_row === null || f.source_row === undefined ? 1 : 0);
    feats.sort((a, b) => {
      const ka = key(a);
      const kb = key(b);
      if (ka !== kb) return ka - kb;
      if (ka === 0 && a.source_row !== b.source_row) return a.source_row! - b.source_row!;
      return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    });
    return feats.filter((f) => visibleTo(f, client)).map(featureOut);
  }),
);

router.post(
  "/simulation-areas/:area_id/validate-features",
  h(async (req) => {
    const areaId = String(req.params.area_id);
    await getAreaOr404(areaId);
    const boundary = await areaBoundary(areaId);
    const client = clientId(req);
    const out: { feature_id: string; label: string; containment: string; changed: boolean }[] = [];
    const ops: any[] = [];
    for (const f of await find("geo_features", { simulation_area_id: areaId })) {
      if (f.role === "simulation_boundary" || !f.geometry_wkt) continue;
      const c = boundary === null ? "UNKNOWN" : classifyContainment(boundary, readWkt(f.geometry_wkt));
      if (visibleTo(f, client)) out.push({ feature_id: f._id, label: f.label, containment: c, changed: c !== f.containment });
      if (c !== f.containment) {
        ops.push({ updateOne: { filter: { _id: f._id }, update: { $set: { containment: c, updated_at: new Date() } } } });
      }
    }
    if (ops.length) await withTransaction(async () => void (await col("geo_features").bulkWrite(ops, opts())));
    return out;
  }),
);

// --- datasets -------------------------------------------------------------------------------------------------------

router.get(
  "/datasets",
  h(async () => Promise.all((await find("datasets", {}, { name: 1 })).map(datasetOut))),
);

/** Register datasets found in the local `data/datasets` folder (server-side only). */
router.post(
  "/datasets/scan",
  h(async () => {
    const [found, errors] = await registry.scanDatasets();
    const assigned: { area_id: string; dataset_id: string }[] = [];
    await withTransaction(async () => {
      // Areas already using a re-registered dataset follow its new version.
      const versionsById = new Map(found.map((d) => [d._id, d.version]));
      for (const area of await find("simulation_areas", { dataset_id: { $in: [...versionsById.keys()] } })) {
        const v = versionsById.get(area.dataset_id!)!;
        if (area.dataset_version !== v) await upd("simulation_areas", area, { dataset_version: v });
      }
      for (const area of await find("simulation_areas", { dataset_id: null })) {
        const ds = await registry.autoAssignDataset(area);
        if (ds) assigned.push({ area_id: area._id, dataset_id: ds._id });
      }
    });
    return { registered: await Promise.all(found.map(datasetOut)), errors, assigned };
  }),
);

router.get(
  "/datasets/:dataset_id",
  h(async (req) => {
    const d = await get("datasets", String(req.params.dataset_id));
    if (!d) throw new ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא");
    return datasetOut(d);
  }),
);

async function handleFor(datasetId: string, kind: "elevation" | "imagery"): Promise<[DatasetDoc, RasterHandle | null]> {
  const d = await registry.datasetForTiles(datasetId);
  if (d === null) throw new ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא");
  try {
    return [d, await registry.getHandle(d, kind)];
  } catch (exc) {
    if (exc instanceof registry.DatasetError) throw new ApiError(409, exc.code, exc.message);
    throw exc;
  }
}

/**
 * Display tiles are kept on disk once generated (per dataset version and rendering style), so a tile is only ever cut
 * from the rasters once. DEMO data is regenerated freely and is never cached.
 */
function tileCache(d: DatasetDoc, kind: string, z: number, x: number, y: number): string | null {
  if (d.status === "DEMO") return null;
  // safe on every file system, so the data folder can be copied to another computer (see safeName.ts)
  return path.join(dirs.tiles(), safeName(d._id), `${safeName(d.version || "0")}-s${raster.TILE_STYLE}`, kind,
    String(z), String(x), `${y}.bin`);
}

/** A small counting semaphore. */
class Semaphore {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async acquire(): Promise<void> {
    if (this.free > 0) {
      this.free--;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}

// Imagery tiles are cut + compressed on demand when not pre-rendered: on a small server (0.1 CPU) many at once only
// queue up and exhaust memory – at most two are rendered at the same time, the rest wait their turn.
const RENDER_SLOTS = new Semaphore(2);

async function readIfExists(p: string | null): Promise<Buffer | null> {
  if (p === null) return null;
  try {
    return await fs.promises.readFile(p);
  } catch {
    return null;
  }
}

async function cachedTile(p: string | null, produce: () => Promise<Buffer>, heavy = false): Promise<Buffer> {
  const hit = await readIfExists(p);
  if (hit) return hit;
  if (heavy) {
    await RENDER_SLOTS.acquire();
    try {
      const again = await readIfExists(p); // rendered by another request meanwhile
      if (again) return again;
      return await store(p, await produce());
    } finally {
      RENDER_SLOTS.release();
    }
  }
  return store(p, await produce());
}

let tmpCounter = 0;

async function store(p: string | null, data: Buffer): Promise<Buffer> {
  if (p !== null) {
    try {
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      const tmp = p.replace(/\.bin$/, `.${process.pid}-${++tmpCounter}.tmp`);
      await fs.promises.writeFile(tmp, data);
      await fs.promises.rename(tmp, p);
    } catch {
      /* a cache that cannot be written only costs speed */
    }
  }
  return data;
}

/** The client puts the dataset version in tile URLs (?v=): such a tile never changes – the browser keeps it. */
function tileHeaders(req: Request): Record<string, string> {
  if (q(req, "v")) return { "Cache-Control": "public, max-age=31536000, immutable" };
  return { "Cache-Control": "max-age=3600" };
}

function checkTile(z: number, x: number, y: number): void {
  if (!(z >= 0 && z <= 22 && x >= 0 && x < 2 ** (z + 1) && y >= 0 && y < 2 ** z)) {
    throw new ApiError(400, "bad_tile", "אריח מחוץ לטווח");
  }
}

const intParam = z.string().regex(/^\s*[+-]?\d+\s*$/, "Input should be a valid integer").transform((s) => Number(s.trim()));
const TileParams = z.object({ z: intParam, x: intParam, y: intParam });

function send(res: Response, data: Buffer, mediaType: string, headers: Record<string, string>): void {
  res.status(200);
  res.setHeader("Content-Type", mediaType);
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.send(data);
}

/** Visualization heightmap tile (Float32 LE, size×size, north→south). NOT for measurement. */
router.get(
  "/datasets/:dataset_id/terrain/:z/:x/:y",
  h(async (req, res) => {
    const { z: tz, x, y } = parse(TileParams, req.params);
    const size = parse(z.object({ size: intParam.pipe(z.number().min(2).max(257)) }), { size: q(req, "size") ?? "65" }).size;
    checkTile(tz, x, y);
    const [d, handle] = await handleFor(String(req.params.dataset_id), "elevation");
    const data = await cachedTile(tileCache(d, `terrain${size}`, tz, x, y), () => raster.heightmapTile(handle, tz, x, y, size));
    send(res, data, "application/octet-stream", tileHeaders(req));
  }),
);

router.get(
  "/datasets/:dataset_id/imagery/:z/:x/:y.png",
  h(async (req, res) => {
    const { z: tz, x, y } = parse(TileParams, req.params);
    checkTile(tz, x, y);
    const datasetId = String(req.params.dataset_id);
    const d = await registry.datasetForTiles(datasetId);
    if (d === null) throw new ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא");
    let handle: RasterHandle | null;
    let make: (h: RasterHandle, z: number, x: number, y: number) => Promise<Buffer | null>;
    if (d.imagery_path) {
      [, handle] = await handleFor(datasetId, "imagery");
      make = raster.rasterImageryTile;
    } else if (d.status === "DEMO" && d.elevation_path) {
      [, handle] = await handleFor(datasetId, "elevation");
      make = raster.demoImageryTile;
    } else if (d.derived_imagery === "hillshade" && d.elevation_path) {
      [, handle] = await handleFor(datasetId, "elevation");
      make = (hh, zz, xx, yy) => raster.hillshadeTile(hh, zz, xx, yy);
    } else {
      throw new ApiError(404, "no_imagery", "אין תצלום מקומי במאגר זה");
    }
    // Transparent (not 204) outside the imagery: the client layer has no rectangle limit, so Cesium never
    // clamps/stretches edge pixels across tiles that lie outside the imagery.
    const img = await cachedTile(
      tileCache(d, "imagery", tz, x, y),
      async () => (handle ? await make(handle, tz, x, y) : null) ?? raster.transparentTile(),
      true,
    );
    send(res, img, raster.tileMediaType(img), tileHeaders(req));
  }),
);

/** Python's repr() of a float (header values the old server sent). */
function pyFloat(v: number): string {
  return Number.isInteger(v) && Math.abs(v) < 1e16 ? `${v}.0` : String(v);
}

/** Blurred surround around the imagery (display only, never a data source). */
router.get(
  "/datasets/:dataset_id/surround.jpg",
  h(async (req, res) => {
    const datasetId = String(req.params.dataset_id);
    const d = await registry.datasetForTiles(datasetId);
    if (d === null) throw new ApiError(404, "dataset_not_found", "מאגר הנתונים לא נמצא");
    if (!d.imagery_path || !d.coverage_wkt) throw new ApiError(404, "no_imagery", "אין תצלום מקומי במאגר זה");
    const cov = bbox(readWkt(d.coverage_wkt)) as raster.Bounds;
    const cache = path.join(dirs.terrain(), `surround-s${raster.SURROUND_STYLE}-${safeName(d._id)}-${safeName(d.version || "0")}.jpg`);
    if (!fs.existsSync(cache)) {
      const [, handle] = await handleFor(datasetId, "imagery");
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.writeFileSync(cache, await raster.surroundImage(handle!, cov));
    }
    const [w, s, e, n] = raster.surroundBounds(cov);
    send(res, fs.readFileSync(cache), "image/jpeg", {
      "Cache-Control": "max-age=86400",
      "X-Surround-Bounds": [w, s, e, n].map(pyFloat).join(","),
    });
  }),
);

// --- geo / measurement ----------------------------------------------------------------------------------------------

const TransformIn = z.object({
  source_crs: z.string(),
  target_crs: z.string(),
  coordinates: z.array(z.tuple([z.number(), z.number()])).min(1).max(100_000),
});

router.post(
  "/geo/transform",
  h(async (req) => {
    const body = parse(TransformIn, req.body);
    let coords: [number, number][];
    try {
      coords = transformCoords(body.coordinates, body.source_crs, body.target_crs);
    } catch (exc) {
      if (exc instanceof CrsValidationError) throw new ApiError(400, "invalid_crs", exc.message);
      throw exc;
    }
    return { source_crs: body.source_crs, target_crs: body.target_crs, coordinates: coords, method: "pyproj_always_xy" };
  }),
);

const LonLat = z.object({ lon: z.number(), lat: z.number() });
const areaField = { simulation_area_id: z.string().nullish() };
const DistanceIn = z.object({
  ...areaField,
  points: z.array(LonLat).min(2).max(10_000),
  mode: z.enum(["horizontal", "straight_3d", "surface"]).default("horizontal"),
});
const ElevationIn = z.object({ ...areaField, point: LonLat });
const SlopeIn = z.object({ ...areaField, a: LonLat, b: LonLat });

async function measureCtx(areaId: string | null | undefined): Promise<engine.Context> {
  const area = await resolveArea(areaId);
  if (area === null || !area.dataset_id) return new engine.Context(null, null);
  const d = await get("datasets", area.dataset_id);
  try {
    const handle = d ? await registry.getHandle(d, "elevation") : null;
    return new engine.Context(d, handle);
  } catch (exc) {
    if (exc instanceof registry.DatasetError) throw new ApiError(409, exc.code, exc.message);
    throw exc;
  }
}

async function measure(fn: () => Promise<engine.Result>) {
  try {
    return (await fn()).toDict();
  } catch (exc) {
    if (exc instanceof engine.MeasurementError) throw new ApiError(422, exc.code, exc.message);
    throw exc;
  }
}

router.post(
  "/measure/distance",
  h(async (req) => {
    const body = parse(DistanceIn, req.body);
    const ctx = await measureCtx(body.simulation_area_id);
    return measure(() => engine.distance(ctx, body.points.map((p) => [p.lon, p.lat]), body.mode));
  }),
);

router.post(
  "/measure/elevation",
  h(async (req) => {
    const body = parse(ElevationIn, req.body);
    const ctx = await measureCtx(body.simulation_area_id);
    return measure(() => engine.elevation(ctx, body.point.lon, body.point.lat));
  }),
);

/** Elevation/slope profile along a path, sampled from the original DEM. */
router.post(
  "/measure/profile",
  h(async (req) => {
    const body = parse(DistanceIn, req.body);
    const ctx = await measureCtx(body.simulation_area_id);
    return measure(() => engine.profile(ctx, body.points.map((p) => [p.lon, p.lat])));
  }),
);

router.post(
  "/measure/slope",
  h(async (req) => {
    const body = parse(SlopeIn, req.body);
    const ctx = await measureCtx(body.simulation_area_id);
    return measure(() => engine.slope(ctx, [body.a.lon, body.a.lat], [body.b.lon, body.b.lat]));
  }),
);

// --- demo environment -------------------------------------------------------------------------------------------------

/** Create the clearly-labelled DEMO environment from the bundled synthetic fixture. */
router.post(
  "/demo/setup",
  h(async () => {
    ensureAreasUnlocked();
    const settings = getSettings();
    const { DEMO_FIXTURE_CRS, buildFixtureWorkbook } = await import("../services/imports/fixtures.js");
    const excel = await import("../services/imports/excel.js");

    fs.mkdirSync(dirs.imports(), { recursive: true });
    const token = newId();
    const file = path.join(dirs.imports(), `${token}.xlsx`);
    await buildFixtureWorkbook(file);
    fs.writeFileSync(path.join(dirs.imports(), `${token}.name`), "DEMO_synthetic_fixture.xlsx", "utf-8");
    const p = await excel.previewImport(file, {
      sheet: null,
      sourceCrs: DEMO_FIXTURE_CRS,
      boundaryName: settings.defaultBoundaryName,
    });
    const [batch, area] = await excel.commitImport(p, {
      fileName: "DEMO_synthetic_fixture.xlsx",
      mapping: {},
      coverageBufferM: settings.coverageBufferM,
      areaName: `[DEMO] ${p.boundaryName}`,
    });
    const cov = bbox(readWkt(area.coverage_wkt)) as [number, number, number, number];
    const folder = path.join(dirs.datasets(), registry.DEMO_DATASET_ID);
    if (!fs.existsSync(path.join(folder, "dataset.json"))) registry.generateDemoDataset(cov);
    await registry.closeAllHandles();
    let ds = await registry.registerFromManifest(folder);
    if (!registry.datasetCovers(ds, area)) {
      fs.rmSync(folder, { recursive: true, force: true });
      registry.generateDemoDataset(cov);
      ds = await registry.registerFromManifest(folder);
    }
    const { buildDemoExercise } = await import("../services/exercises/demo.js");
    await withTransaction(async () => {
      await upd("simulation_areas", area, { dataset_id: ds._id, dataset_version: ds.version });
      await buildDemoExercise(area);
    });
    const featureCount = await count("geo_features", { import_batch_id: batch._id });
    return {
      import_batch_id: batch._id,
      simulation_area: areaOut(area),
      feature_count: featureCount,
      dataset_assigned: ds._id,
    };
  }),
);
