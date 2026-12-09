/**
 * The fixed simulation area: shipped with the program and active every time the app starts.
 *
 * The area is DATA, not code: `<seed dir>/area.json` names it, gives its boundary (WKT + explicit CRS) and the dataset
 * folder (`<seed dir>/datasets/<id>`) that provides its terrain and imagery. On every start-up – and after a backup is
 * restored – the app makes sure that the seed dataset is in the data folder and registered, the area exists under its
 * stable id (linked to the seed dataset when that covers it), and it is the active area.
 *
 * Nothing here is repaired or invented: an invalid seed boundary or a broken dataset is logged and skipped.
 */
import fs from "node:fs";
import path from "node:path";
import { dirs, getSettings } from "../config.js";
import type { DatasetDoc, SimulationAreaDoc } from "../db/models.js";
import { get, ins, upd, updMany } from "../db/mongo.js";
import { log } from "../log.js";
import * as registry from "./datasets/registry.js";
import { safeName } from "./datasets/safeName.js";
import { applyBoundary, boundaryFeature, parseBoundary } from "./geometry/boundary.js";
import { bbox, parseWkt, readWkt, toGeojson, writeWkt, type Geometry } from "./geometry/core.js";

export interface FixedAreaSpec {
  area_id: string;
  name: string;
  source_crs: string;
  boundary_wkt: string;
  dataset_id: string | null;
  home_bbox: number[] | null;
}

function bboxOrNull(v: unknown): number[] | null {
  if (!Array.isArray(v) || v.length !== 4) return null;
  const [w, s, e, n] = v.map(Number);
  return w < e && s < n ? [w, s, e, n] : null;
}

export function loadSpec(seedDir?: string): FixedAreaSpec | null {
  const p = path.join(seedDir ?? getSettings().seedDir, "area.json");
  if (!fs.existsSync(p)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    for (const k of ["area_id", "name", "source_crs", "boundary_wkt"]) {
      if (raw[k] === undefined) throw new Error(`missing ${k}`);
    }
    return {
      area_id: String(raw.area_id),
      name: String(raw.name),
      source_crs: String(raw.source_crs),
      boundary_wkt: String(raw.boundary_wkt),
      dataset_id: raw.dataset_id ?? null,
      home_bbox: bboxOrNull(raw.home_view_bbox),
    };
  } catch (exc) {
    log.error(`fixed area seed is unreadable (${p}): ${(exc as Error).message}`);
    return null;
  }
}

export const fixedHomeBbox = (): number[] | null => loadSpec()?.home_bbox ?? null;
export const fixedAreaId = (): string | null => loadSpec()?.area_id ?? null;
/** With a fixed area the set of areas is closed: no new areas, no switching, no boundary changes. */
export const areasLocked = (): boolean => loadSpec() !== null;
export const fixedDatasetId = (): string | null => loadSpec()?.dataset_id ?? null;

function coversArea(ds: DatasetDoc, area: SimulationAreaDoc): boolean {
  if (!ds.coverage_wkt || !area.geometry_wkt) return false;
  return readWkt(ds.coverage_wkt).covers(readWkt(area.geometry_wkt));
}

function manifestVersion(folder: string): string | null {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(folder, "dataset.json"), "utf-8")).version;
    return v === undefined || v === null ? "None" : String(v);
  } catch {
    return null;
  }
}

async function ensureDataset(spec: FixedAreaSpec): Promise<DatasetDoc | null> {
  if (!spec.dataset_id) return null;
  const target = path.join(dirs.datasets(), spec.dataset_id);
  const source = path.join(getSettings().seedDir, "datasets", spec.dataset_id);
  const sv = manifestVersion(source);
  const tv = manifestVersion(target);
  if (sv !== null && tv !== null && tv !== sv) {
    // the program ships a newer version of the area's data: replace the copy
    log.info(`fixed area dataset ${spec.dataset_id}: ${tv} -> ${sv}`);
    await registry.closeAllHandles();
    fs.rmSync(target, { recursive: true, force: true });
    fs.rmSync(path.join(dirs.tiles(), safeName(spec.dataset_id)), { recursive: true, force: true });
  }
  let ds: DatasetDoc | null;
  if (!fs.existsSync(path.join(target, "dataset.json"))) {
    if (!fs.existsSync(path.join(source, "dataset.json"))) {
      log.error(`fixed area dataset ${spec.dataset_id} is missing (not in ${target} nor ${source})`);
      return get("datasets", spec.dataset_id);
    }
    await registry.closeAllHandles();
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(source, target, { recursive: true });
    log.info(`fixed area dataset ${spec.dataset_id} copied into the data folder`);
    ds = null;
  } else {
    ds = await get("datasets", spec.dataset_id);
  }
  if (ds === null) {
    try {
      ds = await registry.registerFromManifest(target);
    } catch (exc) {
      if (exc instanceof registry.DatasetError) {
        log.error(`fixed area dataset ${spec.dataset_id} could not be registered: ${exc.message}`);
        return null;
      }
      throw exc;
    }
  }
  return ds;
}

