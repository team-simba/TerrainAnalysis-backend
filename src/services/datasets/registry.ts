/**
 * Dataset registry.
 *
 * Datasets live in `<data>/datasets/<folder>/` with a `dataset.json` manifest. The backend only reads files from its
 * own datasets directory; browsers never supply file paths.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dirs } from "../../config.js";
import type { DatasetDoc, SimulationAreaDoc } from "../../db/models.js";
import { build, find, get, upd, col, opts } from "../../db/mongo.js";
import { log } from "../../log.js";
import { polygon, readWkt, resolveCrs, WGS84, writeWkt } from "../geometry/core.js";
import { RasterHandle, transformBounds } from "./raster.js";
import { writeFloat32GeoTiff } from "./geotiffWriter.js";

export const STATUSES = new Set(["DEMO", "UNVERIFIED", "VERIFIED"]);
export const DEMO_DATASET_ID = "demo-synthetic-terrain";

export class DatasetError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const handles = new Map<string, Promise<RasterHandle>>();

function safeChild(base: string, rel: string): string {
  // stored paths are "/"-separated; one registered on Windows ("\") still resolves on a Linux server
  const root = path.resolve(base);
  const p = path.resolve(root, rel.replaceAll("\\", "/"));
  if (!p.startsWith(root + path.sep)) {
    throw new DatasetError("path_outside_datasets", `נתיב קובץ מחוץ לתיקיית הנתונים: ${rel}`);
  }
  return p;
}

async function sha256(p: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(p, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function getHandle(ds: DatasetDoc, kind: "elevation" | "imagery" = "elevation"): Promise<RasterHandle | null> {
  const rel = kind === "elevation" ? ds.elevation_path : ds.imagery_path;
  if (!rel) return null;
  const key = `${ds._id}:${ds.version}:${kind}`;
  let h = handles.get(key);
  if (!h) {
    const p = safeChild(dirs.datasets(), rel);
    if (!fs.existsSync(p)) throw new DatasetError("dataset_file_missing", `קובץ הנתונים חסר: ${rel}`);
    h = RasterHandle.open(p);
    handles.set(key, h);
    h.catch(() => handles.delete(key));
  }
  return h;
}

// Map tiles ask for their dataset on every request; with a remote database (~150 ms a round trip) that read is cached
// for a short while. Datasets only change on a scan / start-up / restore, which clear the cache (closeAllHandles).
const DS_TTL_MS = 30_000;
const dsCache = new Map<string, [number, DatasetDoc]>();

export async function datasetForTiles(datasetId: string): Promise<DatasetDoc | null> {
  const hit = dsCache.get(datasetId);
  if (hit && Date.now() - hit[0] < DS_TTL_MS) return hit[1];
  const d = await get("datasets", datasetId);
  if (d) dsCache.set(datasetId, [Date.now(), d]);
  return d;
}

export async function closeAllHandles(): Promise<void> {
  dsCache.clear();
  const all = [...handles.values()];
  handles.clear();
  await Promise.all(all.map(async (p) => (await p.catch(() => null))?.close()));
}

/** shapely `box(w, s, e, n).wkt` (same vertex order). */
export function boxWkt(w: number, s: number, e: number, n: number): string {
  return writeWkt(polygon([[e, s], [e, n], [w, n], [w, s], [e, s]]));
}

