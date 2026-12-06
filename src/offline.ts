/**
 * Closed-network launcher (Windows): the site from the two project folders.
 *
 *   start.cmd  →  node dist\offline.js   (the server's Node.js, or a bundled runtime\node\node.exe)
 *
 * - Database, in this order:
 *   1. `TA_MONGO_URI` in offline-settings.env – the network's existing MongoDB (any host / user / replica set);
 *   2. a bundled `runtime\mongodb\mongod.exe` (prepare-offline --bundle-runtime, for a server without MongoDB):
 *      started here, data in `data\mongodb`, 127.0.0.1 only, as a one-node replica set;
 *   3. otherwise the MongoDB service on this computer: mongodb://127.0.0.1:27017.
 * - The site: the API and the built frontend (`..\TerrainAnalysis-frontend\dist`) on one address,
 *   http://<server>:8080 by default, for every computer in the network.
 * - Settings: `offline-settings.env` next to start.cmd (optional; see offline-settings.example.env). The development
 *   `.env` is never read here, so this launcher can never reach a database outside the network by accident.
 *
 * Console messages are in English: the Windows console shows Hebrew reversed. The Hebrew guide is INSTALL-he.md.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { MongoClient } from "mongodb";
import { BACKEND_ROOT, VERSION } from "./config.js";

const ROOT = BACKEND_ROOT;
const settingsFile = path.join(ROOT, "offline-settings.env");
const fileSettings = fs.existsSync(settingsFile) ? dotenv.parse(fs.readFileSync(settingsFile)) : {};
const setting = (name: string, def: string): string => process.env[name] || fileSettings[name] || def;

const dataDir = path.resolve(ROOT, setting("TA_DATA_DIR", "data"));
const mongoPort = Number(setting("TA_MONGO_PORT", "27018"));
const mongod = path.join(ROOT, "runtime", "mongodb", "mongod.exe");
const mongoData = path.join(dataDir, "mongodb");
const logsDir = path.join(dataDir, "logs");
const webDist = path.resolve(ROOT, setting("TA_WEB_DIST_DIR", path.join("..", "TerrainAnalysis-frontend", "dist")));
const localUri = `mongodb://127.0.0.1:${mongoPort}/?directConnection=true`;

/** True when this launcher runs the bundled mongod (it then also stops it); never for the network's MongoDB. */
let managedMongo = false;

const say = (msg: string): void => console.log(msg);

