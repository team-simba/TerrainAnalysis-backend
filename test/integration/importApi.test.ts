/** Excel import API (port of tests/integration/test_import_api.py). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import request from "supertest";
import { beforeEach, expect, test } from "vitest";

import { BOUNDARY_NAME, buildFixtureWorkbook } from "../../src/services/imports/fixtures.js";
import { type Client, makeClient } from "../helpers.js";

let client: Client;
let tmp: string;

beforeEach(async () => {
  client = await makeClient();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ta-import-"));
});

/** conftest `fixture_xlsx` */
const fixtureXlsx = () => buildFixtureWorkbook(path.join(tmp, "fixture.xlsx"));

/** multipart upload (field "file") */
export function uploadRaw(c: Client, file: string | Buffer, name?: string) {
  const t = request(c.app).post("/api/v1/imports/upload");
  for (const [k, v] of Object.entries(c.headers)) t.set(k, v);
  const buf = typeof file === "string" ? fs.readFileSync(file) : file;
  return t.attach("file", buf, { filename: name ?? (typeof file === "string" ? path.basename(file) : "upload.xlsx"), contentType: "application/octet-stream" });
}

async function upload(c: Client, file: string) {
  const r = await uploadRaw(c, file);
  expect(r.status, r.text).toBe(200);
  return r.body;
}

const opts = (token: string, kw: Record<string, unknown> = {}) => ({
  token,
  source_crs: "EPSG:4326",
  crs_confirmed: true,
  ...kw,
});

const codes = (issues: { code: string }[]) => new Set(issues.map((i) => i.code));

test("health", async () => {
  const r = await client.get("/api/v1/health");
  expect(r.status).toBe(200);
  expect(r.body.status).toBe("ok");
  expect(r.body.offline).toBe(true);
});

test("upload lists sheets", async () => {
  const up = await upload(client, await fixtureXlsx());
  expect(up.sheets.map((s: { name: string }) => s.name)).toEqual(["אובייקטים", "README"]);
});

test("preview full fixture", async () => {
  const up = await upload(client, await fixtureXlsx());
  const r = await client.post("/api/v1/imports/preview", opts(up.token));
  expect(r.status, r.text).toBe(200);
  const pv = r.body;
  expect(pv.can_commit).toBe(true);
  expect(pv.header_rows).toBe(1);
  expect(pv.boundary_converted_from_linestring).toBe(true);
  const rows = Object.fromEntries(pv.rows.map((row: { name: string }) => [row.name, row]));
  expect(rows[BOUNDARY_NAME].is_boundary).toBeTruthy();
  expect(rows["מעיין"].containment).toBe("INSIDE");
  expect(rows["נקודה מחוץ לתיחום"].containment).toBe("OUTSIDE");
  expect(rows["קו חוצה תיחום"].containment).toBe("PARTIALLY_OUTSIDE");
  expect(rows["נקודה על קו התיחום"].containment).toBe("TOUCHES_BOUNDARY");
  expect(rows["פוליגון ארוך (720 קודקודים)"].vertex_count).toBe(721);
  expect(rows["שטח עם חור"].validity).toBe("VALID");
  expect(rows["WKT שגוי"].validity).toBe("INVALID");
  expect(rows["פוליגון חותך את עצמו"].validity).toBe("VALID"); // allowed, flagged (D-043)
  expect(codes(rows["פוליגון חותך את עצמו"].issues).has("self_intersecting_polygon")).toBe(true);
  expect(rows["גאומטריה חסרה"].validity).toBe("INVALID");
  expect(rows["ציר תנועה ראשי"].row_number).toBe(6);
});

test("crs must be confirmed", async () => {
  const up = await upload(client, await fixtureXlsx());
  const r = await client.post("/api/v1/imports/preview", { token: up.token, source_crs: "EPSG:4326" });
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("crs_not_confirmed");
});