/** Reads a folder's manifest and its rasters; returns the dataset document (inserted or replaced). */
export async function registerFromManifest(folder: string): Promise<DatasetDoc> {
  const datasetsDir = dirs.datasets();
  const name = path.basename(folder);
  let manifest: Record<string, any>;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(folder, "dataset.json"), "utf-8"));
  } catch (exc) {
    throw new DatasetError("bad_manifest", `קובץ manifest לא תקין (${name}): ${(exc as Error).message}`);
  }
  const status = manifest.status ?? "UNVERIFIED";
  if (!STATUSES.has(status)) throw new DatasetError("bad_status", `סטטוס לא חוקי: ${status}`);
  if (status === "VERIFIED" && !manifest.accuracy?.validation_report) {
    throw new DatasetError("verified_without_evidence", "לא ניתן לסמן מאגר כ-VERIFIED ללא accuracy.validation_report");
  }
  const derived = manifest.derived_imagery ?? null;
  if (derived !== null && derived !== "hillshade") throw new DatasetError("bad_derived_imagery", `derived_imagery לא נתמך: ${derived}`);
  if (derived && !manifest.elevation) throw new DatasetError("bad_derived_imagery", "derived_imagery דורש מודל גובה");
  if (!manifest.vertical_datum && manifest.elevation) log.warn(`dataset ${name} has no vertical datum declared`);

  const relFolder = path.relative(path.resolve(datasetsDir), path.resolve(folder)).split(path.sep).join("/");
  const elevRel = manifest.elevation ? `${relFolder}/${manifest.elevation}` : null;
  const imgRel = manifest.imagery ? `${relFolder}/${manifest.imagery}` : null;

  const checksums: Record<string, string> = {};
  let coverageWkt: string | null = null;
  let horizontalCrs: string | null = manifest.horizontal_crs ?? null;
  // SHA-256 recorded when the files were prepared – used when the size still matches (no reading of hundreds of MB)
  const declared = new Map<string, any>();
  for (const f of Object.values(manifest.optimized?.files ?? {})) {
    if (f && typeof f === "object") declared.set((f as any).file, f);
  }
  for (const rel of [elevRel, imgRel]) {
    if (!rel) continue;
    const p = safeChild(datasetsDir, rel);
    if (!fs.existsSync(p)) throw new DatasetError("dataset_file_missing", `קובץ הנתונים חסר: ${rel}`);
    const d = declared.get(path.basename(p));
    checksums[rel] = d?.sha256 && d.bytes_after === fs.statSync(p).size ? d.sha256 : await sha256(p);
  }
  if (elevRel) {
    let src: RasterHandle;
    try {
      src = await RasterHandle.open(safeChild(datasetsDir, elevRel));
    } catch (exc) {
      if ((exc as Error).name === "CrsValidationError" || /מערכת קואורדינטות/.test((exc as Error).message)) {
        throw new DatasetError("raster_without_crs", "לקובץ הגובה אין CRS מוגדר");
      }
      throw exc;
    }
    try {
      const fileCrs = src.crs;
      if (horizontalCrs && resolveCrs(horizontalCrs) !== resolveCrs(fileCrs)) {
        throw new DatasetError("crs_mismatch", `ה-CRS שהוצהר (${horizontalCrs}) שונה מה-CRS בקובץ (${fileCrs})`);
      }
      horizontalCrs = horizontalCrs ?? fileCrs;
      const [l, b, r, t] = src.bounds();
      const [w, s, e, n] = transformBounds(src.crs, WGS84, l, b, r, t, 21);
      coverageWkt = boxWkt(w, s, e, n);
    } finally {
      await src.close();
    }
  }

  const id = manifest.id ?? name;
  const existing = await get("datasets", id);
  const fields: Partial<DatasetDoc> = {
    name: manifest.name ?? name,
    source: manifest.source ?? "",
    version: String(manifest.version ?? "1"),
    status,
    horizontal_crs: horizontalCrs ?? "UNKNOWN",
    vertical_datum: manifest.vertical_datum ?? null,
    coverage_wkt: coverageWkt,
    resolution_m: manifest.resolution_m ?? null,
    accuracy: manifest.accuracy ?? {},
    license: manifest.license ?? {},
    acquisition_date: manifest.acquisition_date ?? null,
    elevation_path: elevRel,
    imagery_path: imgRel,
    derived_imagery: derived,
    checksums,
  };
  dsCache.delete(id);
  if (existing) return (await upd("datasets", id, fields))!;
  const doc = build("datasets", { _id: id, ...fields });
  await col("datasets").insertOne(doc, opts());
  return doc;
}

export async function scanDatasets(): Promise<[DatasetDoc[], { folder: string; code: string; message: string }[]]> {
  const dir = dirs.datasets();
  fs.mkdirSync(dir, { recursive: true });
  const registered: DatasetDoc[] = [];
  const errors: { folder: string; code: string; message: string }[] = [];
  // folders starting with "_" are not datasets (e.g. "_deleted" – maps removed by the instructor)
  const folders = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_"))
    .map((e) => e.name)
    .sort();
  for (const f of folders) {
    const folder = path.join(dir, f);
    if (!fs.existsSync(path.join(folder, "dataset.json"))) continue;
    try {
      registered.push(await registerFromManifest(folder));
    } catch (exc) {
      if (!(exc instanceof DatasetError)) throw exc;
      errors.push({ folder: f, code: exc.code, message: exc.message });
    }
  }
  return [registered, errors];
}

