/** Shared pieces of the API: output shapes, area lookups, instructor check, device (client) id. */
import type { NextFunction, Request, Response } from "express";
import type { DatasetDoc, GeoFeatureDoc, SimulationAreaDoc } from "../db/models.js";
import { findOne, get } from "../db/mongo.js";
import { ApiError } from "../http/errors.js";
import * as adminAuth from "../services/adminAuth.js";
import { bbox, readWkt } from "../services/geometry/core.js";
import { areasLocked, fixedAreaId, fixedHomeBbox } from "../services/fixedArea.js";

export function coverageBbox(wkt: string | null | undefined): number[] | null {
  return wkt ? bbox(readWkt(wkt)) : null;
}

export function areaOut(a: SimulationAreaDoc) {
  const fixed = a._id === fixedAreaId();
  return {
    id: a._id,
    name: a.name,
    original_wkt: a.original_wkt,
    original_geometry_type: a.original_geometry_type,
    source_crs: a.source_crs,
    geometry_wkt: a.geometry_wkt,
    geometry_geojson: a.geometry_geojson,
    bbox: a.bbox,
    representative_point: a.representative_point,
    area_m2: a.area_m2,
    coverage_buffer_m: a.coverage_buffer_m,
    coverage_bbox: coverageBbox(a.coverage_wkt) ?? a.bbox,
    validation_status: a.validation_status,
    validation_messages: a.validation_messages ?? [],
    dataset_id: a.dataset_id ?? null,
    dataset_version: a.dataset_version ?? null,
    is_active: Boolean(a.is_active),
    is_demo: a.name.startsWith("[DEMO]"),
    is_fixed: fixed,
    home_bbox: fixed ? fixedHomeBbox() : null,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
}

export async function datasetOut(d: DatasetDoc) {
  let kind: "raster" | "demo_hillshade" | "dem_hillshade" | "none";
  if (d.imagery_path) kind = "raster";
  else if (d.status === "DEMO" && d.elevation_path) kind = "demo_hillshade";
  else if (d.derived_imagery === "hillshade" && d.elevation_path) kind = "dem_hillshade";
  else kind = "none";
  return {
    id: d._id,
    name: d.name,
    source: d.source ?? "",
    version: d.version,
    status: d.status,
    horizontal_crs: d.horizontal_crs,
    vertical_datum: d.vertical_datum ?? null,
    coverage_wkt: d.coverage_wkt ?? null,
    coverage_bbox: coverageBbox(d.coverage_wkt),
    resolution_m: d.resolution_m ?? null,
    accuracy: d.accuracy ?? {},
    license: d.license ?? {},
    acquisition_date: d.acquisition_date ?? null,
    has_elevation: Boolean(d.elevation_path),
    has_imagery: kind !== "none",
    imagery_kind: kind,
    imagery_max_level: kind === "raster" ? await imageryMaxLevel(d) : null,
    checksums: d.checksums ?? {},
  };
}

async function imageryMaxLevel(d: DatasetDoc): Promise<number | null> {
  const registry = await import("../services/datasets/registry.js");
  const raster = await import("../services/datasets/raster.js");
  try {
    const handle = await registry.getHandle(d, "imagery");
    return handle ? raster.imageryMaxLevel(handle) : null;
  } catch (exc) {
    if (exc instanceof registry.DatasetError) return null;
    throw exc;
  }
}

export const AREAS_LOCKED_MESSAGE = "אזור הסימולציה קבוע במערכת – לא ניתן להוסיף, להחליף או לשנות אזורים";

export function ensureAreasUnlocked(): void {
  if (areasLocked()) throw new ApiError(409, "areas_locked", AREAS_LOCKED_MESSAGE);
}

export function ensureBoundaryMutable(areaId: string | null | undefined): void {
  if (areaId && areaId === fixedAreaId()) throw new ApiError(409, "areas_locked", AREAS_LOCKED_MESSAGE);
}

export async function getAreaOr404(areaId: string): Promise<SimulationAreaDoc> {
  const a = await get("simulation_areas", areaId);
  if (!a) throw new ApiError(404, "area_not_found", "אזור הסימולציה לא נמצא");
  return a;
}

export async function resolveArea(areaId: string | null | undefined): Promise<SimulationAreaDoc | null> {
  if (areaId) return getAreaOr404(areaId);
  return findOne("simulation_areas", { is_active: true });
}

export const ADMIN_HEADER = "x-admin-token";

export function adminToken(req: Request): string | null {
  const v = req.headers[ADMIN_HEADER];
  return typeof v === "string" ? v : null;
}

export function isAdmin(req: Request): boolean {
  return adminAuth.valid(adminToken(req));
}

export function ensureAdmin(req: Request): void {
  if (!isAdmin(req)) throw new ApiError(401, "admin_required", "נדרשת כניסה למצב מדריך");
}

/** Middleware: instructor-only endpoints (authoring, answers, other trainees' results). */
export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  try {
    ensureAdmin(req);
    next();
  } catch (e) {
    next(e);
  }
}