function fail(msg: string): never {
  console.error(`\nERROR: ${msg}\n`);
  process.exit(1);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True when a mongod with OUR data folder already answers on our port (left running by an earlier session). */
async function existingMongod(): Promise<boolean> {
  const c = new MongoClient(localUri, { serverSelectionTimeoutMS: 1500 });
  try {
    await c.connect();
    const opts = await c.db("admin").command({ getCmdLineOpts: 1 });
    const dbPath = opts?.parsed?.storage?.dbPath;
    if (!dbPath || path.resolve(dbPath).toLowerCase() !== mongoData.toLowerCase()) {
      fail(`port ${mongoPort} is used by another MongoDB. Set another TA_MONGO_PORT in offline-settings.env`);
    }
    return true;
  } catch (e) {
    if ((e as Error).name === "MongoServerSelectionError") return false;
    throw e;
  } finally {
    await c.close();
  }
}

function tail(file: string, lines = 15): string {
  try {
    return fs.readFileSync(file, "utf-8").trim().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

async function startMongod(): Promise<ChildProcess | null> {
  managedMongo = true;
  if (!fs.existsSync(mongod)) fail(`missing ${mongod} - this folder was not prepared for the closed network (npm run prepare-offline)`);
  fs.mkdirSync(mongoData, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  if (await existingMongod()) {
    say("The database is already running (left from an earlier start) - using it");
    return null;
  }
  const logFile = path.join(logsDir, "mongod.log");
  const child = spawn(
    mongod,
    ["--dbpath", mongoData, "--port", String(mongoPort), "--bind_ip", "127.0.0.1", "--replSet", "rs0",
      "--logpath", logFile, "--logappend"],
    { cwd: path.dirname(mongod), stdio: "ignore", windowsHide: true },
  );
  let exited: number | null = null;
  child.on("exit", (code) => (exited = code ?? -1));
  // wait until it answers, then make it a one-member replica set (first start only)
  const c = new MongoClient(localUri, { serverSelectionTimeoutMS: 2000 });
  for (let i = 0; ; i++) {
    if (exited !== null) fail(`MongoDB did not start (exit code ${exited}).\n${tail(logFile)}`);
    try {
      await c.connect();
      break;
    } catch {
      if (i > 60) fail(`MongoDB does not answer after a minute.\n${tail(logFile)}`);
      await sleep(1000);
    }
  }
  try {
    await c.db("admin").command({ replSetGetStatus: 1 });
  } catch (e) {
    if ((e as { code?: number }).code !== 94) throw e; // 94 = NotYetInitialized
    say("First start: preparing the database");
    await c.db("admin").command({ replSetInitiate: { _id: "rs0", members: [{ _id: 0, host: `127.0.0.1:${mongoPort}` }] } });
  }
  for (let i = 0; ; i++) {
    const hello = await c.db("admin").command({ hello: 1 });
    if (hello.isWritablePrimary) break;
    if (i > 60) fail("the database is not ready after a minute");
    await sleep(1000);
  }
  await c.close();
  return child;
}

async function stopMongod(child: ChildProcess | null): Promise<void> {
  if (!managedMongo) return;
  const c = new MongoClient(localUri, { serverSelectionTimeoutMS: 3000 });
  try {
    await c.connect();
    await c.db("admin").command({ shutdown: 1 });
  } catch {
    /* the shutdown command closes the connection – expected */
  } finally {
    await c.close().catch(() => undefined);
  }
  if (child && child.exitCode === null) {
    for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(500);
    if (child.exitCode === null) child.kill();
  }
}

/** The network's MongoDB: answers, and which kind (the address itself is never printed – it may hold a password). */
async function checkMongo(uri: string, configured: boolean): Promise<void> {
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
  try {
    await c.connect();
    const hello = await c.db("admin").command({ hello: 1 });
    const kind = hello.setName ? `replica set "${hello.setName}" - changes are saved in transactions` : "standalone server";
    say(`Database: ${configured ? "TA_MONGO_URI from offline-settings.env" : "the MongoDB service on this computer (127.0.0.1:27017)"} - ${kind}`);
  } catch (e) {
    const where = configured
      ? "the MongoDB in TA_MONGO_URI (offline-settings.env)"
      : "a MongoDB service on this computer (127.0.0.1:27017). Start the MongoDB service, or set TA_MONGO_URI in offline-settings.env";
    fail(`cannot connect to ${where}.
${(e as Error).message}`);
  } finally {
    await c.close().catch(() => undefined);
  }
}

function addresses(port: number): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) out.push(`http://${a.address}:${port}`);
  }
  return out;
}

async function main(): Promise<void> {
  say(`Terrain Analysis ${VERSION} - closed network`);
  if (!fs.existsSync(path.join(webDist, "index.html"))) {
    fail(`the built site was not found: ${webDist}\nThe folders TerrainAnalysis-backend and TerrainAnalysis-frontend must be side by side.`);
  }
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) fail(`Node.js ${process.version} is too old - version 20 or newer is needed (tested with 22 and 24)`);

  const externalUri = setting("TA_MONGO_URI", "");
  let child: ChildProcess | null = null;
  let mongoUri: string;
  if (externalUri || !fs.existsSync(mongod)) {
    mongoUri = externalUri || "mongodb://127.0.0.1:27017";
    await checkMongo(mongoUri, Boolean(externalUri));
  } else {
    child = await startMongod();
    mongoUri = `mongodb://127.0.0.1:${mongoPort}/?replicaSet=rs0`;
  }

  // the server's settings: only what this launcher decides (never the development .env)
  process.env.TA_ENV_FILE = settingsFile;
  process.env.TA_MONGO_URI = mongoUri;
  process.env.TA_MONGO_DB = setting("TA_MONGO_DB", "terrain_analysis");
  process.env.TA_DATA_DIR = dataDir;
  process.env.TA_WEB_DIST_DIR = webDist;
  process.env.TA_HOST = setting("TA_HOST", "0.0.0.0");
  process.env.TA_PORT = setting("TA_PORT", "8080");
  process.env.TA_LOG_FILE = path.join(logsDir, "server.log");
  for (const [k, v] of Object.entries(fileSettings)) if (k.startsWith("TA_") && !process.env[k]) process.env[k] = v;

  const { serve, shutdown } = await import("./server.js");
  let server: Awaited<ReturnType<typeof serve>>;
  try {
    server = await serve();
  } catch (e) {
    await stopMongod(child);
    if ((e as { code?: string }).code === "EADDRINUSE") {
      fail(`port ${process.env.TA_PORT} is in use. Set another TA_PORT in offline-settings.env`);
    }
    throw e;
  }
  const port = Number(process.env.TA_PORT);
  say("\nRunning. Open one of these addresses in Chrome / Edge on any computer in the network:");
  for (const a of addresses(port)) say(`   ${a}`);
  say(`   (on this computer: http://localhost:${port})`);
  say(`Logs: ${logsDir}`);
  say("\nTo stop: press Ctrl+C in this window (the database is closed properly).\n");

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    say("Stopping...");
    await shutdown(server).catch(() => undefined);
    await stopMongod(child);
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  process.on("SIGHUP", () => void stop()); // the console window was closed
  child?.on("exit", (code) => {
    if (!stopping) {
      console.error(`\nThe database stopped unexpectedly (exit code ${code}). See ${path.join(logsDir, "mongod.log")}`);
      void shutdown(server).finally(() => process.exit(1));
    }
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
