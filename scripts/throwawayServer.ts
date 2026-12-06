/**
 * A throw-away backend on an in-memory MongoDB and a temporary data folder – never the database from .env.
 *
 *   npx tsx scripts/throwawayServer.ts preview   UI checks by hand (port TA_PORT, default 8797); no fixed area –
 *                                               load the DEMO area from the start screen (POST /api/v1/demo/setup)
 *   npx tsx scripts/throwawayServer.ts e2e       Playwright (port 8799): also writes the SYNTHETIC fixture workbook
 *                                               the E2E test uploads to .e2e/fixture.xlsx; serves TA_WEB_DIST_DIR
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MongoMemoryServer } from "mongodb-memory-server";
import { BACKEND_ROOT } from "../src/config.js";

const mode = process.argv[2] === "e2e" ? "e2e" : "preview";
const data = mode === "e2e" ? path.join(BACKEND_ROOT, ".e2e", "data") : path.join(os.tmpdir(), "terrain-preview-data");
fs.rmSync(data, { recursive: true, force: true });
fs.mkdirSync(data, { recursive: true });

// the binary cached in this folder (node_modules/.cache) – whatever the working directory, never a new download
const mongo = await MongoMemoryServer.create({
  binary: { downloadDir: path.join(BACKEND_ROOT, "node_modules", ".cache", "mongodb-memory-server") },
});
process.env.TA_MONGO_URI = mongo.getUri();
process.env.TA_MONGO_DB = mode;
process.env.TA_DATA_DIR = data;
// starts without the fixed area, unless TA_WITH_SEED=1 (then: the real seed of this folder)
process.env.TA_SEED_DIR = (process.env.TA_WITH_SEED === "1" || process.argv[3] === "--seed") ? path.join(BACKEND_ROOT, "seed") : path.join(data, "no-seed");
process.env.TA_ENV_FILE = path.join(data, "none.env");
process.env.TA_PORT ??= mode === "e2e" ? "8799" : "8797";

if (mode === "e2e") {
  const { buildFixtureWorkbook } = await import("../src/services/imports/fixtures.js");
  await buildFixtureWorkbook(path.join(BACKEND_ROOT, ".e2e", "fixture.xlsx"));
}

const { startup } = await import("../src/startup.js");
const { createApp } = await import("../src/app.js");
const { getSettings } = await import("../src/config.js");
await startup();
const s = getSettings();
const server = createApp().listen(s.port, s.host, () => console.log(`throw-away ${mode} server on http://${s.host}:${s.port}`));
const stop = () => server.close(() => void mongo.stop().then(() => process.exit(0)));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
