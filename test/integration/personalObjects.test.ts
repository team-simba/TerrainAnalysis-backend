/**
 * Personal objects (D-069): drawings and layers belong to the device that made them; shared data stays shared.
 * (test_personal_objects.py)
 */
import { beforeEach, expect, test } from "vitest";
import { personalObjectsPerDevice } from "../../src/db/migrate.js";
import { rawCol } from "../../src/db/mongo.js";
import { type Client, makeClient } from "../helpers.js";

const PHONE = { "X-TA-Client": "phone-0000-1111" };
const LAPTOP = { "X-TA-Client": "laptop-2222-3333" };
const POINT = "POINT (0.03 0.03)";
const LINE = "LINESTRING (0.02 0.02, 0.04 0.02)";

let client: Client;
let areaId: string;

beforeEach(async () => {
  client = await makeClient();
  areaId = (await client.post("/api/v1/demo/setup")).body.simulation_area.id;
});

function draw(headers: Record<string, string>, wkt = POINT, props: Record<string, unknown> = {}) {
  return client.post("/api/v1/features", { role: "annotation", label: "שלי", wkt, simulation_area_id: areaId,
    properties: props }).set(headers);
}

async function ids(headers: Record<string, string>): Promise<Set<string>> {
  const r = await client.get(`/api/v1/simulation-areas/${areaId}/features`).set(headers);
  return new Set(r.body.map((f: any) => f.id));
}

test("drawings are per device", async () => {
  const sharedBefore = await ids(PHONE); // imported DEMO objects + boundary: seen by everyone
  expect(sharedBefore).toEqual(await ids(LAPTOP));
  const mine = (await draw(LAPTOP)).body;
  expect((await ids(LAPTOP)).has(mine.id)).toBe(true);
  expect((await ids(PHONE)).has(mine.id)).toBe(false); // first visit from the phone: nothing of the laptop's
  expect((await client.get("/api/v1/features").set(PHONE)).body.every((f: any) => f.id !== mine.id)).toBe(true);
  // another device can neither read, change nor delete it
  expect((await client.get(`/api/v1/features/${mine.id}`).set(PHONE)).status).toBe(404);
  expect((await client.patch(`/api/v1/features/${mine.id}`, { label: "x" }).set(PHONE)).status).toBe(404);
  expect((await client.delete(`/api/v1/features/${mine.id}`).set(PHONE)).status).toBe(404);
  expect((await client.patch(`/api/v1/features/${mine.id}`, { label: "x" }).set(LAPTOP)).status).toBe(200);
  // a line point cannot be hung on another device's line
  const line = (await draw(LAPTOP, LINE)).body;
  const r = await client.post("/api/v1/features", {
    role: "annotation", label: "נק", wkt: "POINT (0.03 0.02)", simulation_area_id: areaId,
    parent_feature_id: line.id, snap_to_parent: true, properties: { kind: "line_point" },
  }).set(PHONE);
  expect(r.status).toBe(404);
  expect((await client.delete(`/api/v1/features/${mine.id}`).set(LAPTOP)).status).toBe(204);
});

test("exam material stays shared", async () => {
  const q = (await client.post("/api/v1/features", { role: "reference", label: "שאלה", wkt: POINT,
    simulation_area_id: areaId, properties: { question_object: true } }).set(LAPTOP)).body;
  const sketch = (await draw(LAPTOP, POINT, { admin_sketch: "object" })).body;
  const phone = await ids(PHONE);
  expect(phone.has(q.id) && phone.has(sketch.id)).toBe(true);
});

