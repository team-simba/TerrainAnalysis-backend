/**
 * A test dataset with an analytically known surface (the Python `make_plane_dataset`):
 * the plane  z = 100 + 1000 * (lon - 0.01)  (metres), stored at pixel centres as Float64, with a NoData corner.
 * Bilinear interpolation of a plane is exact, so expected values are computed independently of the code under test.
 */
import fs from "node:fs";
import path from "node:path";

export const plane = (lon: number): number => 100 + 1000 * (lon - 0.01);

/** Minimal single-strip GeoTIFF (EPSG:4326, Float64, GDAL nodata tag) – what rasterio wrote in the Python test. */
export function writeFloat64GeoTiff(
  file: string,
  data: Float64Array,
  width: number,
  height: number,
  o: { originX: number; originY: number; res: number; nodata: number },
): void {
  const SHORT = 3, LONG = 4, ASCII = 2, DOUBLE = 12;
  const size: Record<number, number> = { [SHORT]: 2, [LONG]: 4, [ASCII]: 1, [DOUBLE]: 8 };
  type Tag = { id: number; type: number; values: number[] | string };
  const tags: Tag[] = [
    { id: 256, type: LONG, values: [width] },
    { id: 257, type: LONG, values: [height] },
    { id: 258, type: SHORT, values: [64] },
    { id: 259, type: SHORT, values: [1] },
    { id: 262, type: SHORT, values: [1] },
    { id: 273, type: LONG, values: [0] },
    { id: 277, type: SHORT, values: [1] },
    { id: 278, type: LONG, values: [height] },
    { id: 279, type: LONG, values: [data.byteLength] },
    { id: 284, type: SHORT, values: [1] },
    { id: 339, type: SHORT, values: [3] },
    { id: 33550, type: DOUBLE, values: [o.res, o.res, 0] },
    { id: 33922, type: DOUBLE, values: [0, 0, 0, o.originX, o.originY, 0] },
    { id: 34735, type: SHORT, values: [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326] },
    { id: 42113, type: ASCII, values: String(o.nodata) },
  ];
  const n = (t: Tag) => (typeof t.values === "string" ? Buffer.byteLength(t.values) + 1 : t.values.length);
  const ifd = 8;
  let extra = ifd + 2 + tags.length * 12 + 4;
  const offsets = new Map<number, number>();
  for (const t of tags) {
    const b = n(t) * size[t.type];
    if (b > 4) {
      offsets.set(t.id, extra);
      extra += b + (b % 2);
    }
  }
  const dataOffset = extra + ((8 - (extra % 8)) % 8);
  (tags.find((t) => t.id === 273)!.values as number[])[0] = dataOffset;
  const head = Buffer.alloc(dataOffset);
  head.write("II", 0, "ascii");
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(ifd, 4);
  head.writeUInt16LE(tags.length, ifd);
  const put = (t: Tag, at: number) => {
    if (typeof t.values === "string") {
      head.write(t.values, at, "latin1");
      return;
    }
    t.values.forEach((v, i) => {
      if (t.type === SHORT) head.writeUInt16LE(v, at + i * 2);
      else if (t.type === LONG) head.writeUInt32LE(v, at + i * 4);
      else head.writeDoubleLE(v, at + i * 8);
    });
  };
  tags.forEach((t, i) => {
    const e = ifd + 2 + i * 12;
    head.writeUInt16LE(t.id, e);
    head.writeUInt16LE(t.type, e + 2);
    head.writeUInt32LE(n(t), e + 4);
    const off = offsets.get(t.id);
    if (off === undefined) put(t, e + 8);
    else {
      head.writeUInt32LE(off, e + 8);
      put(t, off);
    }
  });
  fs.writeFileSync(file, Buffer.concat([head, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]));
}

/** `<datasetsDir>/plane` with dem.tif + dataset.json (id "plane-test", version "7"). */
export function makePlaneDataset(datasetsDir: string, status = "UNVERIFIED"): string {
  const folder = path.join(datasetsDir, "plane");
  fs.mkdirSync(folder, { recursive: true });
  const res = 0.0005;
  const west = -0.05;
  const north = 0.12;
  const w = 320;
  const h = 320;
  const z = new Float64Array(w * h);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) z[r * w + c] = r < 5 && c < 5 ? -9999 : plane(west + (c + 0.5) * res); // NoData corner
  }
  writeFloat64GeoTiff(path.join(folder, "dem.tif"), z, w, h, { originX: west, originY: north, res, nodata: -9999 });
  fs.writeFileSync(
    path.join(folder, "dataset.json"),
    JSON.stringify({
      id: "plane-test", name: "Plane test", status, version: "7",
      horizontal_crs: "EPSG:4326", vertical_datum: "TEST", elevation: "dem.tif",
      resolution_m: 55.0, accuracy: { vertical_rmse_m: 0.5 },
    }),
    "utf-8",
  );
  return folder;
}
