/**
 * Minimal GeoTIFF writer: one band, Float32, uncompressed, one strip, north-up geographic/projected grid with an EPSG
 * code, nodata and GDAL metadata. Used only for the synthetic DEMO terrain (readable by GDAL and geotiff.js).
 */
import fs from "node:fs";

export interface GeoTiffOptions {
  epsg: number;
  originX: number;
  originY: number;
  pixelX: number;
  pixelY: number;
  nodata?: number;
  metadata?: Record<string, string>;
  /** projected (true) or geographic (false, default for 4326-like codes) */
  projected?: boolean;
}

const SHORT = 3;
const LONG = 4;
const ASCII = 2;
const DOUBLE = 12;
const TYPE_SIZE: Record<number, number> = { [SHORT]: 2, [LONG]: 4, [ASCII]: 1, [DOUBLE]: 8 };

interface Tag {
  id: number;
  type: number;
  values: number[] | string;
}

function xmlEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function writeFloat32GeoTiff(file: string, data: Float32Array, width: number, height: number, o: GeoTiffOptions): void {
  if (data.length !== width * height) throw new Error("raster size does not match the data");
  const projected = o.projected ?? !(o.epsg === 4326 || o.epsg === 4258 || o.epsg === 4269);
  const geoKeys = projected
    ? [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, o.epsg]
    : [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, o.epsg];
  const imageBytes = data.length * 4;
  const tags: Tag[] = [
    { id: 256, type: LONG, values: [width] },
    { id: 257, type: LONG, values: [height] },
    { id: 258, type: SHORT, values: [32] },
    { id: 259, type: SHORT, values: [1] },
    { id: 262, type: SHORT, values: [1] },
    { id: 273, type: LONG, values: [0] }, // strip offset, patched below
    { id: 277, type: SHORT, values: [1] },
    { id: 278, type: LONG, values: [height] },
    { id: 279, type: LONG, values: [imageBytes] },
    { id: 284, type: SHORT, values: [1] },
    { id: 339, type: SHORT, values: [3] },
    { id: 33550, type: DOUBLE, values: [o.pixelX, o.pixelY, 0] },
    { id: 33922, type: DOUBLE, values: [0, 0, 0, o.originX, o.originY, 0] },
    { id: 34735, type: SHORT, values: geoKeys },
  ];
  if (o.metadata && Object.keys(o.metadata).length) {
    const items = Object.entries(o.metadata)
      .map(([k, v]) => `  <Item name="${xmlEscape(k)}">${xmlEscape(v)}</Item>`)
      .join("\n");
    tags.push({ id: 42112, type: ASCII, values: `<GDALMetadata>\n${items}\n</GDALMetadata>\n` });
  }
  if (o.nodata !== undefined) tags.push({ id: 42113, type: ASCII, values: String(o.nodata) });
  tags.sort((a, b) => a.id - b.id);

  const count = (t: Tag) => (typeof t.values === "string" ? Buffer.byteLength(t.values) + 1 : t.values.length);
  const ifdOffset = 8;
  const ifdSize = 2 + tags.length * 12 + 4;
  let extra = ifdOffset + ifdSize;
  const extraOffsets = new Map<number, number>();
  for (const t of tags) {
    const size = count(t) * TYPE_SIZE[t.type];
    if (size > 4) {
      extraOffsets.set(t.id, extra);
      extra += size + (size % 2);
    }
  }
  const dataOffset = extra + ((4 - (extra % 4)) % 4);
  (tags.find((t) => t.id === 273)!.values as number[])[0] = dataOffset;

  const head = Buffer.alloc(dataOffset);
  head.write("II", 0, "ascii");
  head.writeUInt16LE(42, 2);
  head.writeUInt32LE(ifdOffset, 4);
  head.writeUInt16LE(tags.length, ifdOffset);
  const writeValues = (t: Tag, at: number) => {
    if (typeof t.values === "string") {
      head.write(t.values, at, "latin1");
      head.writeUInt8(0, at + Buffer.byteLength(t.values));
      return;
    }
    t.values.forEach((v, i) => {
      if (t.type === SHORT) head.writeUInt16LE(v, at + i * 2);
      else if (t.type === LONG) head.writeUInt32LE(v, at + i * 4);
      else head.writeDoubleLE(v, at + i * 8);
    });
  };
  tags.forEach((t, i) => {
    const e = ifdOffset + 2 + i * 12;
    head.writeUInt16LE(t.id, e);
    head.writeUInt16LE(t.type, e + 2);
    head.writeUInt32LE(count(t), e + 4);
    const off = extraOffsets.get(t.id);
    if (off === undefined) writeValues(t, e + 8);
    else {
      head.writeUInt32LE(off, e + 8);
      writeValues(t, off);
    }
  });
  head.writeUInt32LE(0, ifdOffset + 2 + tags.length * 12); // no next IFD

  const fd = fs.openSync(file, "w");
  try {
    fs.writeSync(fd, head);
    fs.writeSync(fd, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  } finally {
    fs.closeSync(fd);
  }
}
