/** Instructor deletions of areas and maps: complete, protected, and recoverable (port of test_admin_delete.py). */
import { expect, it } from "vitest";
import { makeClient, type Client } from "../helpers.js";

type Dict = Record<string, any>;
const H = "X-Admin-Token";

async function areaWithSubmission(c: Client): Promise<[Dict, Dict, Dict]> {
  const area = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  const ex = (await c.get("/api/v1/exercises").query({ simulation_area_id: area.id })).body[0];
  const at = (await c.post("/api/v1/attempts", { exercise_id: ex.id, participant_name: "נ" })).body;
  await c.post(`/api/v1/attempts/${at.id}/submit`, { allow_unconfirmed: true });
  return [area, ex, at];
}

it("delete area removes everything and is recoverable", async () => {
  const c = await makeClient();
  const [area, ex, at] = await areaWithSubmission(c);
  const other = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  const imp = (await c.get(`/api/v1/admin/areas/${area.id}/impact`)).body;
  expect(imp.features > 0 && imp.exercises === 1 && imp.attempts === 1).toBe(true);

  const token = c.headers[H];
  delete c.headers[H];
  expect((await c.delete(`/api/v1/admin/areas/${area.id}`)).status).toBe(401);
  c.headers[H] = token;

  const r = await c.delete(`/api/v1/admin/areas/${area.id}`);
  expect(r.status, r.text).toBe(200);
  expect(r.body.safety_backup).toContain("before-delete-area");
  let ids = (await c.get("/api/v1/simulation-areas")).body.map((a: Dict) => a.id);
  expect(ids).not.toContain(area.id);
  expect(ids).toContain(other.id);
  expect((await c.get(`/api/v1/exercises/${ex.id}`)).status).toBe(404);
  expect((await c.get(`/api/v1/attempts/${at.id}`)).status).toBe(404);
  expect((await c.get("/api/v1/features").query({ simulation_area_id: area.id })).body).toEqual([]);
  // the other area is untouched
  expect((await c.get(`/api/v1/simulation-areas/${other.id}/features`)).body.length).toBeGreaterThan(0);

  // recoverable from the automatic safety backup
  await c.post(`/api/v1/admin/backups/${r.body.safety_backup}/restore`);
  ids = (await c.get("/api/v1/simulation-areas")).body.map((a: Dict) => a.id);
  expect(ids).toContain(area.id);
  expect((await c.get(`/api/v1/attempts/${at.id}`)).status).toBe(200);
  expect((await c.delete("/api/v1/admin/areas/nope")).status).toBe(404);
});

it("delete dataset moves files and unlinks areas", async () => {
  const c = await makeClient();
  const area = (await c.post("/api/v1/demo/setup")).body.simulation_area;
  const dsId = area.dataset_id;
  expect(dsId).toBeTruthy();
  const imp = (await c.get(`/api/v1/admin/datasets/${dsId}/impact`)).body;
  expect(imp.areas).toContain(area.name);
  expect(imp.folder).toBeTruthy();
  const r = await c.delete(`/api/v1/admin/datasets/${dsId}`);
  expect(r.status, r.text).toBe(200);
  expect(r.body.files_moved_to.startsWith("_deleted")).toBe(true);
  expect((await c.get("/api/v1/datasets")).body.map((d: Dict) => d.id)).not.toContain(dsId);
  const a2 = (await c.get("/api/v1/simulation-areas")).body.find((a: Dict) => a.id === area.id);
  expect(a2.dataset_id).toBeNull();
  // a rescan does not resurrect the deleted map from the _deleted folder
  await c.post("/api/v1/datasets/scan");
  expect((await c.get("/api/v1/datasets")).body.map((d: Dict) => d.id)).not.toContain(dsId);
});
