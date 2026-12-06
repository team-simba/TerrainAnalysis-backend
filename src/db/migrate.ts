/**
 * Database preparation at start-up: indexes (connect) and the schema version. MongoDB needs no table migrations; a
 * change that needs existing documents converted bumps SCHEMA_VERSION and adds the conversion step here (run once,
 * recorded in `app_meta`).
 */
import { log } from "../log.js";
import { connect, rawCol } from "./mongo.js";

export const SCHEMA_VERSION = 2;

/** `dataVersion`: the schema a restored backup was written with – its conversion steps run again. */
export async function upgradeDatabase(dataVersion?: number): Promise<void> {
  await connect();
  const meta = rawCol("app_meta");
  const cur = await meta.findOne({ _id: "schema" });
  const have = dataVersion ?? (cur?.version ?? 0);
  if (have < 2) await personalObjectsPerDevice(cur !== null || dataVersion !== undefined);
  if (!cur || (cur.version ?? 0) < SCHEMA_VERSION) {
    await meta.updateOne({ _id: "schema" }, { $set: { version: SCHEMA_VERSION, updated_at: new Date() } }, { upsert: true });
  }
}

function personal(doc: any): boolean {
  const p = doc.properties ?? {};
  return ["annotation", "measurement"].includes(doc.role) && (doc.import_batch_id ?? null) === null
    && !p.admin_sketch && !p.question_object;
}

/**
 * v2 (D-069): drawings and layers became per device. Earlier ones were shared and have no owner, so they are removed
 * (a backup is taken first). Layers that exam material uses become the instructor's shared layers. Idempotent.
 */
export async function personalObjectsPerDevice(backup: boolean) {
  const features = rawCol("geo_features");
  const layers = rawCol("layers");
  const orphans = (await features.find({ owner_id: null }).toArray()).filter(personal).map((d) => d._id);
  const stale = await layers.find({ owner_id: null }).toArray();
  if (!orphans.length && !stale.length) return { features: 0, layers: 0, shared_layers: 0 };
  if (backup) {
    const { createBackup } = await import("../services/backup.js");
    await createBackup("before-personal-objects");
  }
  if (orphans.length) {
    await features.deleteMany({ _id: { $in: orphans } });
    await features.deleteMany({ parent_feature_id: { $in: orphans } });
  }
  const used = new Set((await features.find({}).toArray()).map((d) => d.properties?.layer_id));
  const keep = stale.filter((d) => used.has(d._id)).map((d) => d._id);
  const drop = stale.filter((d) => !used.has(d._id)).map((d) => d._id);
  if (keep.length) await layers.updateMany({ _id: { $in: keep } }, { $set: { owner_id: "shared" } });
  if (drop.length) await layers.deleteMany({ _id: { $in: drop } });
  const out = { features: orphans.length, layers: drop.length, shared_layers: keep.length };
  log.info("personal objects per device: removed", out);
  return out;
}

export async function schemaVersion(): Promise<number> {
  await connect();
  const doc = await rawCol("app_meta").findOne({ _id: "schema" });
  return doc ? Number(doc.version) : 0;
}