test("layers are per device", async () => {
  const base = `/api/v1/simulation-areas/${areaId}/layers`;
  const laptop = (await client.get(base).set(LAPTOP)).body;
  expect(laptop.map((x: any) => x.name)).toEqual(["שכבה 1"]);
  expect(laptop[0].shared).toBe(false);
  const roads = (await client.post(base, { name: "דרכים" }).set(LAPTOP)).body;
  const phone = (await client.get(base).set(PHONE)).body;
  expect(phone.map((x: any) => x.name)).toEqual(["שכבה 1"]); // its own default layer, none of the laptop's
  expect(phone[0].id).not.toBe(laptop[0].id);
  expect((await client.post(base, { name: "דרכים" }).set(PHONE)).status).toBe(201); // names are per device
  expect((await client.patch(`/api/v1/layers/${roads.id}`, { name: "x" }).set(PHONE)).status).toBe(404);
  expect((await client.delete(`/api/v1/layers/${roads.id}`).set(PHONE)).status).toBe(404);
  // a drawing may only go to a layer this device sees
  expect((await draw(PHONE, POINT, { layer_id: roads.id })).status).toBe(422);
  expect((await draw(LAPTOP, POINT, { layer_id: roads.id })).status).toBe(201);
});

test("shared instructor layers", async () => {
  const base = `/api/v1/simulation-areas/${areaId}/layers`;
  const examLayer = (await client.post(`${base}?scope=shared`, { name: "מבחן" }).set(LAPTOP)).body;
  expect(examLayer.shared).toBe(true);
  const token = client.headers["X-Admin-Token"]; // a trainee: reads shared layers, cannot change them
  delete client.headers["X-Admin-Token"];
  try {
    const shared = (await client.get(`${base}?scope=shared`).set(PHONE)).body.map((x: any) => x.id);
    expect(shared).toContain(examLayer.id);
    const own = (await client.get(base).set(PHONE)).body.map((x: any) => x.id);
    expect(own).not.toContain(examLayer.id);
    expect((await client.post(`${base}?scope=shared`, { name: "y" }).set(PHONE)).status).toBe(401);
    expect((await client.patch(`/api/v1/layers/${examLayer.id}`, { name: "y" }).set(PHONE)).status).toBe(401);
  } finally {
    client.headers["X-Admin-Token"] = token;
  }
});

test("invalid device id rejected", async () => {
  expect((await draw({ "X-TA-Client": "bad id!" })).status).toBe(400);
});

test("upgrade removes old shared drawings", async () => {
  // Data from before D-069: drawings and layers without an owner are removed; exam layers become shared.
  const features = rawCol("geo_features");
  const layers = rawCol("layers");
  const q = (await client.post("/api/v1/features", { role: "reference", label: "שאלה", wkt: POINT,
    simulation_area_id: areaId, properties: { question_object: true } })).body;
  const old = (await draw({})).body;
  await features.updateMany({ _id: old.id }, { $unset: { owner_id: "" } });
  await layers.insertMany([
    { _id: "old-exam-layer", simulation_area_id: areaId, name: "מבחן", position: 0 },
    { _id: "old-own-layer", simulation_area_id: areaId, name: "שלי", position: 1 },
  ]);
  await features.updateOne({ _id: q.id }, { $set: { "properties.layer_id": "old-exam-layer" } });
  const imported = (await client.get(`/api/v1/simulation-areas/${areaId}/features`)).body
    .filter((f: any) => f.import_batch_id)
    .map((f: any) => f.id);
  expect(imported.length).toBeGreaterThan(0);

  const out = await personalObjectsPerDevice(false);
  expect(out.features).toBe(1);
  expect(out.shared_layers).toBe(1);
  expect(await features.findOne({ _id: old.id })).toBeNull();
  expect(await features.findOne({ _id: q.id })).not.toBeNull();
  for (const i of imported) expect(await features.findOne({ _id: i })).not.toBeNull(); // imported data untouched
  expect((await layers.findOne({ _id: "old-exam-layer" }))!.owner_id).toBe("shared");
  expect(await layers.findOne({ _id: "old-own-layer" })).toBeNull();
  expect(await personalObjectsPerDevice(false)).toEqual({ features: 0, layers: 0, shared_layers: 0 });
});
