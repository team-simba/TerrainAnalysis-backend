/** Exam access: one attempt per personal number (resumed, never duplicated) and password-locked exams. */
import { expect, it } from "vitest";
import { makeClient, type Client } from "../helpers.js";

type Dict = Record<string, any>;
const H = "X-Admin-Token";
const POLY_REF = "POLYGON ((0.02 0.02, 0.03 0.02, 0.03 0.03, 0.02 0.03, 0.02 0.02))";

async function examSetup() {
  const c = await makeClient();
  const area = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  const q = { key: "poly", type: "draw_polygon", title: "שטח", prompt: "סמנו את השטח", points: 10,
    grading: { reference_wkt: POLY_REF, min_iou: 0.5 } };
  const r = await c.post("/api/v1/exercises", { name: "מבחן", simulation_area_id: area.id, questions: [q] });
  expect(r.status, r.text).toBe(201);
  return { c, exam: r.body as Dict };
}

function _start(c: Client, exam: Dict, name = "ישראל ישראלי", number = "1234567", kw: Dict = {}) {
  return c.post("/api/v1/attempts", { exercise_id: exam.id, participant_name: name, participant_number: number, ...kw });
}

it("personal number resumes the open attempt", async () => {
  const { c, exam } = await examSetup();
  const first = await _start(c, exam);
  expect(first.status).toBe(201);
  // the same personal number with a different (or mistyped) name continues the same attempt
  const again = await _start(c, exam, "ישראל");
  expect(again.status === 200 && again.body.id === first.body.id && again.body.resumed).toBe(true);
  expect(first.body.resumed).toBe(false);
  const other = await _start(c, exam, undefined, "7654321");
  expect(other.status === 201 && other.body.id !== first.body.id).toBe(true);
  const rows = (await c.get(`/api/v1/attempts?exercise_id=${exam.id}`)).body;
  expect(rows.map((r: Dict) => r.participant_number).sort()).toEqual(["1234567", "7654321"]);
  // after submitting, the same number cannot open a second attempt
  expect((await c.post(`/api/v1/attempts/${first.body.id}/submit`, { allow_unconfirmed: true })).status).toBe(200);
  const blocked = await _start(c, exam);
  expect(blocked.status === 409 && blocked.body.error.code === "already_submitted").toBe(true);
});

it("locked exam needs its password", async () => {
  const { c, exam } = await examSetup();
  let r = await c.patch(`/api/v1/admin/exercises/${exam.id}`, { access_password: "ab" });
  expect(r.status).toBe(422); // too short
  r = await c.patch(`/api/v1/admin/exercises/${exam.id}`, { access_password: "sod-1234" });
  expect(r.status === 200 && r.body.locked === true).toBe(true);
  // the instructor can look the password up (list and detail); trainees never see it
  expect(r.body.access_password).toBe("sod-1234");
  expect((await c.get(`/api/v1/exercises/${exam.id}`)).body.access_password).toBe("sod-1234");
  const token = c.headers[H]; // a trainee
  delete c.headers[H];
  try {
    expect((await c.get(`/api/v1/exercises/${exam.id}`)).body.locked).toBe(true);
    expect((await c.get(`/api/v1/exercises/${exam.id}`)).body.access_password).toBeNull();
    expect((await c.get("/api/v1/exercises")).text).not.toContain("sod-1234");
    expect((await _start(c, exam)).body.error.code).toBe("exam_locked");
    expect((await _start(c, exam, undefined, undefined, { password: "wrong" })).body.error.code).toBe("wrong_exam_password");
    const ok = await _start(c, exam, undefined, undefined, { password: "sod-1234" });
    expect(ok.status).toBe(201);
    // resuming needs it too
    expect((await _start(c, exam)).status).toBe(403);
    expect((await _start(c, exam, undefined, undefined, { password: "sod-1234" })).body.id).toBe(ok.body.id);
    // only the instructor changes it
    expect((await c.patch(`/api/v1/admin/exercises/${exam.id}`, { access_password: "" })).status).toBe(401);
  } finally {
    c.headers[H] = token;
  }
  r = await c.patch(`/api/v1/admin/exercises/${exam.id}`, { access_password: "" });
  expect(r.body.locked).toBe(false);
  expect((await _start(c, exam, undefined, "999")).status).toBe(201);
});

it("measuring can be switched off per exam", async () => {
  const { c, exam } = await examSetup();
  expect((await c.get(`/api/v1/exercises/${exam.id}`)).body.version.allow_measure).toBe(true);
  const body = (await c.get(`/api/v1/exercises/${exam.id}?include_grading=true`)).body;
  const q = body.version.questions[0];
  const next = { name: body.name, simulation_area_id: body.simulation_area_id, allow_measure: false,
    questions: [{ key: q.key, type: q.type, title: q.title, prompt: q.prompt, points: q.points, grading: q.grading }] };
  const r = await c.post(`/api/v1/exercises/${exam.id}/versions`, next);
  expect(r.status, r.text).toBe(201);
  expect(r.body.version.allow_measure).toBe(false);
  expect((await _start(c, exam)).body.exercise_version.allow_measure).toBe(false);
});
