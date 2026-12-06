/** M7: exercise definitions, versions, attempts, answers for all 8 question types (port of test_exercises_api.py). */
import { expect, it } from "vitest";
import { makeClient, type Client } from "../helpers.js";

type Dict = Record<string, any>;

async function demoSetup() {
  const c = await makeClient();
  const r = await c.post("/api/v1/demo/setup");
  expect(r.status, r.text).toBe(200);
  const area = r.body.simulation_area;
  const exercises = (await c.get("/api/v1/exercises").query({ simulation_area_id: area.id })).body;
  expect(exercises.length).toBe(1);
  const ex = (await c.get(`/api/v1/exercises/${exercises[0].id}`)).body;
  const feats: Dict = {};
  for (const f of (await c.get(`/api/v1/simulation-areas/${area.id}/features`)).body) feats[f.label] = f;
  return { c, demo: { area, exercise: ex, features: feats } };
}

async function start(c: Client, exId: string, name = "נבחן א"): Promise<[Dict, Dict]> {
  const r = await c.post("/api/v1/attempts", { exercise_id: exId, participant_name: name });
  expect(r.status, r.text).toBe(201);
  const at = r.body;
  return [at, Object.fromEntries(at.exercise_version.questions.map((q: Dict) => [q.key, q]))];
}

function put(c: Client, at: Dict, q: Dict, value: unknown, status = "DRAFT", kw: Dict = {}) {
  return c.put(`/api/v1/attempts/${at.id}/answers/${q.id}`, { value, status, ...kw });
}

async function studentFeature(c: Client, at: Dict, q: Dict, wkt: string, areaId: string, extra: Dict = {}) {
  const r = await c.post("/api/v1/features", {
    role: "student_answer", label: "ת", wkt, simulation_area_id: areaId,
    properties: { attempt_id: at.id, question_key: q.key }, ...extra,
  });
  expect(r.status, r.text).toBe(201);
  return r.body;
}

it("demo exercise has all types and hides grading", async () => {
  const { demo } = await demoSetup();
  const ex = demo.exercise;
  const types = ex.version.questions.map((q: Dict) => q.type);
  expect(types).toEqual(["open_text", "dropdown", "select_point", "draw_line", "draw_polygon",
    "classify_points", "classify_line_points", "numeric_measurement"]);
  expect(ex.version.questions.every((q: Dict) => q.grading === null)).toBe(true);
  const lpq = ex.version.questions.find((q: Dict) => q.type === "classify_line_points");
  expect(lpq.config.line_point_ids.length).toBe(3);
});

it("grading visible only for authoring", async () => {
  const { c, demo } = await demoSetup();
  const ex = (await c.get(`/api/v1/exercises/${demo.exercise.id}`).query({ include_grading: true })).body;
  const dd = ex.version.questions.find((q: Dict) => q.type === "dropdown");
  expect(dd.grading).toEqual({ correct_option_id: "outside_point" });
});

