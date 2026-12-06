/** Entry point: `npm start` (built) / `npm run dev`. Binds 127.0.0.1 unless TA_HOST says otherwise. */
import type { Server } from "node:http";
import { createApp } from "./app.js";
import { getSettings, VERSION } from "./config.js";
import { disconnect } from "./db/mongo.js";
import { log } from "./log.js";
import { closeAllHandles } from "./services/datasets/registry.js";
import { startup } from "./startup.js";
/** Prepares the database and starts listening; resolves once the port is open. */
export async function serve(): Promise<Server> {
  const s = getSettings();
  await startup();
  return new Promise((resolve, reject) => {
    const server = createApp().listen(s.port, s.host, () => {
      log.info(`terrain-analysis ${VERSION} listening on http://${s.host}:${s.port}`);
      resolve(server);
    });
    server.on("error", reject);
  });
}

/** Stops accepting requests, closes the rasters and the database connection. */
export async function shutdown(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
  await closeAllHandles();
  await disconnect();
}

const isMain = process.argv[1] && /[\\/]server\.(js|ts)$/.test(process.argv[1]);
if (isMain) {
  serve()
    .then((server) => {
      const stop = () => void shutdown(server).then(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    })
    .catch((err) => {
      log.error("start-up failed", { exc: err instanceof Error ? err.stack : String(err) });
      process.exit(1);
    });
}
