/** Import example workbook (the template tests of tests/integration/test_measure_and_demo.py). */
import request from "supertest";
import { expect, test } from "vitest";

import { fromGeoJson, polygon, readWkt } from "../../src/services/geometry/core.js";
import { sampleObjects } from "../../src/services/imports/template.js";
import { type Client, makeClient } from "../helpers.js";

/** GET returning the raw bytes */
function getBytes(c: Client, url: string) {
  const t = request(c.app).get(url);
  for (const [k, v] of Object.entries(c.headers)) t.set(k, v);
  return t.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (d: Buffer) => chunks.push(d));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });
}

function upload(c: Client, buf: Buffer, name: string) {
  const t = request(c.app).post("/api/v1/imports/upload");
  for (const [k, v] of Object.entries(c.headers)) t.set(k, v);
  return t.attach("file", buf, { filename: name, contentType: "application/octet-stream" });
}

test("import template is importable", async () => {
  const client = await makeClient();
  const r = await getBytes(client, "/api/v1/imports/template");
  expect(r.status).toBe(200);
  expect((r.body as Buffer).subarray(0, 2).toString()).toBe("PK");
  expect(r.headers["content-disposition"]).toContain("filename*=UTF-8''");
  expect(r.headers["content-disposition"]).toBe(
    "attachment; filename=\"example.xlsx\"; filename*=UTF-8''" +
      "%D7%93%D7%95%D7%92%D7%9E%D7%94_%D7%99%D7%99%D7%91%D7%95%D7%90_%D7%90%D7%96%D7%95%D7%A8_" +
      "%D7%A1%D7%99%D7%9E%D7%95%D7%9C%D7%A6%D7%99%D7%94.xlsx",
  );
  const up = (await upload(client, r.body as Buffer, "t.xlsx")).body;
  expect(up.sheets.map((s: { name: string }) => s.name)).toEqual(["אובייקטים", "הסבר"]);
  const pv = (
    await client.post("/api/v1/imports/preview", { token: up.token, source_crs: "EPSG:4326", crs_confirmed: true })
  ).body;
  expect(pv.can_commit).toBe(true);
  expect(pv.boundary_converted_from_linestring).toBe(true);
  expect(new Set(pv.rows.filter((x: { is_boundary: boolean }) => !x.is_boundary).map((x: { containment: string }) => x.containment))).toEqual(
    new Set(["INSIDE"]),
  );
});

test("import template for an area matches its boundary", async () => {
  const client = await makeClient();
  const area = (await client.post("/api/v1/demo/setup")).body.simulation_area;
  const r = await getBytes(client, `/api/v1/imports/template?area_id=${area.id}`);
  expect(r.status).toBe(200);
  const up = (await upload(client, r.body as Buffer, "t.xlsx")).body;
  const pv = (
    await client.post("/api/v1/imports/preview", { token: up.token, source_crs: "EPSG:4326", crs_confirmed: true })
  ).body;
  expect(pv.can_commit).toBe(true);
  const src = readWkt(area.geometry_wkt);
  const got = fromGeoJson(pv.boundary_geojson);
  expect(got.symDifference(src).getArea()).toBeLessThan(1e-10);
  const others = pv.rows.filter((x: { is_boundary: boolean }) => !x.is_boundary);
  expect(others.length).toBe(3);
  expect(new Set(others.map((x: { containment: string }) => x.containment))).toEqual(new Set(["INSIDE"]));
  expect((await client.get("/api/v1/imports/template?area_id=nope")).status).toBe(404);
});

test("template samples inside a concave boundary", () => {
  const uShape = polygon([[0, 0], [3, 0], [3, 3], [2, 3], [2, 1], [1, 1], [1, 3], [0, 3]]);
  const rows = sampleObjects(uShape);
  expect(rows.length).toBe(3);
  for (const [, w] of rows) expect(uShape.contains(readWkt(w))).toBe(true);
});
