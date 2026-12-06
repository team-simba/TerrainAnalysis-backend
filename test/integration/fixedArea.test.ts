/** The fixed simulation area (seed/area.json): present and active on every start-up and after any restore. (test_fixed_area.py) */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, expect, test } from "vitest";
import { dirs, resetSettings } from "../../src/config.js";
import { rawCol } from "../../src/db/mongo.js";
import { DEMO_DATASET_ID, generateDemoDataset } from "../../src/services/datasets/registry.js";
import { type Client, fixtureXlsx, freshEnv, makeClient, startApp } from "../helpers.js";

const H = "X-Admin-Token";
const AREA_ID = "fixedtestarea0000000000000000001";
const DS_ID = "fixed-test-terrain";

let dataDir: string;
let seed: string;

/** A seed folder with an area and a (synthetic, DEMO-labelled) dataset that covers it. */
async function seeded(): Promise<string> {
dataDir = await freshEnv();
const base = path.dirname(dataDir);
seed = path.join(base, "seed");
fs.mkdirSync(path.join(seed, "datasets"), { recursive: true });
const folder = generateDemoDataset([0.0, 0.0, 0.1, 0.1]);
const mf = path.join(folder, "dataset.json");
const manifest = JSON.parse(fs.readFileSync(mf, "utf-8"));
manifest.id = DS_ID; // its own id: /demo/setup regenerates the shared demo dataset
fs.writeFileSync(mf, JSON.stringify(manifest), "utf-8");
fs.renameSync(folder, path.join(seed, "datasets", DS_ID));
expect(fs.existsSync(path.join(dirs.datasets(), DEMO_DATASET_ID))).toBe(false);
fs.writeFileSync(path.join(seed, "area.json"), JSON.stringify({
  area_id: AREA_ID,
  name: "[DEMO] אזור קבוע לבדיקה",
  source_crs: "EPSG:4326",
  boundary_wkt: "LINESTRING(0.03 0.03, 0.07 0.03, 0.07 0.07, 0.03 0.07, 0.03 0.03)",
  dataset_id: DS_ID,
}), "utf-8");
setSeed(seed);
return seed;
}

function setSeed(dir: string): void {
process.env.TA_SEED_DIR = dir;
resetSettings();
}

const areas = async (c: Client) => (await c.get("/api/v1/simulation-areas")).body as any[];

async function admin(c: Client, setup: boolean): Promise<void> {
const r = await c.post(`/api/v1/admin/auth/${setup ? "setup" : "login"}`, { password: "test-pass" });
c.headers[H] = r.body.token;
}

/** Run with the seed switched off (an older installation / an older backup); returns "switch it back on". */
function withoutLock(): () => void {
setSeed(path.join(dataDir, "no-seed"));
return () => setSeed(seed);
}

beforeEach(async (ctx) => {
  if (ctx.task.name !== "no seed, no fixed area") await seeded();
});

test("created on start, active, with its terrain", async () => {
  const c = await startApp();
  const list = await areas(c);
  expect(list.map((a) => a.id)).toEqual([AREA_ID]);
  const a = list[0];
  expect(a.is_fixed && a.is_active).toBe(true);
  expect(a.validation_status).toBe("VALID");
  expect(a.dataset_id).toBe(DS_ID);
  expect(a.original_geometry_type).toBe("LineString");
  expect(a.area_m2).toBeGreaterThan(0);
  // the dataset was copied from the seed into the data folder
  expect(fs.existsSync(path.join(dataDir, "datasets", DS_ID, "dataset.json"))).toBe(true);
  const feats = (await c.get(`/api/v1/simulation-areas/${AREA_ID}/features`)).body;
  expect(feats.map((f: any) => f.role)).toEqual(["simulation_boundary"]);
});

test("active again after a restart and never duplicated", async () => {
  await admin(await startApp(), true);
  const backOn = withoutLock();
  let c = await startApp();
  await admin(c, false);
  const demo = (await c.post("/api/v1/demo/setup")).body.simulation_area; // an older area, active
  expect(demo.is_active).toBe(true);
  backOn();
  c = await startApp();
  const byId = Object.fromEntries((await areas(c)).map((a) => [a.id, a]));
  expect(byId[AREA_ID].is_active).toBe(true);
  expect(byId[demo.id].is_active).toBe(false);
  expect(Object.values(byId).filter((a: any) => a.is_fixed).length).toBe(1);
});

