/**
 * Instructor deletions: simulation areas and terrain datasets ("maps") – port of `services/admin_delete.py`.
 *
 * Both are destructive, so a safety backup of the database is always taken first (restorable from the backup list),
 * and dataset files are moved aside (`data/datasets/_deleted/`) rather than erased.
 */
import fs from "node:fs";
import path from "node:path";
import { dirs } from "../config.js";
import type { DatasetDoc } from "../db/models.js";
import { col, del, find, get, opts, updMany, withTransaction } from "../db/mongo.js";
import { createBackup } from "./backup.js";
import { closeAllHandles } from "./datasets/registry.js";
import { fixedAreaId, fixedDatasetId } from "./fixedArea.js";

export const DELETED_DIR = "_deleted";

export class DeleteError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 422,
  ) {
    super(message);
  }
}

async function exerciseIds(areaId: string): Promise<string[]> {
  return (await find("exercises", { simulation_area_id: areaId })).map((e) => e._id);
}

export async function areaImpact(areaId: string) {
  const area = await get("simulation_areas", areaId);
  if (area === null) throw new DeleteError("area_not_found", "האזור לא נמצא", 404);
  const exIds = await exerciseIds(areaId);
  const features = await col("geo_features").countDocuments({ simulation_area_id: areaId }, opts());
  const attempts = exIds.length ? await col("attempts").countDocuments({ exercise_id: { $in: exIds } }, opts()) : 0;
  return { area_id: area._id, name: area.name, features, exercises: exIds.length, attempts, is_active: Boolean(area.is_active) };
}

export async function deleteArea(areaId: string) {
  const impact = await areaImpact(areaId);
  if (areaId === fixedAreaId()) {
    throw new DeleteError("fixed_area", "זהו אזור הסימולציה הקבוע של המערכת – לא ניתן למחוק אותו", 409);
  }
  const safety = await createBackup("before-delete-area");
  const exIds = await exerciseIds(areaId);
  await withTransaction(async () => {
    if (exIds.length) {
      const attIds = (await find("attempts", { exercise_id: { $in: exIds } })).map((a) => a._id);
      if (attIds.length) {
        await del("answer_results", { attempt_id: { $in: attIds } });
        await del("answers", { attempt_id: { $in: attIds } });
        await del("attempt_gradings", { _id: { $in: attIds } });
        await del("attempts", { _id: { $in: attIds } });
      }
      const verIds = (await find("exercise_versions", { exercise_id: { $in: exIds } })).map((v) => v._id);
      if (verIds.length) {
        await del("questions", { exercise_version_id: { $in: verIds } });
        await del("exercise_versions", { _id: { $in: verIds } });
      }
      await del("exercises", { _id: { $in: exIds } });
    }
    // features: children (line points) before their parents
    const ids = (await find("geo_features", { simulation_area_id: areaId })).map((f) => f._id);
    await updMany("geo_features", { parent_feature_id: { $in: ids } }, { parent_feature_id: null });
    await del("geo_features", { simulation_area_id: areaId });
    await del("simulation_areas", { _id: areaId });
  });
  return { ...impact, deleted: true, safety_backup: safety.name };
}

function folder(ds: DatasetDoc): string | null {
  const rel = ds.elevation_path || ds.imagery_path;
  return rel ? rel.replaceAll("\\", "/").split("/")[0] : null;
}

export async function datasetImpact(datasetId: string) {
  const ds = await get("datasets", datasetId);
  if (ds === null) throw new DeleteError("dataset_not_found", "מאגר הנתונים לא נמצא", 404);
  const areas = (await find("simulation_areas", { dataset_id: datasetId })).map((a) => a.name);
  return { dataset_id: ds._id, name: ds.name, status: ds.status, areas, folder: folder(ds) };
}

function stampUtc(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export async function deleteDataset(datasetId: string) {
  const impact = await datasetImpact(datasetId);
  if (datasetId === fixedDatasetId()) {
    throw new DeleteError("fixed_dataset", "זוהי המפה של אזור הסימולציה הקבוע – לא ניתן למחוק אותה", 409);
  }
  const safety = await createBackup("before-delete-map");
  await closeAllHandles();
  await withTransaction(async () => {
    await updMany("simulation_areas", { dataset_id: datasetId }, { dataset_id: null });
    await updMany("geo_features", { dataset_id: datasetId }, { dataset_id: null });
    await updMany("exercises", { dataset_id: datasetId }, { dataset_id: null });
    await updMany("simulation_areas", { dataset_id: null }, { dataset_version: null });
    await del("datasets", { _id: datasetId });
  });
  let movedTo: string | null = null;
  const f = impact.folder;
  if (f) {
    const src = path.join(dirs.datasets(), f);
    if (fs.existsSync(src) && fs.statSync(src).isDirectory()) {
      const dest = path.join(dirs.datasets(), DELETED_DIR, `${f}-${stampUtc()}`);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        fs.renameSync(src, dest);
      } catch {
        fs.cpSync(src, dest, { recursive: true });
        fs.rmSync(src, { recursive: true, force: true });
      }
      movedTo = path.relative(dirs.datasets(), dest);
    }
  }
  return { ...impact, deleted: true, safety_backup: safety.name, files_moved_to: movedTo };
}
