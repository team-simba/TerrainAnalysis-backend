/** Backup and restore of the MongoDB data (gzip JSON files in <data>/backups). (test_backup_api.py) */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { dirs } from "../../src/config.js";
import { SCHEMA_VERSION } from "../../src/db/migrate.js";
import { makeClient } from "../helpers.js";

test("backup and restore round trip", async () => {
  const client = await makeClient();
  expect((await client.post("/api/v1/demo/setup")).status).toBe(200);
  const before = (await client.get("/api/v1/simulation-areas")).body;
  const b = (await client.post("/api/v1/admin/backups", { label: "Test 1" })).body;
  expect(b.name.startsWith("terrain-")).toBe(true);
  expect(b.name.endsWith("-test1.json.gz")).toBe(true);
  expect(b.schema_revision).toBe(String(SCHEMA_VERSION));
  expect(b.sha256.length).toBe(64);
  // change data after the backup
  expect((await client.post("/api/v1/demo/setup")).status).toBe(200);
  expect((await client.get("/api/v1/simulation-areas")).body.length).toBe(before.length + 1);
  const r = (await client.post(`/api/v1/admin/backups/${b.name}/restore`)).body;
  expect(r.restored).toBe(b.name);
  expect(r.safety_backup).toContain("before-restore");
  const after = (await client.get("/api/v1/simulation-areas")).body;
  expect(after.map((a: any) => a.id)).toEqual(before.map((a: any) => a.id));
  const names = (await client.get("/api/v1/admin/backups")).body.map((x: any) => x.name);
  expect(names).toContain(b.name);
  expect(names).toContain(r.safety_backup);
});

test("restore rejects paths and garbage", async () => {
  const client = await makeClient();
  expect([404, 422]).toContain((await client.post("/api/v1/admin/backups/..%5C..%5Cetc/restore")).status);
  expect((await client.post("/api/v1/admin/backups/terrain-20260101-000000.json.gz/restore")).status).toBe(404);
  const d = dirs.backups();
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "terrain-20260101-000000.json.gz"), "not a backup");
  const r = await client.post("/api/v1/admin/backups/terrain-20260101-000000.json.gz/restore");
  expect(r.status).toBe(422);
  expect(r.body.error.code).toBe("invalid_backup");
  expect((await client.get("/api/v1/health")).status).toBe(200); // live database untouched
});

test("restore replaces every collection", async () => {
  // Objects created after the backup are gone after restoring it; objects deleted after it are back.
  const client = await makeClient();
  expect((await client.post("/api/v1/demo/setup")).status).toBe(200);
  const area = (await client.get("/api/v1/simulation-areas")).body.find((a: any) => a.is_active);
  const feats = (await client.get(`/api/v1/simulation-areas/${area.id}/features`)).body;
  const b = (await client.post("/api/v1/admin/backups", {})).body;
  const gone = feats[0].id;
  expect((await client.delete(`/api/v1/features/${gone}`)).status).toBe(204);
  const created = (await client.post("/api/v1/features", { wkt: "POINT(0.05 0.05)", source_crs: "EPSG:4326",
    label: "חדש", role: "annotation", simulation_area_id: area.id })).body;
  expect((await client.post(`/api/v1/admin/backups/${b.name}/restore`)).status).toBe(200);
  const ids = new Set((await client.get(`/api/v1/simulation-areas/${area.id}/features`)).body.map((f: any) => f.id));
  expect(ids.has(gone)).toBe(true);
  expect(ids.has(created.id)).toBe(false);
  expect(ids).toEqual(new Set(feats.map((f: any) => f.id)));
});
