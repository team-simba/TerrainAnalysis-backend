/**
 * Measurement tests against a raster with an analytically known surface (test_measure_and_demo.py).
 *
 * The test DEM is the plane  z = 100 + 1000 * (lon - 0.01)  (metres), stored at pixel centres. Bilinear
 * interpolation of a plane is exact, so expected values are computed independently of the code under test.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PNG } from "pngjs";
import request from "supertest";
import { expect, test } from "vitest";
import { dirs, resetSettings } from "../../src/config.js";
import { fromGeoJson, polygon, readWkt } from "../../src/services/geometry/core.js";
import { approx, geodDist } from "../approx.js";
import { type Client, fixtureXlsx, freshEnv, importOpts, makeClient, uploadXlsx } from "../helpers.js";
import { makePlaneDataset, plane } from "../plane.js";

const binary = (t: request.Test) =>
  t.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });

const f32 = (b: Buffer) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

async function areaWithPlane(): Promise<[Client, string]> {
  const client = await makeClient();
  makePlaneDataset(dirs.datasets());
  const up = await uploadXlsx(client, await fixtureXlsx("f.xlsx"));
  const c = (await client.post("/api/v1/imports/commit", importOpts(up.token))).body;
  const scan = (await client.post("/api/v1/datasets/scan")).body;
  expect(scan.errors, JSON.stringify(scan)).toEqual([]);
  expect(scan.assigned[0].dataset_id).toBe("plane-test");
  return [client, c.simulation_area.id];
}

test("elevation sampling", async () => {
  const [client] = await areaWithPlane();
  const r = await client.post("/api/v1/measure/elevation", { point: { lon: 0.0337, lat: 0.03 } });
  expect(r.status, r.text).toBe(200);
  const m = r.body;
  approx(m.value, plane(0.0337), { abs: 1e-6 });
  expect(m.dataset_id).toBe("plane-test");
  expect(m.dataset_version).toBe("7");
  expect(m.quality_status).toBe("UNVERIFIED");
  expect(m.crs_context.vertical_datum).toBe("TEST");
  expect(m.uncertainty).toEqual({ vertical_rmse_m: 0.5 });
});

test("elevation nodata and outside", async () => {
  const [client] = await areaWithPlane();
  let r = await client.post("/api/v1/measure/elevation", { point: { lon: -0.049, lat: 0.119 } });
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("nodata");
  r = await client.post("/api/v1/measure/elevation", { point: { lon: 1.0, lat: 1.0 } });
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("outside_coverage");
});

test("slope", async () => {
  const [client] = await areaWithPlane();
  const a = { lon: 0.02, lat: 0.03 };
  const b = { lon: 0.03, lat: 0.03 };
  const m = (await client.post("/api/v1/measure/slope", { a, b })).body;
  const d = m.details;
  const hd = geodDist(0.02, 0.03, 0.03, 0.03);
  const dh = plane(0.03) - plane(0.02);
  approx(d.elevation_difference_m, dh, { abs: 1e-6 });
  approx(d.horizontal_distance_m, hd, { abs: 1e-6 });
  approx(d.slope_percent, (dh / hd) * 100, { abs: 1e-9 });
  approx(d.slope_degrees, (Math.atan2(dh, hd) * 180) / Math.PI, { abs: 1e-9 });
  expect(d.direction).toBe("UPHILL");
  const m2 = (await client.post("/api/v1/measure/slope", { a: b, b: a })).body;
  expect(m2.details.direction).toBe("DOWNHILL");
});

test("distances", async () => {
  const [client] = await areaWithPlane();
  const pts = [{ lon: 0.02, lat: 0.03 }, { lon: 0.03, lat: 0.03 }];
  const h = (await client.post("/api/v1/measure/distance", { points: pts, mode: "horizontal" })).body;
  const s3 = (await client.post("/api/v1/measure/distance", { points: pts, mode: "straight_3d" })).body;
  const sf = (await client.post("/api/v1/measure/distance", { points: pts, mode: "surface" })).body;
  const dh = 10.0;
  // ECEF chord: the horizontal arc is lifted to the mean height above the ellipsoid
  // (equatorial radius a=6378137 m at lat 0.03°), which adds ~h/a relative length.
  const lifted = h.value * (1 + 115.0 / 6378137.0);
  approx(s3.value, Math.hypot(lifted, dh), { rel: 1e-6 });
  approx(sf.value, Math.hypot(h.value, dh), { rel: 1e-6 }); // planar surface
  expect(sf.value).toBeGreaterThanOrEqual(h.value);
});

test("measure without dataset reports missing", async () => {
  const client = await makeClient();
  const up = await uploadXlsx(client, await fixtureXlsx("f.xlsx"));
  await client.post("/api/v1/imports/commit", importOpts(up.token));
  let r = await client.post("/api/v1/measure/elevation", { point: { lon: 0.03, lat: 0.03 } });
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("no_elevation_dataset");
  // horizontal geodesic distance needs no elevation dataset
  r = await client.post("/api/v1/measure/distance", { points: [{ lon: 0, lat: 0 }, { lon: 1, lat: 0 }] });
  expect(r.status).toBe(200);
  expect(r.body.quality_status).toBe("NO_DATASET");
});

test("VERIFIED requires evidence", async () => {
  const client = await makeClient();
  makePlaneDataset(dirs.datasets(), "VERIFIED");
  const scan = (await client.post("/api/v1/datasets/scan")).body;
  expect(scan.errors[0].code).toBe("verified_without_evidence");
});

test("demo setup and tiles", async () => {
  const client = await makeClient();
  const r = await client.post("/api/v1/demo/setup");
  expect(r.status, r.text).toBe(200);
  const c = r.body;
  const area = c.simulation_area;
  expect(area.is_demo).toBe(true);
  expect(area.name.startsWith("[DEMO]")).toBe(true);
  const ds = (await client.get(`/api/v1/datasets/${c.dataset_assigned}`)).body;
  expect(ds.status).toBe("DEMO");
  expect(ds.imagery_kind).toBe("demo_hillshade");

  // tile covering the fixture at level 12 (geographic scheme)
  const z = 12;
  const size = 180 / 2 ** z;
  const x = Math.trunc((0.04 + 180) / size);
  const y = Math.trunc((90 - 0.035) / size);
  const t = await binary(client.get(`/api/v1/datasets/${ds.id}/terrain/${z}/${x}/${y}?size=33`));
  expect(t.status).toBe(200);
  expect(t.body.length).toBe(33 * 33 * 4);
  expect(Math.max(...f32(t.body))).toBeGreaterThan(100);
  const img = await binary(client.get(`/api/v1/datasets/${ds.id}/imagery/${z}/${x}/${y}.png`));
  expect(img.status).toBe(200);
  expect(img.body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const far = await binary(client.get(`/api/v1/datasets/${ds.id}/imagery/${z}/0/0.png`));
  expect(far.status).toBe(200);
  expect(far.body.subarray(0, 4)).toEqual(img.body.subarray(0, 4)); // PNG signature; transparent, never stretched
  const png = PNG.sync.read(far.body);
  let maxAlpha = 0;
  for (let i = 3; i < png.data.length; i += 4) maxAlpha = Math.max(maxAlpha, png.data[i]);
  expect(maxAlpha).toBe(0); // fully transparent
  const zero = f32((await binary(client.get(`/api/v1/datasets/${ds.id}/terrain/0/0/0?size=9`))).body);
  expect(zero.length).toBe(81);
  expect((await client.get(`/api/v1/datasets/${ds.id}/terrain/1/99/0`)).status).toBe(400);

  const e = (await client.post("/api/v1/measure/elevation", { point: { lon: 0.04, lat: 0.035 } })).body;
  expect(e.quality_status).toBe("DEMO");
  expect(e.warnings.length).toBeGreaterThan(0);
});

test("geo transform", async () => {
  const client = await makeClient();
  const r = await client.post("/api/v1/geo/transform", { source_crs: "EPSG:4326", target_crs: "EPSG:32631",
    coordinates: [[3.0, 0.0]] });
  expect(r.status).toBe(200);
  expect(r.body.coordinates.length).toBe(1);
  const [e, n] = r.body.coordinates[0];
  approx(e, 500000);
  approx(n, 0, { abs: 1e-6 });
});

test("derived hillshade for a real DEM", async () => {
  // A non-DEMO DEM may declare derived_imagery=hillshade: tiles are shaded relief, labelled as such.
  const client = await makeClient();
  const folder = makePlaneDataset(dirs.datasets());
  const mf = path.join(folder, "dataset.json");
  const m = JSON.parse(fs.readFileSync(mf, "utf-8"));
  m.derived_imagery = "hillshade";
  fs.writeFileSync(mf, JSON.stringify(m), "utf-8");
  const scan = (await client.post("/api/v1/datasets/scan")).body;
  expect(scan.errors, JSON.stringify(scan)).toEqual([]);
  const ds = (await client.get("/api/v1/datasets/plane-test")).body;
  expect(ds.imagery_kind).toBe("dem_hillshade");
  expect(ds.has_imagery).toBe(true);
  expect(ds.status).toBe("UNVERIFIED");
  const z = 10;
  const size = 180 / 2 ** z;
  const x = Math.trunc((0.03 + 180) / size);
  const y = Math.trunc((90 - 0.03) / size);
  const img = await binary(client.get(`/api/v1/datasets/plane-test/imagery/${z}/${x}/${y}.png`));
  expect(img.status).toBe(200);
  expect(img.body.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  m.derived_imagery = "photo";
  fs.writeFileSync(mf, JSON.stringify(m), "utf-8");
  expect((await client.post("/api/v1/datasets/scan")).body.errors[0].code).toBe("bad_derived_imagery");
});

test("heightmap edge is continuous, no walls", async () => {
  // Display heights fade smoothly to 0 outside the DEM and adjacent tiles share identical seams.
  const client = await makeClient();
  makePlaneDataset(dirs.datasets()); // plane covers lon -0.05..0.11, heights ~50..210 m
  await client.post("/api/v1/datasets/scan");
  const z = 12;
  const size = 180 / 2 ** z;
  const y = Math.trunc((90 - 0.03) / size);
  const xEdge = Math.trunc((0.11 + 180) / size); // tile containing the east edge of the DEM
  const tiles: Float32Array[] = [];
  for (let x = xEdge; x < xEdge + 4; x++) {
    const r = await binary(client.get(`/api/v1/datasets/plane-test/terrain/${z}/${x}/${y}?size=33`));
    tiles.push(f32(r.body));
  }
  const at = (t: Float32Array, r: number, c: number) => t[r * 33 + c];
  for (let i = 0; i + 1 < tiles.length; i++) {
    let worst = 0;
    for (let r = 0; r < 33; r++) worst = Math.max(worst, Math.abs(at(tiles[i], r, 32) - at(tiles[i + 1], r, 0)));
    expect(worst).toBeLessThan(1e-3); // seams identical
  }
  const row: number[] = [];
  for (const t of tiles) for (let c = 0; c < 33; c++) row.push(at(t, 16, c));
  let maxStep = 0;
  for (let i = 1; i < row.length; i++) maxStep = Math.max(maxStep, Math.abs(row[i] - row[i - 1]));
  expect(maxStep).toBeLessThan(40); // no cliff (previously ~200 m drop to 0 in one step)
  expect(Math.max(...tiles[tiles.length - 1])).toBe(0.0); // > 3 km beyond the edge: flat 0
});

test("profile slopes on a plane", async () => {
  // Plane z = 100 + 1000*(lon-0.01): going east the slope is constant and known analytically.
  const [client] = await areaWithPlane();
  const pts = [{ lon: 0.02, lat: 0.03 }, { lon: 0.03, lat: 0.03 }, { lon: 0.03, lat: 0.035 }];
  const r = await client.post("/api/v1/measure/profile", { points: pts });
  expect(r.status, r.text).toBe(200);
  const d = r.body.details;
  const s = d.samples;
  expect(s[0].d).toBe(0);
  expect(Math.abs(s[s.length - 1].d - d.length_m)).toBeLessThan(1e-6);
  expect(d.segment_slopes_percent.length).toBe(s.length - 1);
  const east = geodDist(0.02, 0.03, 0.03, 0.03);
  const expectedEast = (10.0 / east) * 100; // +10 m over the eastward leg
  const nEast = s.slice(1).filter((b: any) => b.d <= east + 1e-6).length; // intervals on the eastward leg
  const eastSlopes: number[] = d.segment_slopes_percent.slice(0, nEast);
  expect(nEast).toBeGreaterThan(5);
  expect(eastSlopes.every((v) => Math.abs(v - expectedEast) < 1e-3)).toBe(true);
  const north: number[] = d.segment_slopes_percent.slice(nEast);
  expect(north.length).toBeGreaterThan(0);
  expect(north.every((v) => Math.abs(v) < 1e-3)).toBe(true); // plane is flat north–south
  expect(Math.abs(d.max_abs_slope_percent - expectedEast)).toBeLessThan(1e-3);
});

// --- /imports/template (endpoint of the imports module; kept here as in the Python suite) ------------------------

async function saveTemplate(client: Client, url: string): Promise<string> {
  const r = await binary(client.get(url));
  expect(r.status).toBe(200);
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ta-tpl-")), "t.xlsx");
  fs.writeFileSync(p, r.body);
  return p;
}

test("import template is importable", async () => {
  const client = await makeClient();
  const r = await binary(client.get("/api/v1/imports/template"));
  expect(r.status).toBe(200);
  expect(r.body.subarray(0, 2).toString("latin1")).toBe("PK");
  expect(r.headers["content-disposition"]).toContain("filename*=UTF-8''");
  const p = await saveTemplate(client, "/api/v1/imports/template");
  const up = await uploadXlsx(client, p);
  expect(up.sheets.map((s: any) => s.name)).toEqual(["אובייקטים", "הסבר"]);
  const pv = (await client.post("/api/v1/imports/preview", importOpts(up.token))).body;
  expect(pv.can_commit).toBe(true);
  expect(pv.boundary_converted_from_linestring).toBe(true);
  expect(new Set(pv.rows.filter((x: any) => !x.is_boundary).map((x: any) => x.containment))).toEqual(new Set(["INSIDE"]));
});

test("import template for an area matches its boundary", async () => {
  const client = await makeClient();
  const area = (await client.post("/api/v1/demo/setup")).body.simulation_area;
  const p = await saveTemplate(client, `/api/v1/imports/template?area_id=${area.id}`);
  const up = await uploadXlsx(client, p);
  const pv = (await client.post("/api/v1/imports/preview", importOpts(up.token))).body;
  expect(pv.can_commit).toBe(true);
  const src = readWkt(area.geometry_wkt);
  const got = fromGeoJson(pv.boundary_geojson);
  expect(got.symDifference(src).getArea()).toBeLessThan(1e-10);
  const others = pv.rows.filter((x: any) => !x.is_boundary);
  expect(others.length).toBe(3);
  expect(new Set(others.map((x: any) => x.containment))).toEqual(new Set(["INSIDE"]));
  expect((await client.get("/api/v1/imports/template?area_id=nope")).status).toBe(404);
});

test("template samples inside a concave boundary", async () => {
  const { sampleObjects } = await import("../../src/services/imports/template.js");
  const uShape = polygon([[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3], [0, 0]]);
  const rows = sampleObjects(uShape);
  expect(rows.length).toBe(3);
  for (const [, w] of rows) expect(uShape.contains(readWkt(w))).toBe(true);
});

test("unknown API path is 404, not the web page", async () => {
  const data = await freshEnv();
  const dist = path.join(path.dirname(data), "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>app</title>", "utf-8");
  fs.writeFileSync(path.join(dist, "assets", "index-abc123.js"), "1", "utf-8");
  process.env.TA_WEB_DIST_DIR = dist;
  resetSettings();
  const { startup } = await import("../../src/startup.js");
  const { createApp } = await import("../../src/app.js");
  await startup();
  const app = createApp();
  const page = await request(app).get("/some/page");
  expect(page.text.startsWith("<!doctype html>")).toBe(true); // SPA routes still served
  expect(page.headers["cache-control"]).toBe("no-cache"); // an updated app is picked up on the next load
  const r = await request(app).get("/api/v1/no-such-route");
  expect(r.status).toBe(404);
  expect(r.headers["content-type"].startsWith("application/json")).toBe(true);
  const tpl = await binary(request(app).get("/api/v1/imports/template"));
  expect(tpl.body.subarray(0, 2).toString("latin1")).toBe("PK");
  expect((await request(app).get("/assets/index-abc123.js")).headers["cache-control"]).toContain("immutable");
});
