/** Start-up: data folders, database (indexes + schema conversions), the fixed simulation area. */
import fs from "node:fs";
import path from "node:path";
import { getSettings } from "./config.js";
import { connect } from "./db/mongo.js";
import { upgradeDatabase } from "./db/migrate.js";
import { ensureFixedArea } from "./services/fixedArea.js";

export async function startup(): Promise<void> {
  const s = getSettings();
  for (const sub of ["imports", "datasets", "terrain", "tiles", "backups", "logs", "media"]) {
    fs.mkdirSync(path.join(s.dataDir, sub), { recursive: true });
  }
  await connect();
  await upgradeDatabase();
  await ensureFixedArea();
}
