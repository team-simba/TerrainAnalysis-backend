/**
 * Database backup and restore (MongoDB → local files; names, never paths, come from clients).
 *
 * A backup is one gzip-compressed JSON file (MongoDB Extended JSON, relaxed – dates keep their type) with every
 * application collection and the schema version: `terrain-<UTC stamp>[-label].json.gz` in `<data>/backups`. The
 * format is the one the Python server wrote, so old backups restore here and the other way round. Restoring checks
 * the file, keeps a safety backup of the current data, then replaces the content of every collection (in a
 * transaction when the server supports one). Map rasters are files and are not part of a database backup.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { EJSON } from "bson";
import { dirs } from "../config.js";
import { MODELS } from "../db/models.js";
import { rawCol, withTransaction, opts } from "../db/mongo.js";
import { SCHEMA_VERSION, schemaVersion, upgradeDatabase } from "../db/migrate.js";

export const NAME_RE = /^terrain-\d{8}-\d{6}(-[a-z0-9-]{1,40})?\.json\.gz$/;
export const FORMAT = "terrain-analysis-mongo-backup";

export class BackupError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const collections = (): string[] => Object.keys(MODELS).sort();

function sha256(p: string): string {
  return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/** Python `datetime.isoformat()` of a UTC time: `2026-12-02T10:11:12.123456+00:00` (microseconds only when set). */
export function pyIsoUtc(d: Date): string {
  const iso = d.toISOString(); // 2026-12-02T10:11:12.123Z
  const ms = d.getUTCMilliseconds();
  return (ms ? iso.replace(/\.(\d{3})Z$/, ".$1000") : iso.replace(/\.\d{3}Z$/, "")) + "+00:00";
}

function info(p: string) {
  const st = fs.statSync(p);
  return { name: path.basename(p), size_bytes: st.size, sha256: sha256(p), created_at: pyIsoUtc(st.mtime) };
}

function read(p: string): { schema_version?: number; collections: Record<string, any[]> } & Record<string, any> {
  let data: any;
  try {
    data = EJSON.parse(gunzipSync(fs.readFileSync(p)).toString("utf-8"), { relaxed: true });
  } catch (exc) {
    throw new BackupError("invalid_backup", `קובץ הגיבוי אינו תקין: ${(exc as Error).message}`);
  }
  if (!data || typeof data !== "object" || data.format !== FORMAT || typeof data.collections !== "object" || data.collections === null || Array.isArray(data.collections)) {
    throw new BackupError("invalid_backup", "בדיקת תקינות קובץ הגיבוי נכשלה");
  }
  if (Number(data.schema_version ?? 0) > SCHEMA_VERSION) {
    throw new BackupError("invalid_backup", "הגיבוי נוצר בגרסה חדשה יותר של התוכנה");
  }
  return data;
}

function stampUtc(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

export async function createBackup(label?: string | null) {
  const destDir = dirs.backups();
  fs.mkdirSync(destDir, { recursive: true });
  const suffix = label ? `-${label.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40)}` : "";
  const base = `terrain-${stampUtc()}${suffix.replace(/-+$/, "")}`;
  let dest = path.join(destDir, `${base}.json.gz`);
  for (let n = 1; fs.existsSync(dest); n++) dest = path.join(destDir, `${base}-${n}.json.gz`);
  const payload: Record<string, unknown> = {
    format: FORMAT,
    schema_version: await schemaVersion(),
    created_at: new Date(),
    collections: Object.fromEntries(
      await Promise.all(collections().map(async (n) => [n, await rawCol(n).find({}).toArray()] as const)),
    ),
  };
  const tmp = dest.replace(/\.json\.gz$/, ".tmp");
  fs.writeFileSync(tmp, gzipSync(Buffer.from(EJSON.stringify(payload, { relaxed: true }), "utf-8"), { level: 6 }));
  fs.renameSync(tmp, dest);
  return { ...info(dest), schema_revision: String(read(dest).schema_version) };
}

export function listBackups() {
  const d = dirs.backups();
  if (!fs.existsSync(d)) return [];
  return fs
    .readdirSync(d)
    .filter((n) => NAME_RE.test(n))
    .sort()
    .reverse()
    .map((n) => info(path.join(d, n)));
}

function resolve(name: string): string {
  if (!NAME_RE.test(name)) throw new BackupError("invalid_name", "שם קובץ גיבוי לא תקין");
  const dir = path.resolve(dirs.backups());
  const p = path.resolve(dir, name);
  if (path.dirname(p) !== dir || !fs.existsSync(p)) throw new BackupError("backup_not_found", "קובץ הגיבוי לא נמצא");
  return p;
}

/** Replace the content of every collection with a backup (a safety backup of the current data is made first). */
export async function restoreBackup(name: string) {
  const data = read(resolve(name));
  const safety = await createBackup("before-restore");
  const { closeAllHandles } = await import("./datasets/registry.js");
  await closeAllHandles();
  const colls = data.collections;
  try {
    await withTransaction(async () => {
      for (const n of collections()) {
        const c = rawCol(n);
        await c.deleteMany({}, opts());
        const docs = colls[n] ?? [];
        if (docs.length) await c.insertMany(docs, opts());
      }
    });
  } catch (exc) {
    throw new BackupError("restore_failed", `השחזור נכשל: ${(exc as Error).message}. גיבוי הבטיחות: ${safety.name}`);
  }
  await upgradeDatabase(Number(data.schema_version ?? 0));
  // the fixed area does not depend on any backup: recreate it / make it active again
  const { ensureFixedArea } = await import("./fixedArea.js");
  await ensureFixedArea();
  return { restored: name, safety_backup: safety.name };
}