test("token path traversal rejected", async () => {
  let r = await client.post("/api/v1/imports/preview", opts("../../etc/passwd"));
  expect(r.status).toBe(422); // schema pattern
  r = await client.post("/api/v1/imports/preview", opts("0".repeat(32)));
  expect(r.status).toBe(400);
  expect(r.body.error.code).toBe("upload_not_found");
});

test("non xlsx rejected", async () => {
  const f = path.join(tmp, "x.txt");
  fs.writeFileSync(f, "hello");
  const r = await uploadRaw(client, f, "x.txt");
  expect(r.status).toBe(400);
});

test("corrupt xlsx rejected", async () => {
  const f = path.join(tmp, "bad.xlsx");
  fs.writeFileSync(f, "not a zip");
  const r = await uploadRaw(client, f, "bad.xlsx");
  expect(r.status).toBe(400);
  expect(r.body.error.code).toBe("unreadable_xlsx");
});

test("commit and read back", async () => {
  const up = await upload(client, await fixtureXlsx());
  const r = await client.post("/api/v1/imports/commit", opts(up.token));
  expect(r.status, r.text).toBe(200);
  const c = r.body;
  const area = c.simulation_area;
  expect(area.name).toBe(BOUNDARY_NAME);
  expect(area.is_active).toBe(true);
  expect(area.original_geometry_type).toBe("LineString");
  expect(area.original_wkt.startsWith("LINESTRING(")).toBe(true);
  expect(area.geometry_geojson.type).toBe("Polygon");
  expect(area.dataset_id).toBeNull(); // no real dataset installed
  expect(area.coverage_bbox[0]).toBeLessThan(area.bbox[0]);

  const feats = (await client.get(`/api/v1/simulation-areas/${area.id}/features`)).body;
  expect(feats.length).toBe(15); // invalid rows preserved too
  expect(c.feature_count).toBe(15);
  const by = Object.fromEntries(feats.map((f: { label: string }) => [f.label, f]));
  expect(by[BOUNDARY_NAME].role).toBe("simulation_boundary");
  expect(by["WKT שגוי"].validity).toBe("INVALID");
  expect(by["WKT שגוי"].geometry_geojson).toBeNull();
  expect(by["WKT שגוי"].original_wkt).toBe("POLYGON((0.020000 0.020000, 0.030000");
  expect(by["מעיין"].source_sheet).toBe("אובייקטים");
  expect(by["מעיין"].source_row).toBe(5);
  expect(by["מעיין"].import_batch_id).toBe(c.import_batch_id);

  // coordinate precision preserved
  expect(by["מעיין"].geometry_geojson.coordinates).toEqual([0.025, 0.03]);

  const v = (await client.post(`/api/v1/simulation-areas/${area.id}/validate-features`)).body;
  expect(Object.fromEntries(v.map((x: { label: string; containment: string }) => [x.label, x.containment]))["נקודה מחוץ לתיחום"]).toBe(
    "OUTSIDE",
  );
});

test("duplicate import warning", async () => {
  const fixture = await fixtureXlsx();
  const up = await upload(client, fixture);
  expect((await client.post("/api/v1/imports/commit", opts(up.token))).status).toBe(200);
  const up2 = await upload(client, fixture);
  const pv = (await client.post("/api/v1/imports/preview", opts(up2.token))).body;
  expect(codes(pv.file_issues).has("duplicate_import")).toBe(true);
  // second commit allowed; previous area deactivated
  const c2 = (await client.post("/api/v1/imports/commit", opts(up2.token))).body;
  const areas = (await client.get("/api/v1/simulation-areas")).body;
  expect(areas.length).toBe(2);
  expect(areas.filter((a: { is_active: boolean }) => a.is_active).map((a: { id: string }) => a.id)).toEqual([c2.simulation_area.id]);
});