async function addBoundaryFeature(spec: FixedAreaSpec, area: SimulationAreaDoc, poly: Geometry, issues: unknown[]): Promise<void> {
  const originalType = parseWkt(spec.boundary_wkt, spec.source_crs).geometryType ?? "";
  await ins("geo_features", {
    role: "simulation_boundary",
    label: spec.name,
    geometry_type: "Polygon",
    original_wkt: spec.boundary_wkt,
    source_crs: spec.source_crs,
    geometry_wkt: writeWkt(poly),
    geometry_geojson: toGeojson(poly),
    validity: "VALID",
    validation_messages: issues as any,
    containment: "INSIDE",
    simulation_area_id: area._id,
    properties: { original_geometry_type: originalType, source: "fixed_area_seed" },
  });
  await applyBoundary(area, poly); // extent, coverage, metrics, re-classify the objects
}

async function createArea(spec: FixedAreaSpec): Promise<SimulationAreaDoc | null> {
  const s = getSettings();
  const [poly, issues] = parseBoundary(spec.boundary_wkt, spec.source_crs, s.maxVerticesPerGeometry);
  if (poly === null) {
    log.error("fixed area boundary is invalid – area not created", { issues });
    return null;
  }
  const area = await ins("simulation_areas", {
    _id: spec.area_id,
    name: spec.name,
    original_wkt: spec.boundary_wkt,
    original_geometry_type: parseWkt(spec.boundary_wkt, spec.source_crs).geometryType ?? "",
    source_crs: spec.source_crs,
    geometry_wkt: writeWkt(poly),
    geometry_geojson: toGeojson(poly),
    bbox: bbox(poly),
    representative_point: [0, 0],
    area_m2: 0,
    coverage_buffer_m: s.coverageBufferM,
    coverage_wkt: writeWkt(poly),
    validation_status: "VALID",
    validation_messages: issues,
    is_active: false,
  });
  await addBoundaryFeature(spec, area, poly, issues);
  log.info(`fixed area ${spec.area_id} created from the seed`);
  return area;
}

/**
 * The fixed area's boundary follows the seed: one lost earlier is put back, and a boundary the program now ships
 * differently replaces the installed one – objects keep their coordinates and are re-classified.
 */
async function ensureBoundary(spec: FixedAreaSpec, area: SimulationAreaDoc): Promise<void> {
  const f = await boundaryFeature(area._id);
  if (f && f.original_wkt === spec.boundary_wkt && f.source_crs === spec.source_crs) return;
  const [poly, issues] = parseBoundary(spec.boundary_wkt, spec.source_crs, getSettings().maxVerticesPerGeometry);
  if (poly === null) {
    log.error("fixed area boundary is invalid – not applied", { issues });
    return;
  }
  if (!f) {
    await addBoundaryFeature(spec, area, poly, issues);
    log.info(`fixed area ${spec.area_id}: missing boundary restored from the seed`);
    return;
  }
  await upd("geo_features", f, {
    original_wkt: spec.boundary_wkt,
    source_crs: spec.source_crs,
    geometry_wkt: writeWkt(poly),
    geometry_geojson: toGeojson(poly),
    validation_messages: issues,
  });
  await upd("simulation_areas", area, { original_wkt: spec.boundary_wkt, source_crs: spec.source_crs });
  await applyBoundary(area, poly);
  log.info(`fixed area ${spec.area_id}: boundary updated from the seed`);
}

/** Make the seed area exist, have its terrain, and be the active area. Safe to call repeatedly. */
export async function ensureFixedArea(): Promise<SimulationAreaDoc | null> {
  const spec = loadSpec();
  if (spec === null) return null;
  try {
    const ds = await ensureDataset(spec);
    const area = (await get("simulation_areas", spec.area_id)) ?? (await createArea(spec));
    if (area === null) return null;
    await ensureBoundary(spec, area);
    // DEMO terrain is never attached to a real area (only to a "[DEMO]" one)
    if (ds !== null && (ds.status !== "DEMO" || area.name.startsWith("[DEMO]"))) {
      if (area.dataset_id !== ds._id && coversArea(ds, area)) {
        await upd("simulation_areas", area, { dataset_id: ds._id, dataset_version: ds.version });
      } else if (area.dataset_id === ds._id && area.dataset_version !== ds.version) {
        await upd("simulation_areas", area, { dataset_version: ds.version });
      }
    }
    await updMany("simulation_areas", { is_active: true, _id: { $ne: area._id } }, { is_active: false });
    if (!area.is_active) await upd("simulation_areas", area, { is_active: true });
    return area;
  } catch (exc) {
    log.error("fixed area could not be ensured", { exc: (exc as Error).stack });
    return null;
  }
}
