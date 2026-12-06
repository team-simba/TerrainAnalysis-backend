/** M5 backend contract: user geometry CRUD, precision, line points, stable ids. (test_drawing_api.py) */
import { beforeEach, expect, test } from "vitest";
import { getSettings } from "../../src/config.js";
import { approx, geodDist } from "../approx.js";
import { type Client, importFixture, makeClient } from "../helpers.js";

const LINE = "LINESTRING(0.020000 0.020000, 0.030000 0.020000, 0.030000 0.030000)";

let client: Client;
let areaId: string;

beforeEach(async () => {
  client = await makeClient();
  areaId = (await importFixture(client)).simulation_area.id;
});

function create(kw: Record<string, unknown>) {
  return client.post("/api/v1/features", { role: "annotation", label: "x", ...kw });
}

const codes = (msgs: { code: string }[]) => new Set(msgs.map((m) => m.code));

test("coordinate precision round trip", async () => {
  const coords = [[0.0212345678901234, 0.0298765432109876], [0.0333333333333333, 0.0411111111111111],
    [0.0456789012345678, 0.0222222222222222]];
  const wkt = "LINESTRING(" + coords.map(([x, y]) => `${x} ${y}`).join(", ") + ")";
  const f = (await create({ wkt, simulation_area_id: areaId })).body;
  expect(f.geometry_geojson.coordinates).toEqual(coords);
  const again = (await client.get(`/api/v1/features/${f.id}`)).body;
  expect(again.geometry_geojson.coordinates).toEqual(coords);
  expect(again.original_wkt).toBe(wkt);
});

test("self-intersecting polygon saved as drawn", async () => {
  const wkt = "POLYGON((0.02 0.02, 0.03 0.03, 0.03 0.02, 0.02 0.03, 0.02 0.02))";
  const r = await create({ wkt, simulation_area_id: areaId });
  expect(r.status, r.text).toBe(201);
  const f = r.body;
  expect(f.validity).toBe("VALID");
  expect(f.original_wkt).toBe(wkt);
  expect(codes(f.validation_messages).has("self_intersecting_polygon")).toBe(true);
  expect(f.containment).toBe("INSIDE");
});

test("client-supplied id for restore", async () => {
  const fid = "a".repeat(32);
  expect((await create({ id: fid, wkt: "POINT(0.03 0.03)" })).status).toBe(201);
  expect((await create({ id: fid, wkt: "POINT(0.03 0.03)" })).status).toBe(409);
  expect((await client.delete(`/api/v1/features/${fid}`)).status).toBe(204);
  expect((await create({ id: fid, wkt: "POINT(0.03 0.03)" })).status).toBe(201); // redo/undo restore
});

test("line point snapping and along distance", async () => {
  const line = (await create({ wkt: LINE, simulation_area_id: areaId })).body;
  // ~5.5 m north of the first segment, at lon 0.025
  const r = await create({ wkt: "POINT(0.025 0.02005)", parent_feature_id: line.id, snap_to_parent: true,
    simulation_area_id: areaId });
  expect(r.status, r.text).toBe(201);
  const p = r.body;
  const [lon, lat] = p.geometry_geojson.coordinates;
  approx(lon, 0.025, { abs: 1e-9 });
  approx(lat, 0.02, { abs: 1e-9 });
  approx(p.properties.snap_offset_m, geodDist(0.025, 0.02005, 0.025, 0.02), { rel: 1e-3 });
  approx(p.properties.distance_along_m, geodDist(0.02, 0.02, 0.025, 0.02), { rel: 1e-6 });
  expect(p.properties.kind).toBe("line_point");
  expect(p.properties.sequence).toBe(1);
  expect(p.parent_feature_id).toBe(line.id);

  // second point on the second segment → sequence 2, along = seg1 + part of seg2
  const p2 = (await create({ wkt: "POINT(0.03 0.025)", parent_feature_id: line.id, snap_to_parent: true })).body;
  const seg1 = geodDist(0.02, 0.02, 0.03, 0.02);
  const part = geodDist(0.03, 0.02, 0.03, 0.025);
  expect(p2.properties.sequence).toBe(2);
  approx(p2.properties.distance_along_m, seg1 + part, { rel: 1e-6 });

  const kids = (await client.get(`/api/v1/features?parent_feature_id=${line.id}`)).body;
  expect(new Set(kids.map((k: any) => k.id))).toEqual(new Set([p.id, p2.id]));
});

test("line point too far and bad parent", async () => {
  const line = (await create({ wkt: LINE })).body;
  let r = await create({ wkt: "POINT(0.025 0.025)", parent_feature_id: line.id, snap_to_parent: true });
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("too_far_from_line");
  const poly = (await create({ wkt: "POLYGON((0.02 0.02, 0.03 0.02, 0.03 0.03, 0.02 0.02))" })).body;
  r = await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: poly.id, snap_to_parent: true });
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("parent_not_line");
});

