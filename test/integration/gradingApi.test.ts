/** M8: submission, grading, results, manual review, reproducibility, locking (port of test_grading_api.py). */
import { expect, it } from "vitest";
import { ENGINE_VERSION } from "../../src/services/grading/engine.js";
import { makeClient, type Client } from "../helpers.js";

type Dict = Record<string, any>;

function approx(actual: number, expected: number, abs?: number): void {
  const tol = abs !== undefined ? abs : Math.max(1e-6 * Math.abs(expected), 1e-12);
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected} ± ${tol}`).toBeLessThanOrEqual(tol);
}

async function demoSetup() {
  const c = await makeClient();
  const area = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  const ex = (await c.get("/api/v1/exercises").query({ simulation_area_id: area.id })).body[0];
  const full = (await c.get(`/api/v1/exercises/${ex.id}`).query({ include_grading: true })).body;
  const grading = Object.fromEntries(full.version.questions.map((q: Dict) => [q.key, q.grading]));
  return { c, demo: { area, exercise: full, grading } };
}
type Demo = Awaited<ReturnType<typeof demoSetup>>["demo"];

async function start(c: Client, demo: Demo): Promise<[Dict, Dict]> {
  const at = (await c.post("/api/v1/attempts", { exercise_id: demo.exercise.id, participant_name: "נ" })).body;
  return [at, Object.fromEntries(at.exercise_version.questions.map((q: Dict) => [q.key, q]))];
}

async function put(c: Client, at: Dict, q: Dict, value: unknown, status = "CONFIRMED") {
  const r = await c.put(`/api/v1/attempts/${at.id}/answers/${q.id}`, { value, status });
  expect(r.status, r.text).toBe(200);
}

async function feat(c: Client, at: Dict, q: Dict, wkt: string, areaId: string, extra: Dict = {}) {
  const r = await c.post("/api/v1/features", { role: "student_answer", label: "t", wkt, simulation_area_id: areaId,
    properties: { attempt_id: at.id, question_key: q.key }, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body;
}

async function answerAllCorrectly(c: Client, demo: Demo): Promise<[Dict, Dict, number]> {
  const [at, q] = await start(c, demo);
  const g = demo.grading;
  const areaId = demo.area.id;
  await put(c, at, q.q_text, { text: "שטח הררי" });
  await put(c, at, q.q_dropdown, { option_id: g.q_dropdown.correct_option_id });
  await put(c, at, q.q_point, { feature_id: (await feat(c, at, q.q_point, "POINT (0.02501 0.03001)", areaId)).id });
  await put(c, at, q.q_line, { feature_id: (await feat(c, at, q.q_line, "LINESTRING (0.025 0.03, 0.03 0.05)", areaId)).id });
  const grove = "POLYGON ((0.02 0.02, 0.03 0.02, 0.03 0.028, 0.02 0.028, 0.02 0.02))";
  await put(c, at, q.q_polygon, { feature_id: (await feat(c, at, q.q_polygon, grove, areaId)).id });
  await put(c, at, q.q_classify, { classifications: g.q_classify.correct });
  await put(c, at, q.q_line_points, { classifications: g.q_line_points.correct });
  const elev = (await c.post("/api/v1/measure/elevation", { point: { lon: 0.03, lat: 0.05 } })).body.value;
  await put(c, at, q.q_numeric, { value: elev + 1.0, unit: "m" }); // within the authored 5 m
  return [at, q, elev];
}

it("submit requires confirmed answers", async () => {
  const { c, demo } = await demoSetup();
  const [at, q] = await start(c, demo);
  await put(c, at, q.q_text, { text: "x" }, "DRAFT");
  const r = await c.post(`/api/v1/attempts/${at.id}/submit`, {});
  expect(r.status === 409 && r.body.error.code === "unconfirmed_answers").toBe(true);
  expect(r.body.error.details.length).toBe(8);
  const res = (await c.post(`/api/v1/attempts/${at.id}/submit`, { allow_unconfirmed: true })).body;
  expect(new Set(res.questions.map((x: Dict) => x.status))).toEqual(new Set(["UNANSWERED"]));
  expect(res.score === 0 && res.max_score === 8).toBe(true);
});

it("full correct attempt grades and reproduces", async () => {
  const { c, demo } = await demoSetup();
  const [at, q, elev] = await answerAllCorrectly(c, demo);
  const res = (await c.post(`/api/v1/attempts/${at.id}/submit`, {})).body;
  const by = Object.fromEntries(res.questions.map((x: Dict) => [x.key, x]));
  expect(by.q_text.status).toBe("PENDING_MANUAL");
  for (const k of ["q_dropdown", "q_point", "q_line", "q_polygon", "q_classify", "q_line_points", "q_numeric"]) {
    expect(by[k].status, `${k} ${JSON.stringify(by[k])}`).toBe("CORRECT");
  }
  expect(by.q_point.details.distance_m).toBeLessThan(50);
  approx(by.q_polygon.details.iou, 1.0, 1e-6);
  approx(by.q_numeric.details.expected, elev);
  expect(by.q_numeric.details.reference.dataset_id).toBe("demo-synthetic-terrain");
  expect(res.score === 7 && res.max_score === 8 && res.grading_status === "PENDING_REVIEW").toBe(true);
  expect(res.engine_version).toBe(ENGINE_VERSION);

  const v = (await c.post(`/api/v1/attempts/${at.id}/results/verify`)).body;
  expect(v.reproducible).toBe(true);
  expect(v.different_question_ids).toEqual([]);

  // manual review of the open text completes the grading
  const r = (await c.post(`/api/v1/attempts/${at.id}/results/${q.q_text.id}/review`,
    { score: 0.5, comment: "חלקי", reviewer: "מדריך" })).body;
  const rt = r.questions.find((x: Dict) => x.key === "q_text");
  expect(rt.status === "REVIEWED" && rt.score === 0.5 && rt.auto_status === "PENDING_MANUAL").toBe(true);
  expect(r.score === 7.5 && r.grading_status === "COMPLETE").toBe(true);
  // review does not alter the automatic result → still reproducible
  expect((await c.post(`/api/v1/attempts/${at.id}/results/verify`)).body.reproducible).toBe(true);
  const bad = await c.post(`/api/v1/attempts/${at.id}/results/${q.q_dropdown.id}/review`, { score: 1, reviewer: "x" });
  expect(bad.status).toBe(422);
  const tooHigh = await c.post(`/api/v1/attempts/${at.id}/results/${q.q_text.id}/review`, { score: 5, reviewer: "x" });
  expect(tooHigh.status).toBe(422);
});

it("wrong answers are incorrect", async () => {
  const { c, demo } = await demoSetup();
  const [at, q] = await start(c, demo);
  const areaId = demo.area.id;
  await put(c, at, q.q_dropdown, { option_id: "spring" });
  await put(c, at, q.q_point, { feature_id: (await feat(c, at, q.q_point, "POINT (0.03 0.03)", areaId)).id });
  await put(c, at, q.q_numeric, { value: -500, unit: "m" });
  const res = (await c.post(`/api/v1/attempts/${at.id}/submit`, { allow_unconfirmed: true })).body;
  const by = Object.fromEntries(res.questions.map((x: Dict) => [x.key, x]));
  expect(by.q_dropdown.status).toBe("INCORRECT");
  expect(by.q_point.status).toBe("INCORRECT");
  expect(by.q_point.details.distance_m).toBeGreaterThan(500);
  expect(by.q_numeric.status).toBe("INCORRECT");
});

it("submission locks everything and the snapshot is immutable", async () => {
  const { c, demo } = await demoSetup();
  const [at, q] = await answerAllCorrectly(c, demo);
  const fid = (await c.get(`/api/v1/attempts/${at.id}`)).body.answers.find((a: Dict) => a.question_key === "q_point").value.feature_id;
  await c.post(`/api/v1/attempts/${at.id}/submit`, {});
  expect((await c.post(`/api/v1/attempts/${at.id}/submit`, {})).status).toBe(409);
  let r = await c.put(`/api/v1/attempts/${at.id}/answers/${q.q_text.id}`, { value: { text: "y" } });
  expect(r.status).toBe(409);
  expect((await c.patch(`/api/v1/features/${fid}`, { wkt: "POINT (0.04 0.04)" })).status).toBe(409);
  expect((await c.delete(`/api/v1/features/${fid}`)).status).toBe(409);
  expect((await c.get(`/api/v1/features/${fid}`)).body.properties.locked).toBe(true);
  r = await c.post("/api/v1/features", { role: "student_answer", label: "x", wkt: "POINT (0.03 0.03)",
    properties: { attempt_id: at.id, question_key: "q_point" } });
  expect(r.status).toBe(409);

  // a later exercise version does not change the submitted grading
  const body = { name: "v2", simulation_area_id: demo.area.id,
    questions: [{ key: "q_dropdown", type: "dropdown", title: "t", prompt: "p",
      options: [{ id: "x", label: "x" }, { id: "y", label: "y" }], grading: { correct_option_id: "y" } }] };
  expect((await c.post(`/api/v1/exercises/${demo.exercise.id}/versions`, body)).status).toBe(201);
  const res = (await c.get(`/api/v1/attempts/${at.id}/results`)).body;
  expect(res.questions.length === 8 && res.score === 7).toBe(true);
  expect((await c.post(`/api/v1/attempts/${at.id}/results/verify`)).body.reproducible).toBe(true);
});

it("results require submission", async () => {
  const { c, demo } = await demoSetup();
  const [at] = await start(c, demo);
  expect((await c.get(`/api/v1/attempts/${at.id}/results`)).status).toBe(409);
});

it("invalid grading definition rejected at creation", async () => {
  const { c, demo } = await demoSetup();
  const body = { name: "t", simulation_area_id: demo.area.id,
    questions: [{ key: "p", type: "select_point", title: "t", prompt: "p",
      grading: { accepted_point: { lon: 0.03, lat: 0.03 } } }] }; // no tolerance → refused
  const r = await c.post("/api/v1/exercises", body);
  expect(r.status === 422 && r.body.error.code === "invalid_exercise_definition").toBe(true);
  expect(r.body.error.details.join(" ")).toContain("tolerance_m");
});

it("answer with several objects", async () => {
  // Question config "multiple": the answer is several points / polygons; graded together (engine 1.2.0).
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  const body = { name: "רב-אובייקטים", simulation_area_id: areaId, questions: [
    { key: "pts", type: "select_point", title: "שתי נקודות", prompt: "p", multiple: true,
      grading: { accepted_points: [{ lon: 0.03, lat: 0.03 }, { lon: 0.04, lat: 0.04 }], tolerance_m: 20 } },
    { key: "polys", type: "draw_polygon", title: "שני שטחים", prompt: "p", multiple: true,
      grading: { reference_wkt: "MULTIPOLYGON (((0.02 0.02, 0.025 0.02, 0.025 0.025, 0.02 0.025, 0.02 0.02)),"
        + " ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02)))", min_iou: 0.9 } },
    { key: "one", type: "draw_line", title: "קו אחד", prompt: "p",
      grading: { reference_wkt: "LINESTRING (0.02 0.02, 0.03 0.03)", buffer_m: 20, min_coverage: 0.9 } },
  ] };
  let r = await c.post("/api/v1/exercises", body);
  expect(r.status, r.text).toBe(201);
  const at = (await c.post("/api/v1/attempts", { exercise_id: r.body.id, participant_name: "נ" })).body;
  const q = Object.fromEntries(at.exercise_version.questions.map((x: Dict) => [x.key, x]));
  expect(q.pts.config.multiple).toBe(true);

  const p1 = (await feat(c, at, q.pts, "POINT (0.04 0.04)", areaId)).id;
  const p2 = (await feat(c, at, q.pts, "POINT (0.03 0.03001)", areaId)).id;
  await put(c, at, q.pts, { feature_ids: [p1, p2] });
  const a = await feat(c, at, q.polys, "POLYGON ((0.02 0.02, 0.025 0.02, 0.025 0.025, 0.02 0.025, 0.02 0.02))", areaId);
  const b = await feat(c, at, q.polys, "POLYGON ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02))", areaId);
  await put(c, at, q.polys, { feature_ids: [a.id, b.id] });
  // a single-object question refuses several objects
  const l1 = (await feat(c, at, q.one, "LINESTRING (0.02 0.02, 0.03 0.03)", areaId)).id;
  const l2 = (await feat(c, at, q.one, "LINESTRING (0.02 0.021, 0.03 0.031)", areaId)).id;
  r = await c.put(`/api/v1/attempts/${at.id}/answers/${q.one.id}`, { value: { feature_ids: [l1, l2] }, status: "CONFIRMED" });
  expect(r.status).toBe(422);
  await put(c, at, q.one, { feature_ids: [l1] });

  const res = (await c.post(`/api/v1/attempts/${at.id}/submit`, {})).body;
  const by = Object.fromEntries(res.questions.map((x: Dict) => [x.key, x]));
  expect(by.pts.status === "CORRECT" && by.pts.details.missing_points === 0).toBe(true);
  expect(by.polys.status).toBe("CORRECT");
  expect(by.polys.details.pairs.every((p: Dict) => p.iou > 0.99)).toBe(true);
  expect(by.one.status).toBe("CORRECT");
  expect((await c.post(`/api/v1/attempts/${at.id}/results/verify`)).body.reproducible).toBe(true);
});

function lineAndPoints(demo: Demo): [string, string[]] {
  const q = demo.exercise.version.questions.find((x: Dict) => x.key === "q_line_points");
  return [q.config.line_feature_id, q.config.line_point_ids];
}

it("mixed answer: points, lines, polygons", async () => {
  // draw_mixed: any combination of points / lines / polygons, scored per kind (engine 1.3.0).
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  const ref = "GEOMETRYCOLLECTION (POINT (0.03 0.03), LINESTRING (0.02 0.02, 0.03 0.03), "
    + "POLYGON ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02)))";
  const grading = { reference_wkt: ref, points_full_m: 10, points_zero_m: 100, lines_full_m: 10, lines_zero_m: 100,
    polygons_full_iou: 0.9, polygons_zero_iou: 0.2 };
  const body = { name: "משולב", simulation_area_id: areaId, questions: [
    { key: "mix", type: "draw_mixed", title: "t", prompt: "p", grading }] };
  const r = await c.post("/api/v1/exercises", body);
  expect(r.status, r.text).toBe(201);
  const bad = { ...body, questions: [{ ...body.questions[0], grading: { reference_wkt: ref } }] }; // no thresholds
  expect((await c.post("/api/v1/exercises", bad)).status).toBe(422);

  const attempt = async (...wkts: string[]) => {
    const at = (await c.post("/api/v1/attempts", { exercise_id: r.body.id, participant_name: "נ" })).body;
    const q = at.exercise_version.questions[0];
    const ids = [];
    for (const w of wkts) ids.push((await feat(c, at, q, w, areaId)).id);
    await put(c, at, q, { feature_ids: ids });
    return (await c.post(`/api/v1/attempts/${at.id}/submit`, {})).body.questions[0];
  };

  const full = await attempt("POINT (0.03 0.03)", "LINESTRING (0.02 0.02, 0.03 0.03)",
    "POLYGON ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02))");
  expect(full.status).toBe("CORRECT");
  expect(new Set(Object.keys(full.details.kinds))).toEqual(new Set(["points", "lines", "polygons"]));
  const part = await attempt("POINT (0.03 0.03)", "LINESTRING (0.02 0.02, 0.03 0.03)"); // polygon missing
  expect(part.status).toBe("PARTIAL");
  expect(Math.abs(part.score - 2 / 3)).toBeLessThan(1e-6);
});

it("several points on a line and a question per point", async () => {
  const { c, demo } = await demoSetup();
  const areaId = demo.area.id;
  const [lineId, lpIds] = lineAndPoints(demo);
  const opts = [{ id: "a", label: "תלול" }, { id: "b", label: "מתון" }];
  const body = { name: "קו", simulation_area_id: areaId, questions: [
    { key: "pts", type: "point_on_line", title: "t", prompt: "p", line_feature_id: lineId, multiple: true,
      grading: { accepted_feature_ids: lpIds.slice(0, 2), tolerance_m: 50 } },
    { key: "pq", type: "line_point_questions", title: "t", prompt: "p", line_feature_id: lineId,
      given_feature_ids: [lineId],
      point_questions: [{ point_id: lpIds[0], prompt: "שיפוע כאן?", options: opts },
        { point_id: lpIds[1], prompt: "ומה כאן?", options: opts }],
      grading: { correct: { [lpIds[0]]: "a", [lpIds[1]]: "b" }, scoring: "per_point" } },
  ] };
  const r = await c.post("/api/v1/exercises", body);
  expect(r.status, r.text).toBe(201);
  const at = (await c.post("/api/v1/attempts", { exercise_id: r.body.id, participant_name: "נ" })).body;
  const q = Object.fromEntries(at.exercise_version.questions.map((x: Dict) => [x.key, x]));
  expect(q.pq.config.given_feature_ids).toEqual([lineId]);
  const lps = (await c.get(`/api/v1/simulation-areas/${areaId}/features`)).body;
  const wkt = Object.fromEntries(lps.map((f: Dict) => [f.id, f.geometry_wkt]));
  const mine = [];
  for (const i of lpIds.slice(0, 2)) {
    mine.push((await feat(c, at, q.pts, wkt[i], areaId, { parent_feature_id: lineId, snap_to_parent: true,
      properties: { attempt_id: at.id, question_key: "pts", kind: "line_point" } })).id);
  }
  await put(c, at, q.pts, { feature_ids: mine });
  const r2 = await c.put(`/api/v1/attempts/${at.id}/answers/${q.pq.id}`, { value: { answers: { [lpIds[0]]: "a" } }, status: "CONFIRMED" });
  expect(r2.status).toBe(422); // every point must be answered
  await put(c, at, q.pq, { answers: { [lpIds[0]]: "a", [lpIds[1]]: "a" } });
  const res = Object.fromEntries((await c.post(`/api/v1/attempts/${at.id}/submit`, {})).body.questions.map((x: Dict) => [x.key, x]));
  expect(res.pts.status).toBe("CORRECT");
  expect(res.pq.status).toBe("PARTIAL");
  expect(Math.abs(res.pq.score - 0.5)).toBeLessThan(1e-6);
});