test("missing boundary blocks commit", async () => {
  const file = await buildFixtureWorkbook(path.join(tmp, "nob.xlsx"), [["נקודה", "POINT(0.01 0.01)"]]);
  const up = await upload(client, file);
  const pv = (await client.post("/api/v1/imports/preview", opts(up.token))).body;
  expect(pv.can_commit).toBe(false);
  expect(codes(pv.file_issues).has("boundary_not_found")).toBe(true);
  const r = await client.post("/api/v1/imports/commit", opts(up.token));
  expect(r.status).toBe(409);
});

test("open boundary blocks commit", async () => {
  const file = await buildFixtureWorkbook(path.join(tmp, "open.xlsx"), [[BOUNDARY_NAME, "LINESTRING(0 0, 1 0, 1 1, 0 1)"]]);
  const up = await upload(client, file);
  const pv = (await client.post("/api/v1/imports/preview", opts(up.token))).body;
  expect(pv.can_commit).toBe(false);
  expect(codes(pv.boundary_issues).has("boundary_not_closed")).toBe(true);
});

test("ambiguous boundary", async () => {
  const ring = "LINESTRING(0 0, 1 0, 1 1, 0 1, 0 0)";
  const file = await buildFixtureWorkbook(path.join(tmp, "amb.xlsx"), [[BOUNDARY_NAME, ring], [BOUNDARY_NAME, ring]]);
  const up = await upload(client, file);
  const pv = (await client.post("/api/v1/imports/preview", opts(up.token))).body;
  expect(codes(pv.file_issues).has("boundary_ambiguous")).toBe(true);
});

test("configurable columns and boundary name", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet2");
  ws.addRow(["WKT", "x", "name"]);
  ws.addRow(["POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))", null, "גבול אחר"]);
  ws.addRow(["POINT(0.5 0.5)", null, "נקודה"]);
  const file = path.join(tmp, "cols.xlsx");
  await wb.xlsx.writeFile(file);
  const up = await upload(client, file);
  const pv = (
    await client.post(
      "/api/v1/imports/preview",
      opts(up.token, { sheet: "Sheet2", name_column: "C", geometry_column: "A", boundary_name: "גבול אחר" }),
    )
  ).body;
  expect(pv.can_commit, JSON.stringify(pv)).toBe(true);
  expect(Object.fromEntries(pv.rows.map((r: { name: string; containment: string }) => [r.name, r.containment]))["נקודה"]).toBe("INSIDE");
});

test("projected crs import", async () => {
  const ring = "LINESTRING(500000 0, 501000 0, 501000 1000, 500000 1000, 500000 0)";
  const file = await buildFixtureWorkbook(path.join(tmp, "utm.xlsx"), [[BOUNDARY_NAME, ring], ["נ", "POINT(500500 500)"]]);
  const up = await upload(client, file);
  const r = await client.post("/api/v1/imports/commit", { ...opts(up.token), source_crs: "EPSG:32631" });
  expect(r.status, r.text).toBe(200);
  const area = r.body.simulation_area;
  expect(area.source_crs).toBe("EPSG:32631");
  expect(area.representative_point[0]).toBeGreaterThan(2.99);
  expect(area.representative_point[0]).toBeLessThan(3.02);
  expect(Math.abs(area.area_m2 - 1_000_000) / 1_000_000).toBeLessThan(0.002); // UTM scale factor ~0.9996
});