test("no new or other area, and the fixed boundary is immutable", async () => {
  await admin(await startApp(), true);
  const backOn = withoutLock();
  let c = await startApp();
  await admin(c, false);
  const other = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  backOn();
  c = await startApp();
  await admin(c, false);
  const locked = (r: any) => r.status === 409 && r.body.error.code === "areas_locked";
  expect(locked(await c.post("/api/v1/demo/setup"))).toBe(true);
  expect(locked(await c.post(`/api/v1/simulation-areas/${other.id}/activate`))).toBe(true);
  expect((await c.post(`/api/v1/simulation-areas/${AREA_ID}/activate`)).status).toBe(200);
  // Excel import always creates an area: refused at commit
  const token = (await c.upload("/api/v1/imports/upload", await fixtureXlsx("f.xlsx"))).body.token;
  const r = await c.post("/api/v1/imports/commit", { token, source_crs: "EPSG:4326", crs_confirmed: true });
  expect(locked(r)).toBe(true);
  // the fixed area's boundary: no geometry change, no delete, no second boundary
  const b = (await c.get(`/api/v1/simulation-areas/${AREA_ID}/features`)).body.find((f: any) => f.role === "simulation_boundary");
  const wkt = "POLYGON((0.03 0.03, 0.06 0.03, 0.06 0.06, 0.03 0.06, 0.03 0.03))";
  expect(locked(await c.patch(`/api/v1/features/${b.id}`, { wkt }))).toBe(true);
  expect(locked(await c.delete(`/api/v1/features/${b.id}`))).toBe(true);
  expect(locked(await c.post("/api/v1/features", { role: "simulation_boundary", simulation_area_id: AREA_ID,
    label: "x", wkt, source_crs: "EPSG:4326" }))).toBe(true);
  // objects inside the area are still drawn and edited normally
  const p = await c.post("/api/v1/features", { role: "annotation", simulation_area_id: AREA_ID, label: "נקודה",
    wkt: "POINT(0.05 0.05)", source_crs: "EPSG:4326" });
  expect(p.status, p.text).toBe(201);
  expect((await areas(c)).filter((a) => a.is_active).map((a) => a.id)).toEqual([AREA_ID]);
});

test("cannot be deleted", async () => {
  const c = await startApp();
  await admin(c, true);
  let r = await c.delete(`/api/v1/admin/areas/${AREA_ID}`);
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("fixed_area");
  r = await c.delete(`/api/v1/admin/datasets/${DS_ID}`);
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("fixed_dataset");
  expect((await areas(c)).map((a) => a.id)).toEqual([AREA_ID]);
});

test("restore keeps it active and recreates it when missing", async () => {
  await admin(await startApp(), true);
  const backOn = withoutLock();
  let c = await startApp();
  await admin(c, false);
  await c.post("/api/v1/demo/setup"); // another area becomes active
  const b = (await c.post("/api/v1/admin/backups", {})).body;
  backOn();
  c = await startApp();
  await admin(c, false);
  const r = await c.post(`/api/v1/admin/backups/${b.name}/restore`);
  expect(r.status).toBe(200);
  expect((await areas(c)).find((a) => a.id === AREA_ID).is_active).toBe(true);

  // a database without the area (e.g. an old backup): it is recreated on the next start
  await rawCol("geo_features").deleteMany({ simulation_area_id: AREA_ID });
  await rawCol("simulation_areas").deleteMany({ _id: AREA_ID });
  c = await startApp();
  const a = (await areas(c)).find((x) => x.id === AREA_ID);
  expect(a.is_active).toBe(true);
  expect(a.dataset_id).toBe(DS_ID);
});

