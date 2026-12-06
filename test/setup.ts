/**
 * Every test file gets its own database and data folder; the fixed area is off (empty seed folder) unless a test
 * points TA_SEED_DIR elsewhere.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, inject } from "vitest";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "ta-test-"));
const seed = path.join(base, "seed");
fs.mkdirSync(seed, { recursive: true });
process.env.TA_MONGO_URI = inject("mongoUri");
process.env.TA_MONGO_DB = `t_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
process.env.TA_DATA_DIR = path.join(base, "data");
process.env.TA_SEED_DIR = seed;
process.env.TA_LOG_SILENT = "1";
process.env.TA_ENV_FILE = path.join(base, "none.env");

afterAll(async () => {
  const { db, disconnect } = await import("../src/db/mongo.js");
  try {
    await db().dropDatabase();
  } catch {
    /* not connected */
  }
  await disconnect();
  fs.rmSync(base, { recursive: true, force: true });
});