export function datasetCovers(ds: DatasetDoc, area: SimulationAreaDoc): boolean {
  if (!ds.coverage_wkt) return false;
  return readWkt(ds.coverage_wkt).covers(readWkt(area.coverage_wkt));
}

/**
 * Assign the best covering dataset (VERIFIED > UNVERIFIED > DEMO); `area` is changed in place AND in the database.
 * DEMO datasets are only assigned to areas that come from DEMO fixtures.
 */
export async function autoAssignDataset(area: SimulationAreaDoc): Promise<DatasetDoc | null> {
  const order: Record<string, number> = { VERIFIED: 0, UNVERIFIED: 1, DEMO: 2 };
  const candidates = (await find("datasets")).filter(
    (d) => datasetCovers(d, area) && (d.status !== "DEMO" || area.name.startsWith("[DEMO]")),
  );
  candidates.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9));
  const best = candidates[0];
  if (!best) return null;
  await upd("simulation_areas", area, { dataset_id: best._id, dataset_version: best.version });
  return best;
}

// --- DEMO dataset ----------------------------------------------------------------

/** Deterministic pseudo-random numbers in [0, 1) (mulberry32) – for the synthetic DEMO terrain only. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Write a SYNTHETIC elevation raster for software testing only. The terrain is a deterministic sum of Gaussian hills.
 * It does not represent any real place and is labelled DEMO everywhere it appears.
 */
export function generateDemoDataset(bounds: [number, number, number, number]): string {
  const folder = path.join(dirs.datasets(), DEMO_DATASET_ID);
  fs.mkdirSync(folder, { recursive: true });
  const [west, south, east, north] = bounds;
  const res = 1 / 3600; // 1 arc-second (~30 m)
  const width = Math.ceil((east - west) / res);
  const height = Math.ceil((north - south) / res);
  const rand = rng(20261105);
  const cx = (west + east) / 2;
  const cy = (south + north) / 2;
  const span = Math.max(east - west, north - south);
  const hills: [number, number, number, number][] = [];
  for (let i = 0; i < 14; i++) {
    const hx = cx + (rand() - 0.5) * span;
    const hy = cy + (rand() - 0.5) * span;
    const sigma = span * (0.04 + rand() * 0.12);
    const amp = 80 + rand() * 600;
    hills.push([hx, hy, sigma, amp]);
  }
  const valley = 2 * (span * 0.03) ** 2;
  const elev = new Float32Array(width * height);
  for (let r = 0; r < height; r++) {
    const lat = north - (r + 0.5) * res;
    for (let c = 0; c < width; c++) {
      const lon = west + (c + 0.5) * res;
      let v = 150;
      for (const [hx, hy, sigma, amp] of hills) v += amp * Math.exp(-((lon - hx) ** 2 + (lat - hy) ** 2) / (2 * sigma ** 2));
      v -= 120 * Math.exp(-(((lon - cx) - (lat - cy)) ** 2) / valley); // a valley along the diagonal
      elev[r * width + c] = v;
    }
  }
  writeFloat32GeoTiff(path.join(folder, "demo_dem.tif"), elev, width, height, {
    epsg: 4326,
    originX: west,
    originY: north,
    pixelX: res,
    pixelY: res,
    nodata: -9999,
    metadata: { DATA_KIND: "SYNTHETIC_DEMO", WARNING: "NOT REAL TERRAIN" },
  });
  const manifest = {
    id: DEMO_DATASET_ID,
    name: "DEMO – שטח סינתטי לבדיקות תוכנה",
    source: "Generated by TerrainAnalysis (synthetic Gaussian hills). NOT REAL TERRAIN.",
    version: "1",
    status: "DEMO",
    horizontal_crs: "EPSG:4326",
    vertical_datum: "SYNTHETIC (none)",
    elevation: "demo_dem.tif",
    imagery: null,
    resolution_m: 30.9,
    accuracy: { note: "Synthetic data – no real-world accuracy." },
    license: { name: "Generated internally", offline_storage_allowed: true },
    acquisition_date: null,
  };
  fs.writeFileSync(path.join(folder, "dataset.json"), JSON.stringify(manifest, null, 2), "utf-8");
  return folder;
}
