/**
 * raster.ts against the Python reference (rasterio / GDAL / PIL) on the real seed dataset.
 *
 * Expected values were produced by the Python backend (`app.services.datasets.raster`) on the same files:
 * sample_bilinear / value_range below, heightmap_tile(…, 65) → fixtures/terrain-*.python.f32,
 * raster_imagery_tile / hillshade_tile decoded to RGBA → fixtures/*.python.png (lossless).
 */
import fs from "node:fs";
import path from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  RasterHandle,
  geographicTileBounds,
  heightmapTile,
  hillshadeTile,
  imageryMaxLevel,
  rasterImageryTile,
  tileMediaType,
  transparentTile,
} from "../../src/services/datasets/raster.js";

const DIR = path.resolve("seed/datasets/copernicus-s2-israel");
const FIX = path.resolve("test/geospatial/fixtures");

// lon, lat, elevation, status, pixel (col, row) – from rasterio
const SAMPLES: [number, number, number | null, string, [number, number] | null][] = [
  [35.2, 31.7, 710.6356201169662, "OK", [3780.500000000029, 7200.5]],
  [35.5, 32.8, 40.07521820068794, "OK", [4860.500000000015, 3240.5000000000146]],
  [34.8, 30.5, 705.8576049804688, "OK", [2340.5, 11520.5]],
  [35.0123456, 31.987654, 250.49170949823784, "OK", [3104.944160000028, 6164.945600000006]],
  [35.9, 33.1, 859.0940551757758, "OK", [6300.500000000015, 2160.5]],
  [34.5, 31.4, 60.50819396973379, "OK", [1260.5000000000146, 8280.5]],
  [35.21, 31.78, 779.3898925781573, "OK", [3816.5000000000146, 6912.5]],
  [34.9, 29.55, 243.3882904053654, "OK", [2700.5000000000146, 14940.5]],
  [35.20012345, 31.70004321, 707.4957316721826, "OK", [3780.9444200000144, 7200.344444000002]],
  [35.123456789, 32.0987654, 358.92940449630373, "OK", [3504.944440400024, 5764.944560000004]],
  [34.77777, 30.12345, 517.3656917187366, "OK", [2260.472000000009, 12876.080000000002]],
  [35.4321, 29.87654, 969.5554337499584, "OK", [4616.060000000012, 13764.956000000006]],
  // edges (inside the half-pixel border, clamped)
  [34.14987, 31.5, 0, "OK", [0.03200000002107117, 7920.5]],
  [34.14986111111111, 31.5, 0, "OK", [0, 7920.5]],
  [36.100138, 30, 902.2784423828125, "OK", [7020.996800000023, 13320.5]],
  [36.10013888888888, 30, 902.2784423828125, "OK", [7020.999999999971, 13320.5]],
  [35, 33.70013, 0, "OK", [3060.5000000000146, 0.03199999999196734]],
  [35, 29.29987, 290.046630859367, "OK", [3060.5000000000146, 15840.968000000008]],
  [36.10013, 29.29987, 717.2570190429688, "OK", [7020.968000000008, 15840.968000000008]],
  [36.1001, 29.2999, 717.2570190429688, "OK", [7020.860000000001, 15840.86]],
  [35.0000139, 33.0000139, 0.0, "OK", [3060.5500400000165, 2520.449959999998]],
  [35.0001, 33.0001, 0.0, "OK", [3060.8600000000297, 2520.139999999985]],
  // no data (open sea without a published DEM tile = NaN cells)
  [34.14987, 33.70013, null, "NODATA", [0.03200000002107117, 0.03199999999196734]],
  [34.5, 33.5, null, "NODATA", [1260.5000000000146, 720.5]],
  [34.99, 33.01, null, "NODATA", [3024.5000000000146, 2484.5]],
  // outside
  [34.1498, 31.5, null, "OUTSIDE_COVERAGE", null],
  [36.2, 31, null, "OUTSIDE_COVERAGE", null],
  [35, 33.8, null, "OUTSIDE_COVERAGE", null],
  [35, 29.2, null, "OUTSIDE_COVERAGE", null],
];

