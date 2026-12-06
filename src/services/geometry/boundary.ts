/**
 * Simulation-area boundary as an editable feature.
 *
 * The boundary is the area's `simulation_boundary` GeoFeature. Editing it updates the area geometry (extent, bbox,
 * coverage) and re-classifies every feature of the area; deleting it leaves the area, its terrain and its objects in
 * place, with containment `UNKNOWN`. Nothing is repaired or closed automatically – invalid boundaries are refused
 * with the reasons.
 */
import type { GeoFeatureDoc, Issue, SimulationAreaDoc } from "../../db/models.js";
import { col, find, get, opts, upd } from "../../db/mongo.js";
import {
  bbox,
  classifyContainment,
  geodesicAreaM2,
  geomType,
  metricBuffer,
  normalizeBoundary,
  parseWkt,
  readWkt,
  representativePoint,
  toGeojson,
  writeWkt,
  type Geometry,
} from "./core.js";

export async function boundaryFeature(areaId: string | null | undefined, excludeId: string | null = null): Promise<GeoFeatureDoc | null> {
  if (!areaId) return null;
  for (const f of await find("geo_features", { simulation_area_id: areaId, role: "simulation_boundary" })) {
    if (f._id !== excludeId && f.geometry_wkt) return f;
  }
  return null;
}

/** The polygon features are tested against, or null when the area has no boundary. */
export async function areaBoundary(areaId: string | null | undefined): Promise<Geometry | null> {
  const f = await boundaryFeature(areaId);
  if (!f) return null;
  const g = readWkt(f.geometry_wkt!);
  return geomType(g) === "Polygon" ? g : null;
}

export async function containment(areaId: string | null | undefined, geom: Geometry): Promise<string> {
  const poly = await areaBoundary(areaId);
  return poly === null ? "UNKNOWN" : classifyContainment(poly, geom);
}

export async function reclassifyArea(areaId: string, poly: Geometry | null): Promise<void> {
  const ops = [];
  for (const f of await find("geo_features", { simulation_area_id: areaId })) {
    if (f.role === "simulation_boundary") continue;
    const c = poly !== null && f.geometry_wkt ? classifyContainment(poly, readWkt(f.geometry_wkt)) : "UNKNOWN";
    if (c !== f.containment) {
      ops.push({ updateOne: { filter: { _id: f._id }, update: { $set: { containment: c, updated_at: new Date() } } } });
    }
  }
  if (ops.length) await col("geo_features").bulkWrite(ops, opts());
}

/** Make `poly` the area's geometry (extent + coverage) and re-classify its features. `area` is updated in place. */
export async function applyBoundary(area: SimulationAreaDoc, poly: Geometry): Promise<void> {
  const registry = await import("../datasets/registry.js");
  const coverage = metricBuffer(poly, area.coverage_buffer_m);
  const rp = representativePoint(poly);
  await upd("simulation_areas", area, {
    geometry_wkt: writeWkt(poly),
    geometry_geojson: toGeojson(poly),
    bbox: bbox(poly),
    representative_point: [rp.getX(), rp.getY()],
    area_m2: geodesicAreaM2(poly),
    coverage_wkt: writeWkt(coverage),
  });
  const ds = area.dataset_id ? await get("datasets", area.dataset_id) : null;
  if (ds === null || !registry.datasetCovers(ds, area)) {
    // Prefer a dataset that covers the new extent; otherwise keep the current one (partial coverage is reported by
    // the measurement engine per point, never invented). autoAssignDataset only writes when it finds one.
    await registry.autoAssignDataset(area);
  }
  await reclassifyArea(area._id, poly);
}

/** Parse + validate a boundary (POLYGON or closed simple LINESTRING). Returns [polygon, issues]. */
export function parseBoundary(wkt: string, crs: string, maxVertices: number): [Geometry | null, Issue[]] {
  const result = normalizeBoundary(parseWkt(wkt, crs, maxVertices));
  return [result.isValid ? result.polygon : null, result.issues.map((i) => i.toDict()) as Issue[]];
}
