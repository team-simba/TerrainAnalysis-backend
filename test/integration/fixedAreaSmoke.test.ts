import path from "node:path";
import { expect, test } from "vitest";
import { BACKEND_ROOT } from "../../src/config.js";
import { find, get } from "../../src/db/mongo.js";
import { ensureFixedArea } from "../../src/services/fixedArea.js";
import { getHandle } from "../../src/services/datasets/registry.js";
import { Context, elevation, distance } from "../../src/services/measurement/engine.js";
import { freshEnv } from "../helpers.js";

test("the real seed area is created, covered by its dataset and measurable", async () => {
  await freshEnv(path.join(BACKEND_ROOT, "seed"));
  const area = await ensureFixedArea();
  expect(area?.is_active).toBe(true);
  expect(area?.dataset_id).toBe("copernicus-s2-israel");
  const ds = (await get("datasets", "copernicus-s2-israel"))!;
  expect(ds.coverage_wkt).toMatch(/^POLYGON \(\(/);
  const feats = await find("geo_features", { simulation_area_id: area!._id });
  expect(feats.map((f) => f.role)).toEqual(["simulation_boundary"]);
  const ctx = new Context(ds, await getHandle(ds, "elevation"));
  const e = (await elevation(ctx, 35.2, 31.77)).toDict();
  console.log(JSON.stringify({ e: e.value, area_m2: (await get("simulation_areas", area!._id))!.area_m2 }));
  const d = (await distance(ctx, [[35.2, 31.77], [35.25, 31.8]], "surface")).toDict();
  console.log(JSON.stringify({ surface: d.value, h: d.details }));
  expect(await ensureFixedArea()).not.toBeNull(); // idempotent
}, 120_000);
