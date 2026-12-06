/**
 * Prepares the two project folders for the closed network (Windows server with Node.js and MongoDB):
 *
 *   npm run prepare-offline                     (on the development computer, from TerrainAnalysis-backend)
 *   npm run prepare-offline -- --bundle-runtime (a server WITHOUT Node.js / MongoDB: bundles both)
 *
 * 1. builds the backend (dist\) and the frontend (..\TerrainAnalysis-frontend\dist\)
 * 2. only with --bundle-runtime:
 *    runtime\node\node.exe          ← the Node.js running this script (Windows x64)
 *    runtime\mongodb\mongod.exe     ← the MongoDB server binary already cached by the tests
 *    + the Visual C++ runtime DLLs it needs (app-local, so the server needs no Visual C++ installation)
 * 3. checks that everything start.cmd needs is present (packages, the map, the built site)
 *
 * Nothing is downloaded. Afterwards copy BOTH folders as they are (not a git clone: packages, binaries and the map
 * are not in git) and run start.cmd on the server – see INSTALL-he.md.
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { BACKEND_ROOT } from "../src/config.js";

const root = BACKEND_ROOT;
const frontend = path.resolve(root, "..", "TerrainAnalysis-frontend");
const runtime = path.join(root, "runtime");

function step(msg: string): void {
  console.log(`== ${msg}`);
}

function die(msg: string): never {
  console.error(`\nERROR: ${msg}`);
  process.exit(1);
}

function run(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: "inherit" });
}

if (process.platform !== "win32" || process.arch !== "x64") die("run this on Windows x64 (the server's platform)");
if (!fs.existsSync(path.join(frontend, "package.json"))) die(`frontend folder not found: ${frontend}`);
if (!fs.existsSync(path.join(frontend, "node_modules"))) die(`run "npm install" in ${frontend} first`);

step("Building the backend");
fs.rmSync(path.join(root, "dist"), { recursive: true, force: true });
run("npm run build", root);

step("Building the frontend");
run("npm run build", frontend);

// The target network has Node.js and MongoDB: by default nothing is bundled (start.cmd uses the server's Node.js,
// the launcher its MongoDB). --bundle-runtime adds both, for a server that has neither.
const bundle = process.argv.includes("--bundle-runtime");
if (!bundle) {
  fs.rmSync(runtime, { recursive: true, force: true });
  console.log("== Runtime: not bundled - the server's Node.js (20+) and MongoDB are used (--bundle-runtime to include them)");
} else bundleRuntime();

function bundleRuntime(): void {
step("Node.js runtime");
const nodeDir = path.join(runtime, "node");
fs.mkdirSync(nodeDir, { recursive: true });
fs.copyFileSync(process.execPath, path.join(nodeDir, "node.exe"));
console.log(`   node.exe ${process.version}`);

step("MongoDB server");
const cache = path.join(root, "node_modules", ".cache", "mongodb-memory-server");
const binaries = fs.existsSync(cache) ? fs.readdirSync(cache).filter((f) => /^mongod-x64-win32-[\d.]+\.exe$/.test(f)).sort() : [];
const binary = binaries.pop();
if (!binary) die(`no MongoDB binary in ${cache} – run "npm test" once (it fetches it)`);
const mongoDir = path.join(runtime, "mongodb");
fs.rmSync(mongoDir, { recursive: true, force: true });
fs.mkdirSync(mongoDir, { recursive: true });
fs.copyFileSync(path.join(cache, binary), path.join(mongoDir, "mongod.exe"));
console.log(`   mongod.exe ${binary.replace(/^mongod-x64-win32-|\.exe$/g, "")}`);
// Visual C++ runtime, app-local next to mongod.exe (the UCRT "api-ms-win-crt-*" part is in Windows itself)
const sys32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
for (const dll of ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"]) {
  const src = path.join(sys32, dll);
  if (!fs.existsSync(src)) die(`${src} is missing – install the Visual C++ 2015-2022 x64 runtime on this computer`);
  fs.copyFileSync(src, path.join(mongoDir, dll));
}
fs.writeFileSync(
  path.join(runtime, "README.txt"),
  [
    "Runtime bundled for the closed network (copied by scripts/prepareOffline.ts, not in git).",
    `node\\node.exe      Node.js ${process.version} (MIT licence, https://nodejs.org)`,
    `mongodb\\mongod.exe  MongoDB Community Server ${binary.replace(/^mongod-x64-win32-|\.exe$/g, "")} (SSPL licence)`,
    "mongodb\\*.dll      Microsoft Visual C++ 2015-2022 runtime (redistributable, app-local)",
    "",
  ].join("\r\n"),
);
}

step("Checking");
const need: [string, string][] = [
  [path.join(root, "dist", "offline.js"), "backend build"],
  [path.join(root, "node_modules", "express", "package.json"), "backend packages (npm install)"],
  [path.join(frontend, "dist", "index.html"), "frontend build"],
  [path.join(root, "seed", "area.json"), "fixed area"],
];
const spec = JSON.parse(fs.readFileSync(path.join(root, "seed", "area.json"), "utf-8"));
if (spec.dataset_id) {
  const manifest = path.join(root, "seed", "datasets", spec.dataset_id, "dataset.json");
  need.push([manifest, "map manifest"]);
  const m = JSON.parse(fs.readFileSync(manifest, "utf-8"));
  for (const f of [m.elevation, m.imagery].filter(Boolean)) {
    need.push([path.join(root, "seed", "datasets", spec.dataset_id, f), "map raster (rebuild with tools/datasets)"]);
  }
}
let ok = true;
for (const [p, what] of need) {
  const there = fs.existsSync(p);
  ok &&= there;
  console.log(`   ${there ? "ok     " : "MISSING"} ${what}: ${path.relative(path.dirname(root), p)}`);
}
if (!ok) die("the folders are not complete");

const size = (dir: string): number =>
  fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
    const p = path.join(dir, e.name);
    return n + (e.isDirectory() ? size(p) : fs.statSync(p).size);
  }, 0);
const gb = (n: number) => (n / 1024 ** 3).toFixed(2);
console.log(`\nReady. Copy both folders as they are (without the data\\ folder):`);
console.log(`   ${root}  (~${gb(size(root) - (fs.existsSync(path.join(root, "data")) ? size(path.join(root, "data")) : 0))} GB)`);
console.log(`   ${frontend}`);
console.log("On the server: double-click TerrainAnalysis-backend\\start.cmd  (guide: INSTALL-he.md)");
