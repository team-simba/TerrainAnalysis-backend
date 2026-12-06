/**
 * Application configuration.
 *
 * Every setting can be overridden with an environment variable prefixed `TA_` (e.g. `TA_DATA_DIR`) or in a `.env`
 * file in the backend folder. Secrets (`TA_MONGO_URI`) live only there – never in git.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

export const VERSION = "0.1.0";

/** The backend folder (holds package.json, seed/, data/). */
export const BACKEND_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let loaded = false;
function loadEnvFile(): void {
  if (loaded) return;
  loaded = true;
  const file = process.env.TA_ENV_FILE ?? path.join(BACKEND_ROOT, ".env");
  if (fs.existsSync(file)) dotenv.config({ path: file, quiet: true });
}

function str(name: string, def: string): string {
  const v = process.env[`TA_${name}`];
  return v === undefined || v === "" ? def : v;
}

function num(name: string, def: number): number {
  const v = process.env[`TA_${name}`];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`TA_${name} must be a number`);
  return n;
}

function optPath(name: string): string | null {
  const v = process.env[`TA_${name}`];
  return v ? path.resolve(v) : null;
}

export interface Settings {
  /** MongoDB holds all application data; map rasters stay files. */
  mongoUri: string;
  mongoDb: string;
  /** The desktop program binds 127.0.0.1 only; a server deployment sets TA_HOST=0.0.0.0. */
  host: string;
  port: number;
  /** Browser origins allowed to call the API from another host, comma separated. */
  corsOrigins: string[];
  /** Name of the Excel row that defines the simulation boundary (configurable). */
  defaultBoundaryName: string;
  /** Metric buffer added around the simulation area for terrain coverage only. */
  coverageBufferM: number;
  maxVerticesPerGeometry: number;
  maxLinePointsPerLine: number;
  lineSnapToleranceM: number;
  linePointOnLineToleranceM: number;
  maxUploadBytes: number;
  maxVideoBytes: number;
  dataDir: string;
  /** Built frontend served by this server (optional; the frontend folder can also be served separately). */
  webDistDir: string | null;
  /** Seed folder with the fixed simulation area (area.json + its dataset folder). */
  seedDir: string;
}

let cached: Settings | null = null;

export function getSettings(): Settings {
  if (cached) return cached;
  loadEnvFile();
  const dataDir = optPath("DATA_DIR") ?? path.join(BACKEND_ROOT, "data");
  cached = {
    mongoUri: str("MONGO_URI", ""),
    mongoDb: str("MONGO_DB", "terrain_analysis"),
    host: str("HOST", "127.0.0.1"),
    port: num("PORT", Number(process.env.PORT) || 8765),
    corsOrigins: str("CORS_ORIGINS", "")
      .split(",")
      .map((o) => o.trim().replace(/\/$/, ""))
      .filter(Boolean),
    defaultBoundaryName: str("DEFAULT_BOUNDARY_NAME", "תיחום גדול לדוגמא"),
    coverageBufferM: num("COVERAGE_BUFFER_M", 2000),
    maxVerticesPerGeometry: num("MAX_VERTICES_PER_GEOMETRY", 200_000),
    maxLinePointsPerLine: num("MAX_LINE_POINTS_PER_LINE", 1000),
    lineSnapToleranceM: num("LINE_POINT_SNAP_TOLERANCE_M", 25),
    linePointOnLineToleranceM: num("LINE_POINT_ON_LINE_TOLERANCE_M", 0.01),
    maxUploadBytes: num("MAX_UPLOAD_BYTES", 50 * 1024 * 1024),
    maxVideoBytes: num("MAX_VIDEO_BYTES", 2 * 1024 * 1024 * 1024),
    dataDir,
    webDistDir: optPath("WEB_DIST_DIR"),
    seedDir: optPath("SEED_DIR") ?? path.join(BACKEND_ROOT, "seed"),
  };
  return cached;
}

/** Tests: forget the cached settings after changing process.env. */
export function resetSettings(): void {
  cached = null;
}

export const dirs = {
  backups: () => path.join(getSettings().dataDir, "backups"),
  media: () => path.join(getSettings().dataDir, "media"),
  logs: () => path.join(getSettings().dataDir, "logs"),
  imports: () => path.join(getSettings().dataDir, "imports"),
  datasets: () => path.join(getSettings().dataDir, "datasets"),
  tiles: () => path.join(getSettings().dataDir, "tiles"),
  terrain: () => path.join(getSettings().dataDir, "terrain"),
};