it("full attempt flow, all types", async () => {
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  const feats = demo.features;
  const [at, q] = await start(c, demo.exercise.id);

  expect((await put(c, at, q.q_text, { text: "" }, "CONFIRMED")).status).toBe(422); // empty can't be confirmed
  expect((await put(c, at, q.q_text, { text: "שטח הררי" }, "CONFIRMED")).status).toBe(200);

  expect((await put(c, at, q.q_dropdown, { option_id: "nope" })).status).toBe(422);
  expect((await put(c, at, q.q_dropdown, { option_id: "outside_point" }, "CONFIRMED")).status).toBe(200);

  const pt = await studentFeature(c, at, q.q_point, "POINT(0.0251 0.0301)", areaId);
  expect((await put(c, at, q.q_point, { feature_id: pt.id }, "CONFIRMED")).body.feature_ids).toEqual([pt.id]);
  // wrong geometry type for a line question
  expect((await put(c, at, q.q_line, { feature_id: pt.id })).status).toBe(422);
  const ln = await studentFeature(c, at, q.q_line, "LINESTRING(0.025 0.03, 0.03 0.05)", areaId);
  expect((await put(c, at, q.q_line, { feature_id: ln.id }, "CONFIRMED")).status).toBe(200);
  const pg = await studentFeature(c, at, q.q_polygon, "POLYGON((0.02 0.02, 0.03 0.02, 0.03 0.028, 0.02 0.02))", areaId);
  expect((await put(c, at, q.q_polygon, { feature_id: pg.id }, "CONFIRMED")).status).toBe(200);

  const pids = q.q_classify.config.point_feature_ids;
  const partial = { [pids[0]]: "ridge" };
  expect((await put(c, at, q.q_classify, { classifications: partial })).status).toBe(200); // draft may be partial
  expect((await put(c, at, q.q_classify, { classifications: partial }, "CONFIRMED")).status).toBe(422);
  expect((await put(c, at, q.q_classify, { classifications: { [feats["חורשה"].id]: "ridge" } })).status).toBe(422);
  const full = { [pids[0]]: "ridge", [pids[1]]: "valley", [pids[2]]: "slope" };
  expect((await put(c, at, q.q_classify, { classifications: full }, "CONFIRMED")).status).toBe(200);

  const lq = q.q_line_points;
  const lineId = lq.config.line_feature_id;
  // student adds an extra point on the line → it must be classified too
  const extra = await studentFeature(c, at, lq, "POINT(0.03 0.0268)", areaId, { parent_feature_id: lineId, snap_to_parent: true });
  const cls: Dict = Object.fromEntries(lq.config.line_point_ids.map((id: string) => [id, "uphill"]));
  expect((await put(c, at, lq, { classifications: cls }, "CONFIRMED")).status).toBe(422);
  cls[extra.id] = "flat";
  const r = await put(c, at, lq, { classifications: cls }, "CONFIRMED");
  expect(r.status).toBe(200);
  expect(r.body.feature_ids).toContain(extra.id);

  const nq = q.q_numeric;
  expect((await put(c, at, nq, { value: 12.5, unit: "percent" })).status).toBe(422);
  expect((await put(c, at, nq, { value: "812", unit: "m" })).status).toBe(422); // strings are not numbers
  expect((await put(c, at, nq, { value: 812.4, unit: "m" }, "CONFIRMED")).status).toBe(200);

  const got = (await c.get(`/api/v1/attempts/${at.id}`)).body;
  expect(got.confirmed === 8 && got.question_count === 8).toBe(true);
  expect(new Set(got.answers.map((a: Dict) => a.question_key))).toEqual(new Set(Object.keys(q)));
});

it("draft editing, revisions and resume", async () => {
  const { c, demo } = await demoSetup();
  const [at, q] = await start(c, demo.exercise.id);
  const a1 = (await put(c, at, q.q_text, { text: "טיוטה" })).body;
  expect(a1.status === "DRAFT" && a1.revision === 1).toBe(true);
  const a2 = (await put(c, at, q.q_text, { text: "טיוטה 2" }, "DRAFT", { expected_revision: 1 })).body;
  expect(a2.revision).toBe(2);
  expect((await put(c, at, q.q_text, { text: "x" }, "DRAFT", { expected_revision: 1 })).status).toBe(409);
  // confirm then re-open for editing
  await put(c, at, q.q_text, { text: "סופי" }, "CONFIRMED");
  expect((await put(c, at, q.q_text, { text: "סופי מתוקן" }, "DRAFT")).body.status).toBe("DRAFT");
  // resume: listed and fully restorable
  const lst = (await c.get("/api/v1/attempts").query({ exercise_id: demo.exercise.id })).body;
  expect(lst.map((x: Dict) => x.id)).toEqual([at.id]);
  const resumed = (await c.get(`/api/v1/attempts/${at.id}`)).body;
  expect(resumed.answers[0].value).toEqual({ text: "סופי מתוקן" });
});

it("answers isolated between attempts", async () => {
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  const [at1, q1] = await start(c, demo.exercise.id, "א");
  const [at2, q2] = await start(c, demo.exercise.id, "ב");
  const pt = await studentFeature(c, at1, q1.q_point, "POINT(0.025 0.03)", areaId);
  expect((await put(c, at2, q2.q_point, { feature_id: pt.id })).status).toBe(422);
  // question of another version/exercise is rejected
  expect((await c.put(`/api/v1/attempts/${at1.id}/answers/${"0".repeat(32)}`, { value: {} })).status).toBe(404);
});

it("student feature requires attempt and question", async () => {
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  let r = await c.post("/api/v1/features", { role: "student_answer", label: "x", wkt: "POINT(0.03 0.03)",
    simulation_area_id: areaId, properties: {} });
  expect(r.status === 422 && r.body.error.code === "attempt_required").toBe(true);
  const [at] = await start(c, demo.exercise.id);
  r = await c.post("/api/v1/features", { role: "student_answer", label: "x", wkt: "POINT(0.03 0.03)",
    properties: { attempt_id: at.id, question_key: "nope" } });
  expect(r.status === 422 && r.body.error.code === "question_required").toBe(true);
});