// --- personal objects (per device) -------------------------------------------------------------------------------
// Every browser sends a random device id. Objects drawn in free analysis / the tutorial and the layers they go to
// belong to that device only; imported data, the boundary, exam material and answers are shared (D-069).
export const CLIENT_HEADER = "x-ta-client";
export const LOCAL_CLIENT = "local"; // requests without a device id (scripts, tests)
export const SHARED_OWNER = "shared"; // owner of instructor (exam) layers – shared by every device
const CLIENT_RE = /^[A-Za-z0-9-]{8,64}$/;

export function clientId(req: Request): string {
  const v = req.headers[CLIENT_HEADER];
  if (v === undefined || v === "") return LOCAL_CLIENT;
  if (typeof v !== "string" || !CLIENT_RE.test(v)) throw new ApiError(400, "invalid_client_id", "מזהה מכשיר לא תקין");
  return v;
}

/** A user's own drawing (free analysis / tutorial) – not imported data, the boundary, exam material or answers. */
export function isPersonal(role: string, properties: Record<string, any> | null | undefined, importBatchId: string | null = null): boolean {
  const p = properties ?? {};
  return (role === "annotation" || role === "measurement") && importBatchId === null && !p.admin_sketch && !p.question_object;
}

export function visibleTo(f: GeoFeatureDoc, client: string): boolean {
  return f.owner_id === null || f.owner_id === undefined || f.owner_id === client;
}

export async function getFeatureOr404(featureId: string, client: string): Promise<GeoFeatureDoc> {
  const f = await get("geo_features", featureId);
  if (!f || !visibleTo(f, client)) throw new ApiError(404, "feature_not_found", "האובייקט לא נמצא");
  return f;
}

/** FeatureOut (the stored feature, `_id` → `id`, owner not exposed). */
export function featureOut(f: GeoFeatureDoc) {
  return {
    id: f._id,
    role: f.role,
    label: f.label,
    geometry_type: f.geometry_type,
    original_wkt: f.original_wkt ?? null,
    source_crs: f.source_crs,
    geometry_wkt: f.geometry_wkt ?? null,
    geometry_geojson: f.geometry_geojson ?? null,
    validity: f.validity,
    validation_messages: f.validation_messages ?? [],
    containment: f.containment,
    parent_feature_id: f.parent_feature_id ?? null,
    simulation_area_id: f.simulation_area_id ?? null,
    dataset_id: f.dataset_id ?? null,
    import_batch_id: f.import_batch_id ?? null,
    source_sheet: f.source_sheet ?? null,
    source_row: f.source_row ?? null,
    properties: f.properties ?? {},
    revision: f.revision,
    created_at: f.created_at,
    updated_at: f.updated_at,
  };
}

/** Query string value as a string (Express may give arrays). */
export function q(req: Request, name: string): string | undefined {
  const v = req.query[name];
  return typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : undefined;
}
