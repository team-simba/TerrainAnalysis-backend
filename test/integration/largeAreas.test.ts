/**
 * Large areas: display tiles cached on disk per dataset version (test_large_areas.py).
 *
 * `test_optimizer_keeps_elevation_lossless_and_adds_overviews` tests the Python/GDAL tool
 * `tools/datasets/optimize_dataset.py` (it stays a Python tool – rasterio writes the COGs) and is not ported here.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { dirs } from "../../src/config.js";
import { makeClient } from "../helpers.js";
import { makePlaneDataset } from "../plane.js";

function rglob(dir: string, ext: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...rglob(p, ext));
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

test("display tiles are cached per dataset version", async () => {
  const client = await makeClient();
  makePlaneDataset(dirs.datasets());
  expect((await client.post("/api/v1/datasets/scan")).body.errors).toEqual([]);
  const z = 12;
  const size = 180 / 2 ** z;
  const x = Math.trunc((0.03 + 180) / size);
  const y = Math.trunc((90 - 0.03) / size);
  const url = `/api/v1/datasets/plane-test/terrain/${z}/${x}/${y}?size=33`;
  const first = await client.get(url).buffer(true);
  const cached = rglob(path.join(dirs.tiles(), "plane-test"), ".bin");
  expect(first.status).toBe(200);
  expect(cached.length).toBe(1);
  expect(cached[0]).toContain("7-s");
  const len = Number(first.headers["content-length"]);
  fs.writeFileSync(cached[0], Buffer.alloc(len)); // served from the cache from now on
  const again = await client.get(url).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c));
    res.on("end", () => cb(null, Buffer.concat(chunks)));
  });
  expect(again.body).toEqual(Buffer.alloc(len));
});

test.skip("optimizer keeps elevation lossless and adds overviews (Python tool, not ported)", () => {});
