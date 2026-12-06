/** Everything is editable and deletable – imported objects and the simulation boundary included. (test_editable_imports.py) */
import { beforeEach, expect, test } from "vitest";
import { type Client, importFixture, makeClient } from "../helpers.js";

let client: Client;

beforeEach(async () => {
  client = await makeClient();
});

const area = async () => (await importFixture(client)).simulation_area;
const features = async (areaId: string) => (await client.get(`/api/v1/simulation-areas/${areaId}/features`)).body as any[];
const ring = (x0: number, y0: number, x1: number, y1: number) =>
  `POLYGON((${x0} ${y0}, ${x1} ${y0}, ${x1} ${y1}, ${x0} ${y1}, ${x0} ${y0}))`;
const areaById = async (id: string) => (await client.get("/api/v1/simulation-areas")).body.find((a: any) => a.id === id);

test("an imported feature edit keeps its provenance", async () => {
  const a = await area();
  const ref = (await features(a.id)).find((f) => f.role === "reference" && f.geometry_type === "Point");
  const r = await client.patch(`/api/v1/features/${ref.id}`, { wkt: "POINT(0.04 0.03)", label: "שונה" });
  expect(r.status, r.text).toBe(200);
  const f = r.body;
  expect(f.label).toBe("שונה");
  expect(f.geometry_geojson.coordinates).toEqual([0.04, 0.03]);
  expect(f.source_row).toBe(ref.source_row);
  expect(f.import_batch_id).toBe(ref.import_batch_id);
  expect(f.properties.edited_after_import).toBe(true);
  expect(f.properties.imported_wkt).toBe(ref.original_wkt);
  expect(f.properties.imported_label).toBe(ref.label);
});

test("an imported feature delete and restore", async () => {
  const a = await area();
  const feats = await features(a.id);
  const ref = feats.find((f) => f.role === "reference" && f.validity === "VALID");
  expect((await client.delete(`/api/v1/features/${ref.id}`)).status).toBe(204);
  let r = await client.post("/api/v1/features", {
    id: ref.id, role: "reference", label: ref.label, wkt: ref.geometry_wkt, simulation_area_id: a.id,
    restore: { original_wkt: ref.original_wkt, source_crs: ref.source_crs, import_batch_id: ref.import_batch_id,
      source_sheet: ref.source_sheet, source_row: ref.source_row },
  });
  expect(r.status, r.text).toBe(201);
  const back = r.body;
  for (const k of ["id", "original_wkt", "source_row", "source_sheet", "import_batch_id", "containment"]) {
    expect(back[k], k).toEqual(ref[k]);
  }

  // an imported INVALID row can be deleted too, and restored as it was (no geometry, flagged)
  const bad = feats.find((f) => f.validity === "INVALID");
  expect((await client.delete(`/api/v1/features/${bad.id}`)).status).toBe(204);
  r = await client.post("/api/v1/features", {
    id: bad.id, role: bad.role, label: bad.label, wkt: "", simulation_area_id: a.id,
    restore: { original_wkt: bad.original_wkt, source_row: bad.source_row, source_sheet: bad.source_sheet,
      import_batch_id: bad.import_batch_id, validation_messages: bad.validation_messages },
  });
  expect(r.status, r.text).toBe(201);
  expect(r.body.validity).toBe("INVALID");
  expect(r.body.geometry_wkt).toBeNull();
  expect(r.body.original_wkt).toBe(bad.original_wkt);
});

test("a boundary edit updates the area and containment", async () => {
  const a = await area();
  const bnd = (await features(a.id)).find((f) => f.role === "simulation_boundary");
  const [x0, y0, x1, y1] = a.bbox;
  const mx = (x0 + x1) / 2;
  // shrink to the western half: objects in the east become OUTSIDE
  const r = await client.patch(`/api/v1/features/${bnd.id}`, { wkt: ring(x0, y0, mx, y1) });
  expect(r.status, r.text).toBe(200);
  const a2 = await areaById(a.id);
  expect(Math.abs(a2.bbox[2] - mx)).toBeLessThan(1e-9);
  expect(a2.area_m2).toBeLessThan(a.area_m2);
  const after = await features(a.id);
  const east = (await client.post("/api/v1/features", { role: "annotation", label: "מזרח",
    wkt: `POINT(${(mx + x1) / 2} ${(y0 + y1) / 2})`, simulation_area_id: a.id })).body;
  expect(east.containment).toBe("OUTSIDE");
  expect(after.some((f) => f.role === "reference" && f.geometry_wkt && f.containment !== "INSIDE")).toBe(true);

  // invalid boundaries are refused, never repaired; the area is unchanged
  for (const wkt of ["LINESTRING(0.01 0.01, 0.05 0.01, 0.05 0.05)", "POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))"]) {
    expect((await client.patch(`/api/v1/features/${bnd.id}`, { wkt })).status).toBe(422);
  }
  const a3 = await areaById(a.id);
  expect(a3.bbox).toEqual(a2.bbox);
});

test("boundary delete and recreate", async () => {
  const a = await area();
  const bnd = (await features(a.id)).find((f) => f.role === "simulation_boundary");
  expect((await client.delete(`/api/v1/features/${bnd.id}`)).status).toBe(204);
  const feats = await features(a.id);
  expect(feats.every((f) => f.role !== "simulation_boundary")).toBe(true);
  expect(new Set(feats.map((f) => f.containment))).toEqual(new Set(["UNKNOWN"]));
  expect(await areaById(a.id)).toBeTruthy(); // area kept
  const p = (await client.post("/api/v1/features", { role: "annotation", label: "n", wkt: "POINT(0.03 0.03)",
    simulation_area_id: a.id })).body;
  expect(p.containment).toBe("UNKNOWN");

  // undo: the boundary comes back with the same id and containment is restored
  const r = await client.post("/api/v1/features", {
    id: bnd.id, role: "simulation_boundary", label: bnd.label, wkt: bnd.geometry_wkt, simulation_area_id: a.id,
    restore: { original_wkt: bnd.original_wkt },
  });
  expect(r.status, r.text).toBe(201);
  expect(r.body.original_wkt).toBe(bnd.original_wkt);
  const again = Object.fromEntries((await features(a.id)).map((f) => [f.id, f]));
  expect(again[p.id].containment).toBe("INSIDE");
  // only one boundary per area
  const dup = await client.post("/api/v1/features", { role: "simulation_boundary", label: "x",
    wkt: bnd.geometry_wkt, simulation_area_id: a.id });
  expect(dup.status).toBe(409);
});
