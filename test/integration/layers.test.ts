/** Layers: named groups of objects per area; membership via properties.layer_id. (test_layers.py) */
import { beforeEach, expect, test } from "vitest";
import { type Client, makeClient } from "../helpers.js";

let client: Client;
let areaId: string;

beforeEach(async () => {
  client = await makeClient();
  areaId = (await client.post("/api/v1/demo/setup")).body.simulation_area.id;
});

function feature(props: Record<string, unknown>) {
  return client.post("/api/v1/features", { role: "annotation", label: "נ", wkt: "POINT (0.03 0.03)",
    simulation_area_id: areaId, properties: props });
}

const names = async (base: string) => (await client.get(base)).body.map((x: any) => x.name);

test("layer CRUD and membership", async () => {
  const base = `/api/v1/simulation-areas/${areaId}/layers`;
  const first = (await client.get(base)).body;
  expect(first.map((x: any) => x.name)).toEqual(["שכבה 1"]); // every area starts with a default layer
  expect(first[0].style.color && first[0].style.fill).toBeTruthy();
  const a = (await client.post(base, { name: "דרכים" })).body;
  const b = (await client.post(base, { name: "מים" })).body;
  expect(await names(base)).toEqual(["שכבה 1", "דרכים", "מים"]);
  // each new layer gets its own look; any of it can be changed
  const styles = (await client.get(base)).body.map((x: any) => x.style);
  expect(new Set(styles.map((st: any) => `${st.color}|${st.fill}`)).size).toBe(3);
  const custom = { color: "#ff0000", fill: "cross", opacity: 0.6, line: "dashed", width: 4 };
  expect((await client.patch(`/api/v1/layers/${a.id}`, { style: custom })).body.style).toEqual(custom);
  const bad = { ...custom, fill: "stars" };
  expect((await client.patch(`/api/v1/layers/${a.id}`, { style: bad })).status).toBe(422);
  expect((await client.post(base, { name: "מים" })).status).toBe(409); // unique per area
  expect((await client.patch(`/api/v1/layers/${b.id}`, { name: "מקורות מים" })).body.name).toBe("מקורות מים");

  const f = (await feature({ layer_id: a.id })).body;
  expect(f.properties.layer_id).toBe(a.id);
  const moved = (await client.patch(`/api/v1/features/${f.id}`, { properties: { layer_id: b.id } })).body;
  expect(moved.properties.layer_id).toBe(b.id);
  expect((await feature({ layer_id: "nope" })).status).toBe(422);

  expect((await client.delete(`/api/v1/layers/${b.id}`)).status).toBe(204);
  // deleting a layer moves its objects to another layer (default: the first one) – never "no layer"
  const again = (await client.get(`/api/v1/features/${f.id}`)).body;
  expect(again.properties.layer_id).toBe(first[0].id);
  expect(await names(base)).toEqual(["שכבה 1", "דרכים"]);
  const g = (await feature({ layer_id: first[0].id })).body;
  expect((await client.delete(`/api/v1/layers/${first[0].id}?move_to=nope`)).status).toBe(422);
  expect((await client.delete(`/api/v1/layers/${first[0].id}?move_to=${a.id}`)).status).toBe(204);
  expect((await client.get(`/api/v1/features/${g.id}`)).body.properties.layer_id).toBe(a.id);
});

test("a layer of another area is refused", async () => {
  const other = (await client.post("/api/v1/demo/setup")).body.simulation_area.id;
  const foreign = (await client.post(`/api/v1/simulation-areas/${other}/layers`, { name: "x" })).body;
  expect((await feature({ layer_id: foreign.id })).status).toBe(422);
});

test("undo of a delete survives a deleted layer", async () => {
  await client.get(`/api/v1/simulation-areas/${areaId}/layers`); // "שכבה 1" exists, so "זמני" is not the last layer
  const layer = (await client.post(`/api/v1/simulation-areas/${areaId}/layers`, { name: "זמני" })).body;
  const f = (await feature({ layer_id: layer.id })).body;
  await client.delete(`/api/v1/features/${f.id}`);
  await client.delete(`/api/v1/layers/${layer.id}`);
  const r = await client.post("/api/v1/features", {
    id: f.id, role: "annotation", label: f.label, wkt: f.geometry_wkt, simulation_area_id: areaId,
    properties: f.properties,
    restore: { original_wkt: f.original_wkt, source_crs: "EPSG:4326", import_batch_id: null, source_sheet: null,
      source_row: null },
  });
  expect(r.status, r.text).toBe(201);
  expect("layer_id" in r.body.properties).toBe(false);
});

test("the last layer cannot be deleted", async () => {
  const base = `/api/v1/simulation-areas/${areaId}/layers`;
  const only = (await client.get(base)).body;
  expect(only.length).toBe(1);
  const r = await client.delete(`/api/v1/layers/${only[0].id}`);
  expect(r.status).toBe(409);
  expect(r.body.error.code).toBe("last_layer");
  const extra = (await client.post(base, { name: "נוספת" })).body;
  expect((await client.delete(`/api/v1/layers/${only[0].id}`)).status).toBe(204); // fine while another layer exists
  expect((await client.delete(`/api/v1/layers/${extra.id}`)).status).toBe(409); // now it is the last one
});