it("exercise validation", async () => {
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  const feats = demo.features;
  const base = { name: "t", simulation_area_id: areaId };
  const badRef = { ...base, questions: [{ key: "a", type: "classify_points", title: "t", prompt: "p",
    options: [{ id: "x", label: "x" }, { id: "y", label: "y" }], point_feature_ids: [feats["חורשה"].id] }] };
  const r = await c.post("/api/v1/exercises", badRef);
  expect(r.status === 422 && r.body.error.code === "invalid_exercise_definition").toBe(true);
  const q = { key: "a", type: "open_text", title: "t", prompt: "p" };
  const dup = { ...base, questions: [q, q] };
  expect((await c.post("/api/v1/exercises", dup)).status).toBe(422);
  const oneOpt = { ...base, questions: [{ key: "a", type: "dropdown", title: "t", prompt: "p", options: [{ id: "x", label: "x" }] }] };
  expect((await c.post("/api/v1/exercises", oneOpt)).status).toBe(422);
  const noUnit = { ...base, questions: [{ key: "a", type: "numeric_measurement", title: "t", prompt: "p" }] };
  expect((await c.post("/api/v1/exercises", noUnit)).status).toBe(422);
});

it("versioning keeps attempts on their version", async () => {
  const { c, demo } = await demoSetup();
  const exId = demo.exercise.id;
  const [atV1, qV1] = await start(c, exId);
  const body = { name: "גרסה 2", simulation_area_id: demo.area.id,
    questions: [{ key: "q_text", type: "open_text", title: "חדש", prompt: "שאלה חדשה" }] };
  const r = await c.post(`/api/v1/exercises/${exId}/versions`, body);
  expect(r.status === 201 && r.body.current_version === 2).toBe(true);
  const [atV2, qV2] = await start(c, exId);
  expect(atV2.version).toBe(2);
  expect(Object.keys(qV2)).toEqual(["q_text"]);
  expect(qV2.q_text.id).not.toBe(qV1.q_text.id); // stable key, distinct per-version question rows
  const old = (await c.get(`/api/v1/attempts/${atV1.id}`)).body;
  expect(old.version === 1 && old.exercise_version.questions.length === 8).toBe(true);
  // a v2 question id cannot be answered inside a v1 attempt
  expect((await put(c, atV1, qV2.q_text, { text: "x" })).status).toBe(404);
});

it("instructor deletes one attempt with everything it owns", async () => {
  // Deleting a result removes that attempt, its answers, grading and drawn answers – other attempts stay.
  const c = await makeClient();
  const area = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  const ex = (await c.get(`/api/v1/exercises?simulation_area_id=${area.id}`)).body[0];
  const a1 = (await c.post("/api/v1/attempts", { exercise_id: ex.id, participant_name: "א", participant_number: "1" })).body;
  const a2 = (await c.post("/api/v1/attempts", { exercise_id: ex.id, participant_name: "ב", participant_number: "2" })).body;
  const q = a1.exercise_version.questions[0];
  const f = await c.post("/api/v1/features", { wkt: "POINT(0.04 0.035)", source_crs: "EPSG:4326", label: "תשובה",
    role: "student_answer", simulation_area_id: area.id, properties: { attempt_id: a1.id, question_key: q.key } });
  expect(f.status, f.text).toBe(201);
  expect((await c.post(`/api/v1/attempts/${a1.id}/submit`, { allow_unconfirmed: true })).status).toBe(200);
  const trainee = c.headers["X-Admin-Token"];
  delete c.headers["X-Admin-Token"];
  expect([401, 403]).toContain((await c.delete(`/api/v1/admin/attempts/${a1.id}`)).status); // instructor only
  c.headers["X-Admin-Token"] = trainee;
  expect((await c.delete(`/api/v1/admin/attempts/${a1.id}`)).status).toBe(204);
  expect((await c.get(`/api/v1/attempts/${a1.id}`)).status).toBe(404);
  const ids = (await c.get(`/api/v1/attempts?exercise_id=${ex.id}`)).body.map((a: Dict) => a.id);
  expect(ids).toEqual([a2.id]);
  const feats = (await c.get(`/api/v1/simulation-areas/${area.id}/features`)).body;
  expect(feats.map((x: Dict) => x.id)).not.toContain(f.body.id);
  expect((await c.get("/api/v1/admin/backups")).body.some((b: Dict) => b.name.endsWith("-before-delete-attempt.json.gz"))).toBe(true);
  expect((await c.delete(`/api/v1/admin/attempts/${a1.id}`)).status).toBe(404);
});