test("features crud", async () => {
  const up = await upload(client, await fixtureXlsx());
  const area = (await client.post("/api/v1/imports/commit", opts(up.token))).body.simulation_area;
  let r = await client.post("/api/v1/features", {
    role: "annotation",
    label: "הערה",
    wkt: "POINT(0.030000001 0.040000001)",
    simulation_area_id: area.id,
  });
  expect(r.status, r.text).toBe(201);
  const f = r.body;
  expect(f.containment).toBe("INSIDE");
  expect(f.geometry_geojson.coordinates).toEqual([0.030000001, 0.040000001]);
  r = await client.patch(`/api/v1/features/${f.id}`, { wkt: "POINT(0.5 0.5)", expected_revision: 1 });
  expect(r.status).toBe(200);
  expect(r.body.containment).toBe("OUTSIDE");
  expect(r.body.revision).toBe(2);
  expect((await client.patch(`/api/v1/features/${f.id}`, { label: "x", expected_revision: 1 })).status).toBe(409);
  const bad = await client.post("/api/v1/features", {
    role: "annotation",
    label: "x",
    wkt: "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0), (2 2, 3 2, 3 3, 2 3, 2 2))", // hole outside the shell
  });
  expect(bad.status).toBe(422);
  expect((await client.delete(`/api/v1/features/${f.id}`)).status).toBe(204);
  const boundary = (await client.get("/api/v1/features?role=simulation_boundary")).body[0];
  expect((await client.delete(`/api/v1/features/${boundary.id}`)).status).toBe(204); // everything is deletable
});

// --- additions of the port (behaviour of routes.py not covered by the Python suite) --------------------------

test("upload response: token, original name, sha256 and sheet samples", async () => {
  const file = await fixtureXlsx();
  const up = await upload(client, file);
  expect(up.token).toMatch(/^[0-9a-f]{32}$/);
  expect(up.file_name).toBe("fixture.xlsx");
  const { createHash } = await import("node:crypto");
  expect(up.file_sha256).toBe(createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
  const s = up.sheets[0];
  expect([s.max_row, s.max_column]).toEqual([16, 3]);
  expect(s.sample[0]).toEqual(["#", "שם אובייקט", "גאומטריה (WKT)"]);
  expect(s.sample[1][0]).toBe("1");
  expect(s.sample[1][2].length).toBe(120); // long cells are shortened to 117 characters + "..."
  expect(s.sample[1][2].endsWith("...")).toBe(true);
});

test("upload larger than the limit is rejected", async () => {
  process.env.TA_MAX_UPLOAD_BYTES = "100";
  const { resetSettings } = await import("../../src/config.js");
  resetSettings();
  try {
    const r = await uploadRaw(client, await fixtureXlsx());
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("file_too_large");
  } finally {
    delete process.env.TA_MAX_UPLOAD_BYTES;
    resetSettings();
  }
});

test("commit stores the batch, mapping and row provenance", async () => {
  const up = await upload(client, await fixtureXlsx());
  const c = (await client.post("/api/v1/imports/commit", opts(up.token, { area_name: "שם אחר", coverage_buffer_m: 500 }))).body;
  expect(c.simulation_area.name).toBe("שם אחר");
  expect(c.simulation_area.coverage_buffer_m).toBe(500);
  expect(c.dataset_assigned).toBeNull();
  const { get } = await import("../../src/db/mongo.js");
  const batch = (await get("import_batches", c.import_batch_id))!;
  expect(batch.file_name).toBe("fixture.xlsx");
  expect(batch.worksheet).toBe("אובייקטים");
  expect(batch.mapping).toEqual({ sheet: null, name_column: "B", geometry_column: "C", header_rows: null, boundary_name: null });
  expect(batch.report.total_rows).toBe(15);
  expect(batch.report.invalid).toBe(2);
  expect(batch.report.containment).toEqual({ INSIDE: 9, OUTSIDE: 1, PARTIALLY_OUTSIDE: 1, TOUCHES_BOUNDARY: 1, UNKNOWN: 2 });
});

test("commit of a blocked preview returns the issues", async () => {
  const file = await buildFixtureWorkbook(path.join(tmp, "nob.xlsx"), [["נקודה", "POINT(0.01 0.01)"]]);
  const up = await upload(client, file);
  const r = await client.post("/api/v1/imports/commit", opts(up.token));
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("cannot_commit");
  expect(Object.keys(r.body.error.details).sort()).toEqual(["boundary_issues", "file_issues"]);
});
