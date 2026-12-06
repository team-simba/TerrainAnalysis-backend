/**
 * Instructor mode: password, protected authoring, results policy, Excel reference rows, grading trials,
 * point-on-line questions (port of test_instructor.py).
 */
import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { makeClient, type Client } from "../helpers.js";
import { uploadFile } from "./mediaHelpers.js";

type Dict = Record<string, any>;
const H = "X-Admin-Token";

function approx(actual: number, expected: number, abs?: number): void {
  const tol = abs !== undefined ? abs : Math.max(1e-6 * Math.abs(expected), 1e-12);
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected} ± ${tol}`).toBeLessThanOrEqual(tol);
}

async function areaSetup() {
  const c = await makeClient();
  return { c, area: (await c.post("/api/v1/demo/setup")).body.simulation_area as Dict };
}

/** A trainee: same app, no instructor token. */
function anon(c: Client): string {
  const token = c.headers[H];
  delete c.headers[H];
  return token;
}

const exam = (areaId: string, questions: Dict[], kw: Dict = {}) => ({ name: "מבחן", simulation_area_id: areaId, questions, ...kw });

const POLY_REF = "POLYGON ((0.02 0.02, 0.03 0.02, 0.03 0.03, 0.02 0.03, 0.02 0.02))";

const polyQ = (grading: Dict) => ({ key: "poly", type: "draw_polygon", title: "שטח", prompt: "סמנו את השטח", points: 10,
  grading: { reference_wkt: POLY_REF, ...grading } });

it("password flow", async () => {
  const c = await makeClient();
  expect((await c.get("/api/v1/admin/auth/status")).body).toEqual({ configured: true, authenticated: true });
  expect((await c.post("/api/v1/admin/auth/setup", { password: "x1234" })).status).toBe(409);
  expect((await c.post("/api/v1/admin/auth/login", { password: "nope" })).status).toBe(401);
  const ok = await c.post("/api/v1/admin/auth/login", { password: "test-pass" });
  expect(ok.status === 200 && ok.body.token.length > 20).toBe(true);
  expect((await c.post("/api/v1/admin/auth/change", { current: "test-pass", new: "ab" })).status).toBe(422);
  const r = await c.post("/api/v1/admin/auth/change", { current: "test-pass", new: "new-pass" });
  expect(r.status).toBe(200);
  // changing the password ends all sessions; the returned token is the new one
  expect((await c.get("/api/v1/admin/attempts")).status).toBe(401);
  c.headers[H] = r.body.token;
  expect((await c.get("/api/v1/admin/attempts")).status).toBe(200);
});

it("authoring requires the instructor", async () => {
  const { c, area } = await areaSetup();
  const ex = (await c.post("/api/v1/exercises", exam(area.id, [polyQ({ full_iou: 0.9, zero_iou: 0.5 })], { status: "DRAFT" }))).body;
  anon(c);
  expect((await c.post("/api/v1/exercises", exam(area.id, [polyQ({ min_iou: 0.5 })]))).status).toBe(401);
  expect((await c.get(`/api/v1/exercises/${ex.id}`).query({ include_grading: true })).status).toBe(401);
  expect((await c.get(`/api/v1/exercises/${ex.id}`)).body.version.questions[0].grading).toBeNull();
  expect((await c.get("/api/v1/exercises")).body.map((e: Dict) => e.id)).not.toContain(ex.id); // drafts hidden
  expect((await c.get("/api/v1/admin/attempts")).status).toBe(401);
  expect((await c.post("/api/v1/admin/grading/preview", {
    type: "draw_polygon", grading: { reference_wkt: POLY_REF, min_iou: 0.5 }, answer_wkt: POLY_REF,
  })).status).toBe(401);
});

async function submitPolygon(c: Client, area: Dict, ex: Dict, wkt: string, name = "נבחן", number = "1234567"): Promise<[Dict, Dict]> {
  const at = (await c.post("/api/v1/attempts", { exercise_id: ex.id, participant_name: name, participant_number: number })).body;
  expect(at.participant_number).toBe(number);
  const q = at.exercise_version.questions[0];
  const f = (await c.post("/api/v1/features", {
    role: "student_answer", label: "t", wkt, simulation_area_id: area.id,
    properties: { attempt_id: at.id, question_key: q.key } })).body;
  await c.put(`/api/v1/attempts/${at.id}/answers/${q.id}`, { value: { feature_id: f.id }, status: "CONFIRMED" });
  return [at, (await c.post(`/api/v1/attempts/${at.id}/submit`, {})).body];
}

it("results after release", async () => {
  const { c, area } = await areaSetup();
  const ex = (await c.post("/api/v1/exercises", exam(area.id, [polyQ({ full_iou: 0.9, zero_iou: 0.5 })],
    { results_policy: "after_release" }))).body;
  expect(ex.results_policy === "after_release" && ex.results_released === false).toBe(true);
  const token = anon(c);
  const [at, res] = await submitPolygon(c, area, ex, POLY_REF);
  expect(res.results_visible === false && res.score === null).toBe(true);
  expect(res.questions).toEqual([]);
  expect((await c.get(`/api/v1/attempts/${at.id}/results`)).body.results_visible).toBe(false);

  c.headers[H] = token;
  const full = (await c.get(`/api/v1/attempts/${at.id}/results`)).body;
  expect(full.results_visible === true && full.score === 10).toBe(true);
  const rows = (await c.get("/api/v1/admin/attempts").query({ exercise_id: ex.id })).body;
  expect(rows[0].participant_number === "1234567" && rows[0].score === 10).toBe(true);
  const r = await c.patch(`/api/v1/admin/exercises/${ex.id}`, { results_released: true });
  expect(r.status === 200 && r.body.results_released === true).toBe(true);

  anon(c);
  expect((await c.get(`/api/v1/attempts/${at.id}/results`)).body.score).toBe(10);
});

it("trial regrades without changing stored results", async () => {
  const { c, area } = await areaSetup();
  const ex = (await c.post("/api/v1/exercises", exam(area.id, [polyQ({ full_iou: 0.95, zero_iou: 0.9 })]))).body;
  const near = "POLYGON ((0.02 0.02, 0.029 0.02, 0.029 0.03, 0.02 0.03, 0.02 0.02))"; // IoU 0.9
  const [at, res] = await submitPolygon(c, area, ex, near);
  approx(res.questions[0].score, 0, 1e-6);

  const preview = (await c.post("/api/v1/admin/grading/preview", {
    type: "draw_polygon", points: 10, answer_wkt: near,
    grading: { reference_wkt: POLY_REF, full_iou: 0.95, zero_iou: 0.85 } })).body;
  expect(preview.status).toBe("PARTIAL");
  approx(preview.details.iou, 0.9, 1e-3);
  approx(preview.score, 5, 0.05);

  const trial = (await c.post(`/api/v1/admin/exercises/${ex.id}/trial`, {
    question_key: "poly", grading: { reference_wkt: POLY_REF, full_iou: 0.8, zero_iou: 0.5 } })).body;
  const row = trial.rows[0];
  expect(row.participant_name).toBe("נבחן");
  approx(row.trial.score, 10);
  approx(row.stored_score, 0, 1e-6);
  expect(row.answer_wkt.startsWith("POLYGON")).toBe(true);
  // read-only: stored results unchanged
  approx((await c.get(`/api/v1/attempts/${at.id}/results`)).body.score, 0, 1e-6);
  const bad = await c.post(`/api/v1/admin/exercises/${ex.id}/trial`,
    { question_key: "poly", grading: { reference_wkt: POLY_REF, full_iou: 0.5 } });
  expect(bad.status).toBe(422);
});

async function upload(c: Client, rows: [string, string][]): Promise<string> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Sheet");
  ws.addRow([null, "שם", "WKT"]);
  for (const [name, wkt] of rows) ws.addRow([null, name, wkt]);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const r = await uploadFile(c, "/api/v1/imports/upload", "ref.xlsx", buf, "application/octet-stream");
  expect(r.status, r.text).toBe(200);
  return r.body.token;
}

it("reference rows and area import", async () => {
  const { c, area } = await areaSetup();
  const token = await upload(c, [["תשובה", POLY_REF], ["שבור", "POLYGON((0 0, 1 1"], ["ציר", "LINESTRING(0.02 0.02, 0.05 0.05)"]]);
  const body = { token, source_crs: "EPSG:4326" };
  expect((await c.post("/api/v1/admin/references/rows", body)).status).toBe(422); // CRS must be confirmed
  const rows = (await c.post("/api/v1/admin/references/rows", { ...body, crs_confirmed: true })).body;
  expect(rows.map((r: Dict) => r.validity)).toEqual(["VALID", "INVALID", "VALID"]);
  expect(rows[0].geometry_type === "Polygon" && rows[0].wkt.startsWith("POLYGON")).toBe(true);
  expect(rows[1].wkt).toBeNull();
  expect(rows[1].issues.length).toBeGreaterThan(0);

  const created = await c.post(`/api/v1/admin/areas/${area.id}/features/import`, { ...body, crs_confirmed: true });
  expect(created.status, created.text).toBe(200);
  const feats = created.body;
  expect(feats.map((f: Dict) => f.role)).toEqual(["reference", "reference", "reference"]);
  expect(feats[1].validity).toBe("INVALID"); // kept and flagged, never dropped
  expect(feats[0].containment === "INSIDE" && feats[0].source_row === 2).toBe(true);
});

it("point on line question", async () => {
  const { c, area } = await areaSetup();
  const feats = (await c.get(`/api/v1/simulation-areas/${area.id}/features`)).body;
  const line = feats.find((f: Dict) => f.geometry_type === "LineString" && f.role === "reference");
  const coords = line.geometry_geojson.coordinates;
  const target = coords[0];
  const q: Dict = { key: "pol", type: "point_on_line", title: "נקודה", prompt: "סמנו", points: 4,
    line_feature_id: line.id,
    grading: { accepted_point: { lon: target[0], lat: target[1] }, full_m: 5, zero_m: 100 } };
  const bad = { ...q };
  delete bad.line_feature_id;
  expect((await c.post("/api/v1/exercises", exam(area.id, [bad]))).status).toBe(422);
  const ex = (await c.post("/api/v1/exercises", exam(area.id, [q]))).body;
  const at = (await c.post("/api/v1/attempts", { exercise_id: ex.id, participant_name: "נ" })).body;
  const qq = at.exercise_version.questions[0];
  const other = (await c.post("/api/v1/features", {
    role: "student_answer", label: "x", wkt: `POINT(${target[0]} ${target[1]})`,
    simulation_area_id: area.id, properties: { attempt_id: at.id, question_key: "pol" } })).body;
  let r = await c.put(`/api/v1/attempts/${at.id}/answers/${qq.id}`, { value: { feature_id: other.id } });
  expect(r.status).toBe(422); // not a point on the question's line
  const lp = (await c.post("/api/v1/features", {
    role: "student_answer", label: "נקודה", wkt: `POINT(${target[0]} ${target[1]})`,
    simulation_area_id: area.id, parent_feature_id: line.id, snap_to_parent: true,
    properties: { attempt_id: at.id, question_key: "pol", kind: "line_point" } })).body;
  r = await c.put(`/api/v1/attempts/${at.id}/answers/${qq.id}`, { value: { feature_id: lp.id }, status: "CONFIRMED" });
  expect(r.status, r.text).toBe(200);
  const res = (await c.post(`/api/v1/attempts/${at.id}/submit`, {})).body;
  expect(res.questions[0].status === "CORRECT" && res.score === 4).toBe(true);
});