let dem: RasterHandle;
let s2: RasterHandle;

beforeAll(async () => {
  dem = await RasterHandle.open(path.join(DIR, "copernicus-s2-israel-dem.cog1.tif"));
  s2 = await RasterHandle.open(path.join(DIR, "copernicus-s2-israel-s2.cog1.tif"));
});

afterAll(async () => {
  await dem?.close();
  await s2?.close();
});

function decode(buf: Buffer): Uint8Array {
  return tileMediaType(buf) === "image/jpeg" ? jpeg.decode(buf, { useTArray: true }).data : PNG.sync.read(buf).data;
}

describe("RasterHandle metadata", () => {
  it("matches rasterio", () => {
    expect(dem.crs).toBe("EPSG:4326");
    expect([dem.width, dem.height, dem.count, dem.nodata]).toEqual([7021, 15841, 1, null]);
    expect(dem.transform.toGdal()).toEqual([34.14986111111111, 0.0002777777777777778, 0, 33.70013888888889, 0, -0.0002777777777777778]);
    expect(dem.boundsWgs84).toEqual([34.14986111111111, 29.29986111111111, 36.100138888888885, 33.70013888888889]);
    expect(dem.overviewFactors).toEqual([2, 4, 8, 16, 32, 64]);
    expect(dem.hasMask).toBe(false);
    expect(imageryMaxLevel(dem)).toBe(11);

    expect(s2.crs).toBe("EPSG:32636");
    expect([s2.width, s2.height, s2.count, s2.nodata]).toEqual([19458, 49144, 3, null]);
    expect(s2.transform.toGdal()).toEqual([606570, 10, 0, 3733210, 0, -10]);
    const ref = [34.097301438780285, 29.26896752317432, 36.24884276060274, 33.73357390193573];
    s2.boundsWgs84.forEach((v, i) => expect(v).toBeCloseTo(ref[i], 10));
    expect(s2.overviewFactors).toEqual([2, 4, 8, 16, 32, 64, 127]); // mask IFDs are not overviews
    expect(s2.hasMask).toBe(true);
    expect(imageryMaxLevel(s2)).toBe(13);
  });
});

describe("sampleBilinear (authoritative)", () => {
  it("gives rasterio's numbers", async () => {
    for (const [lon, lat, elevation, status, pixel] of SAMPLES) {
      const s = await dem.sampleBilinear(lon, lat);
      expect(s.status, `${lon},${lat}`).toBe(status);
      if (elevation === null) expect(s.elevation).toBeNull();
      else expect(Math.abs(s.elevation! - elevation), `${lon},${lat}`).toBeLessThanOrEqual(1e-6);
      if (pixel === null) expect(s.pixel).toBeNull();
      else {
        expect(Math.abs(s.pixel![0] - pixel[0])).toBeLessThanOrEqual(1e-9);
        expect(Math.abs(s.pixel![1] - pixel[1])).toBeLessThanOrEqual(1e-9);
      }
    }
  });
});