test("line point on imported reference line", async () => {
  const feats = (await client.get(`/api/v1/simulation-areas/${areaId}/features`)).body;
  const ref = feats.find((f: any) => f.label === "ציר תנועה ראשי");
  const r = await create({ wkt: "POINT(0.025 0.025)", parent_feature_id: ref.id, snap_to_parent: true });
  expect(r.status).toBe(201);
});

test("line point limit", async () => {
  getSettings().maxLinePointsPerLine = 2;
  const line = (await create({ wkt: LINE })).body;
  for (const lon of [0.021, 0.022]) {
    expect((await create({ wkt: `POINT(${lon} 0.02)`, parent_feature_id: line.id, snap_to_parent: true })).status).toBe(201);
  }
  const r = await create({ wkt: "POINT(0.023 0.02)", parent_feature_id: line.id, snap_to_parent: true });
  expect(r.status).toBe(409);
});

test("line edit flags line points and drag re-snaps", async () => {
  const line = (await create({ wkt: LINE })).body;
  const p = (await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: line.id, snap_to_parent: true })).body;
  // move the line away – the point is flagged, not moved
  await client.patch(`/api/v1/features/${line.id}`, { wkt: "LINESTRING(0.02 0.021, 0.03 0.021)" });
  const after = (await client.get(`/api/v1/features/${p.id}`)).body;
  expect(after.geometry_geojson.coordinates).toEqual(p.geometry_geojson.coordinates);
  expect(codes(after.validation_messages).has("off_parent_line")).toBe(true);
  // dragging the line point re-snaps it to the (new) line and clears the flag on next line edit
  const r = await client.patch(`/api/v1/features/${p.id}`, { wkt: "POINT(0.026 0.0211)", snap_tolerance_m: 50 });
  expect(r.status, r.text).toBe(200);
  approx(r.body.geometry_geojson.coordinates[1], 0.021, { abs: 1e-9 });
  await client.patch(`/api/v1/features/${line.id}`, { label: "renamed" });
  await client.patch(`/api/v1/features/${line.id}`, { wkt: "LINESTRING(0.02 0.021, 0.03 0.021, 0.031 0.025)" });
  const final = (await client.get(`/api/v1/features/${p.id}`)).body;
  expect(codes(final.validation_messages).has("off_parent_line")).toBe(false);
});

test("delete line cascades to line points", async () => {
  const line = (await create({ wkt: LINE })).body;
  const p = (await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: line.id, snap_to_parent: true })).body;
  expect((await client.delete(`/api/v1/features/${line.id}`)).status).toBe(204);
  expect((await client.get(`/api/v1/features/${p.id}`)).status).toBe(404);
});

test("properties patch keeps line point metadata", async () => {
  const line = (await create({ wkt: LINE })).body;
  const p = (await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: line.id, snap_to_parent: true })).body;
  const r = (await client.patch(`/api/v1/features/${p.id}`, { properties: { sequence: 7 } })).body;
  expect(r.properties.kind).toBe("line_point");
  expect(r.properties.sequence).toBe(7);
  expect("distance_along_m" in r.properties).toBe(true);
});

test("unsnapped line point off the line is flagged, not moved", async () => {
  const line = (await create({ wkt: LINE })).body;
  const r = await create({ wkt: "POINT(0.025 0.0201)", parent_feature_id: line.id, properties: { kind: "line_point" } });
  expect(r.status).toBe(201);
  const p = r.body;
  expect(p.geometry_geojson.coordinates).toEqual([0.025, 0.0201]);
  expect(codes(p.validation_messages).has("off_parent_line")).toBe(true);
});

test("line point only on a line in the same layer", async () => {
  const layer = async (name: string) =>
    (await client.post(`/api/v1/simulation-areas/${areaId}/layers`, { name })).body.id as string;
  const L1 = await layer("א");
  const L2 = await layer("ב");
  const line = (await create({ wkt: LINE, simulation_area_id: areaId, properties: { layer_id: L1 } })).body;
  const other = await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: line.id, snap_to_parent: true,
    simulation_area_id: areaId, properties: { layer_id: L2 } });
  expect(other.status).toBe(422);
  expect(other.body.error.code).toBe("line_point_other_layer");
  const none = await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: line.id, snap_to_parent: true,
    simulation_area_id: areaId });
  expect(none.status).toBe(422);
  const same = await create({ wkt: "POINT(0.025 0.02)", parent_feature_id: line.id, snap_to_parent: true,
    simulation_area_id: areaId, properties: { layer_id: L1 } });
  expect(same.status, same.text).toBe(201);
});