test("an invalid seed boundary is not repaired", async () => {
  const f = path.join(seed, "area.json");
  const spec = JSON.parse(fs.readFileSync(f, "utf-8"));
  spec.boundary_wkt = "LINESTRING(0.03 0.03, 0.07 0.03, 0.07 0.07)"; // not closed
  fs.writeFileSync(f, JSON.stringify(spec), "utf-8");
  const c = await startApp();
  expect((await c.get("/api/v1/health")).status).toBe(200);
  expect(await areas(c)).toEqual([]);
});

test("no seed, no fixed area", async () => {
  const client = await makeClient();
  expect(await areas(client)).toEqual([]);
});

test("a lost boundary is restored on start and objects reclassified", async () => {
  // A boundary lost before the area was locked comes back from the seed; objects stop reading "ללא תיחום".
  let c = await startApp();
  const r = await c.post("/api/v1/features", { wkt: "POINT(0.05 0.05)", source_crs: "EPSG:4326", label: "נקודה",
    role: "annotation", simulation_area_id: AREA_ID });
  expect([200, 201], r.text).toContain(r.status);
  expect(r.body.containment).toBe("INSIDE");
  await rawCol("geo_features").deleteMany({ role: "simulation_boundary" });
  await rawCol("geo_features").updateMany({}, { $set: { containment: "UNKNOWN" } });
  c = await startApp();
  const feats = (await c.get(`/api/v1/simulation-areas/${AREA_ID}/features`)).body;
  expect(feats.map((f: any) => f.role).sort()).toEqual(["annotation", "simulation_boundary"]);
  expect(feats.find((f: any) => f.role === "annotation").containment).toBe("INSIDE");
});

test("newer seed data replaces the installed copy", async () => {
  // A program update that ships the area's data re-packed (new version) replaces the copy in the data folder.
  let c = await startApp();
  const old = (await areas(c))[0].dataset_version;
  const mPath = path.join(seed, "datasets", DS_ID, "dataset.json");
  const m = JSON.parse(fs.readFileSync(mPath, "utf-8"));
  m.version = `${m.version}+cog1`;
  fs.writeFileSync(mPath, JSON.stringify(m), "utf-8");
  const stale = path.join(dataDir, "tiles", DS_ID, "old", "x.bin");
  fs.mkdirSync(path.dirname(stale), { recursive: true });
  fs.writeFileSync(stale, "x");
  c = await startApp();
  const a = (await areas(c))[0];
  expect(a.dataset_version).toBe(`${old}+cog1`);
  expect(a.dataset_version).not.toBe(old);
  expect((await c.get(`/api/v1/datasets/${DS_ID}`)).body.version).toBe(a.dataset_version);
  const installed = JSON.parse(fs.readFileSync(path.join(dataDir, "datasets", DS_ID, "dataset.json"), "utf-8"));
  expect(installed.version).toBe(`${old}+cog1`);
  expect(fs.existsSync(stale)).toBe(false);
});

test("a new seed boundary replaces the installed one", async () => {
  // The program may ship the fixed area larger: the installed boundary follows; objects keep their coordinates.
  let c = await startApp();
  await admin(c, true);
  const p = (await c.post("/api/v1/features", { wkt: "POINT(0.08 0.05)", source_crs: "EPSG:4326", label: "מחוץ",
    role: "annotation", simulation_area_id: AREA_ID })).body;
  expect(p.containment).toBe("OUTSIDE");
  const f = path.join(seed, "area.json");
  const spec = JSON.parse(fs.readFileSync(f, "utf-8"));
  spec.boundary_wkt = "LINESTRING(0.02 0.02, 0.09 0.02, 0.09 0.08, 0.02 0.08, 0.02 0.02)";
  fs.writeFileSync(f, JSON.stringify(spec), "utf-8");
  c = await startApp();
  const a = (await areas(c))[0];
  expect(a.bbox).toEqual([0.02, 0.02, 0.09, 0.08]);
  const feats = Object.fromEntries((await c.get(`/api/v1/simulation-areas/${AREA_ID}/features`)).body.map((x: any) => [x.id, x]));
  expect(feats[p.id].containment).toBe("INSIDE");
  expect(feats[p.id].geometry_wkt).toBe(p.geometry_wkt);
  expect(Object.values(feats).filter((x: any) => x.role === "simulation_boundary").length).toBe(1);
});