describe("display tiles", () => {
  it("value range = numpy percentiles of the coarsest overview", async () => {
    expect(await dem.valueRange()).toEqual([-314.670654296875, 1361.1636962890625]);
  });

  it("heightmap tiles match heightmap_tile (65×65 Float32 LE)", async () => {
    for (const [z, x, y] of [[9, 612, 165], [9, 609, 166], [6, 76, 20], [12, 4875, 1340], [8, 304, 83]]) {
      const got = await heightmapTile(dem, z, x, y, 65);
      const want = fs.readFileSync(path.join(FIX, `terrain-${z}-${x}-${y}.python.f32`));
      expect(got.length).toBe(want.length);
      let max = 0;
      for (let i = 0; i < 65 * 65; i++) max = Math.max(max, Math.abs(got.readFloatLE(i * 4) - want.readFloatLE(i * 4)));
      expect(max, `${z}/${x}/${y}`).toBeLessThanOrEqual(1e-3);
    }
    // far from the DEM: all zeros
    const empty = await heightmapTile(dem, 5, 0, 0, 65);
    expect(empty.length).toBe(65 * 65 * 4);
    expect(empty.every((b) => b === 0)).toBe(true);
    expect((await heightmapTile(null, 9, 612, 165, 33)).length).toBe(33 * 33 * 4);
  });

  it("imagery tile at the coverage edge: 256×256 PNG, transparent outside, close to the Python tile", async () => {
    const buf = (await rasterImageryTile(s2, 11, 2436, 670))!;
    expect(tileMediaType(buf)).toBe("image/png");
    const png = PNG.sync.read(buf);
    expect([png.width, png.height]).toEqual([256, 256]);
    const want = PNG.sync.read(fs.readFileSync(path.join(FIX, "imagery-11-2436-670.python.png"))).data;
    const got = png.data;
    let alphaMismatch = 0;
    let opaque = 0;
    let transparent = 0;
    let diff = 0;
    let n = 0;
    for (let i = 0; i < 256 * 256; i++) {
      const a = got[i * 4 + 3];
      expect(a === 0 || a === 255).toBe(true);
      if (a) opaque++;
      else transparent++;
      if ((a > 0) !== (want[i * 4 + 3] > 0)) alphaMismatch++;
      if (a && want[i * 4 + 3]) {
        for (let c = 0; c < 3; c++) diff += Math.abs(got[i * 4 + c] - want[i * 4 + c]);
        n += 3;
      }
    }
    expect(opaque).toBeGreaterThan(1000);
    expect(transparent).toBeGreaterThan(1000);
    expect(alphaMismatch).toBe(0); // the same pixels are inside / outside the coverage
    expect(diff / n).toBeLessThan(1.5); // measured 0.36 (GDAL decodes JPEG chroma slightly differently)
  });

  it("imagery tile fully inside is a JPEG; a tile that only touches the bounds is fully transparent", async () => {
    const inside = (await rasterImageryTile(s2, 12, 4887, 1335))!;
    expect(tileMediaType(inside)).toBe("image/jpeg");
    const img = jpeg.decode(inside, { useTArray: true });
    expect([img.width, img.height]).toEqual([256, 256]);

    const outside = (await rasterImageryTile(s2, 11, 2435, 670))!;
    const data = decode(outside);
    expect(data.length).toBe(256 * 256 * 4);
    for (let i = 3; i < data.length; i += 4) expect(data[i]).toBe(0);

    expect(await rasterImageryTile(s2, 3, 0, 0)).toBeNull();
    const t = PNG.sync.read(transparentTile());
    expect([t.width, t.height]).toEqual([256, 256]);
    expect(t.data.every((v) => v === 0)).toBe(true);
  });

  it("hillshade tile matches hillshade_tile", async () => {
    const buf = (await hillshadeTile(dem, 9, 609, 166))!;
    const got = PNG.sync.read(buf).data;
    const want = PNG.sync.read(fs.readFileSync(path.join(FIX, "hillshade-9-609-166.python.png"))).data;
    let alphaMismatch = 0;
    let max = 0;
    for (let i = 0; i < 256 * 256; i++) {
      if (got[i * 4 + 3] !== want[i * 4 + 3]) alphaMismatch++;
      if (got[i * 4 + 3]) for (let c = 0; c < 3; c++) max = Math.max(max, Math.abs(got[i * 4 + c] - want[i * 4 + c]));
    }
    expect(alphaMismatch).toBe(0);
    expect(max).toBeLessThanOrEqual(2);
  });

  it("tile bounds follow the geographic tiling scheme", () => {
    expect(geographicTileBounds(0, 1, 0)).toEqual([0, -90, 180, 90]);
    expect(geographicTileBounds(9, 612, 165)).toEqual([35.15625, 31.640625, 35.5078125, 31.9921875]);
  });
});
