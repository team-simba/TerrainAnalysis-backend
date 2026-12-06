/**
 * Authoritative geometry operations (independent of any rendering engine) – port of `services/geometry/core.py`.
 *
 * Conventions
 * -----------
 * * Coordinates in WKT are interpreted in (x, y) order of the source CRS. For EPSG:4326 that means
 *   (longitude, latitude) – the convention used by WKT, GeoJSON and the user's Excel data.
 * * Normalized geometries are always EPSG:4326 (lon, lat).
 * * Nothing here repairs geometry silently. Problems are reported as issues.
 *
 * Geometries are jsts (JTS) objects – the same model as shapely/GEOS. WKT is read and written by the GEOS-compatible
 * reader/writer below (same accepted syntax, same error texts, same output format as shapely 2 `wkt.loads` / `.wkt`).
 */
import "jsts/org/locationtech/jts/monkey.js";
import JstsCoordinate from "jsts/org/locationtech/jts/geom/Coordinate.js";
import CoordinateXYZM from "jsts/org/locationtech/jts/geom/CoordinateXYZM.js";
import GeometryFactory from "jsts/org/locationtech/jts/geom/GeometryFactory.js";
import JstsLinearRing from "jsts/org/locationtech/jts/geom/LinearRing.js";
import IsValidOp from "jsts/org/locationtech/jts/operation/valid/IsValidOp.js";
import Polygonizer from "jsts/org/locationtech/jts/operation/polygonize/Polygonizer.js";
import UnaryUnionOp from "jsts/org/locationtech/jts/operation/union/UnaryUnionOp.js";
import LengthIndexedLine from "jsts/org/locationtech/jts/linearref/LengthIndexedLine.js";
import geographiclib from "geographiclib-geodesic";
import proj4 from "proj4";

import { CrsValidationError, WGS84, isWgs84, resolveCrs, transformCoords, transformer } from "./crs.js";
import type { XY } from "./crs.js";

export { CrsValidationError, WGS84, resolveCrs, transformCoords };
export type { XY };

/** pyproj `Geod(ellps="WGS84")` – GeographicLib, the same algorithm PROJ uses. */
export const GEOD = geographiclib.Geodesic.WGS84;

export const SUPPORTED_TYPES = new Set([
  "Point",
  "LineString",
  "Polygon",
  "MultiPoint",
  "MultiLineString",
  "MultiPolygon",
]);

export type Severity = "error" | "warning" | "info";
export type Containment = "INSIDE" | "TOUCHES_BOUNDARY" | "PARTIALLY_OUTSIDE" | "OUTSIDE" | "UNKNOWN";

// ---------------------------------------------------------------------------------------------------------------
// jsts types (the bundled .d.ts files are mostly `any`; this is the subset used by the application)
// ---------------------------------------------------------------------------------------------------------------

export interface Coordinate {
  x: number;
  y: number;
  z: number;
  getM?(): number;
}

export interface Envelope {
  isNull(): boolean;
  getMinX(): number;
  getMinY(): number;
  getMaxX(): number;
  getMaxY(): number;
}

/** A jsts geometry. Type-specific methods (getX, getExteriorRing, …) throw when called on another type. */
export interface Geometry {
  getGeometryType(): string;
  isEmpty(): boolean;
  getNumPoints(): number;
  getCoordinates(): Coordinate[];
  getCoordinate(): Coordinate | null;
  getNumGeometries(): number;
  getGeometryN(n: number): Geometry;
  getArea(): number;
  getLength(): number;
  getEnvelopeInternal(): Envelope;
  getFactory(): GeometryFactoryT;
  getBoundary(): Geometry;
  getInteriorPoint(): Geometry;
  getCentroid(): Geometry;
  isValid(): boolean;
  isSimple(): boolean;
  relate(other: Geometry, pattern: string): boolean;
  relate(other: Geometry): { matches(pattern: string): boolean; toString(): string };
  contains(other: Geometry): boolean;
  covers(other: Geometry): boolean;
  coveredBy(other: Geometry): boolean;
  within(other: Geometry): boolean;
  intersects(other: Geometry): boolean;
  touches(other: Geometry): boolean;
  disjoint(other: Geometry): boolean;
  overlaps(other: Geometry): boolean;
  crosses(other: Geometry): boolean;
  equalsExact(other: Geometry): boolean;
  equalsTopo(other: Geometry): boolean;
  distance(other: Geometry): number;
  buffer(distance: number, quadrantSegments?: number, endCapStyle?: number): Geometry;
  union(other?: Geometry): Geometry;
  intersection(other: Geometry): Geometry;
  difference(other: Geometry): Geometry;
  symDifference(other: Geometry): Geometry;
  convexHull(): Geometry;
  copy(): Geometry;
  // Point
  getX(): number;
  getY(): number;
  // LineString / LinearRing
  getCoordinateN(n: number): Coordinate;
  isClosed(): boolean;
  getStartPoint(): Geometry;
  getEndPoint(): Geometry;
  // Polygon
  getExteriorRing(): Geometry;
  getNumInteriorRing(): number;
  getInteriorRingN(n: number): Geometry;
}

interface GeometryFactoryT {
  createPoint(c?: Coordinate | null): Geometry;
  createLineString(cs?: Coordinate[]): Geometry;
  createLinearRing(cs?: Coordinate[]): Geometry;
  createPolygon(shell?: Geometry | Coordinate[] | null, holes?: Geometry[]): Geometry;
  createMultiPoint(points?: Geometry[]): Geometry;
  createMultiLineString(lines?: Geometry[]): Geometry;
  createMultiPolygon(polys?: Geometry[]): Geometry;
  createGeometryCollection(geoms?: Geometry[]): Geometry;
}

/** The shared geometry factory (floating precision, like shapely). */
export const factory = new GeometryFactory() as unknown as GeometryFactoryT;

/**
 * A LinearRing without jsts's construction check (JTS rejects closed rings with fewer than 4 points; GEOS – and so
 * shapely – accepts them and reports them as invalid). Closure is checked by the WKT reader, like GEOS.
 */
class LenientLinearRing extends (JstsLinearRing as unknown as new (points: unknown, factory: unknown) => object) {
  validateConstruction(): void {}
}

function coord(x: number, y: number, z = NaN, m?: number): Coordinate {
  if (m !== undefined) return new CoordinateXYZM(x, y, z, m) as unknown as Coordinate;
  return new JstsCoordinate(x, y, z) as unknown as Coordinate;
}

function makeRing(cs: Coordinate[]): Geometry {
  const seq = (factory as unknown as { getCoordinateSequenceFactory(): { create(c: Coordinate[]): unknown } })
    .getCoordinateSequenceFactory()
    .create(cs);
  return new LenientLinearRing(seq, factory) as unknown as Geometry;
}

function makeLine(cs: Coordinate[]): Geometry {
  return factory.createLineString(cs);
}

function makePolygonFromRings(rings: Geometry[]): Geometry {
  if (rings.length === 0) return factory.createPolygon();
  return factory.createPolygon(rings[0], rings.slice(1));
}

// ---------------------------------------------------------------------------------------------------------------
// Dimensions (Z / M flags as GEOS keeps them per geometry)
// ---------------------------------------------------------------------------------------------------------------

interface Dims {
  z: boolean;
  m: boolean;
}

const DIMS = new WeakMap<object, Dims>();

function setDims<T extends object>(g: T, dims: Dims): T {
  DIMS.set(g, { z: dims.z, m: dims.m });
  return g;
}

/** Z/M flags of a geometry: as read from WKT, otherwise inferred (Z = any coordinate has a z value). */
function dimsOf(g: Geometry): Dims {
  const d = DIMS.get(g);
  if (d) return d;
  const t = g.getGeometryType();
  if (t === "GeometryCollection" && g.getNumGeometries() > 0) {
    let z = false;
    let m = false;
    for (let i = 0; i < g.getNumGeometries(); i++) {
      const c = dimsOf(g.getGeometryN(i));
      z ||= c.z;
      m ||= c.m;
    }
    return { z, m };
  }
  return { z: g.getCoordinates().some((c) => !Number.isNaN(c.z)), m: false };
}

/** shapely `has_z`. */
export function hasZ(g: Geometry): boolean {
  return dimsOf(g).z;
}

// ---------------------------------------------------------------------------------------------------------------
// Number formatting
// ---------------------------------------------------------------------------------------------------------------

function trimFraction(s: string): string {
  if (!s.includes(".")) return s;
  return s.replace(/0+$/, "").replace(/\.$/, "");
}

/** A coordinate as GEOS's trimmed WKT writer prints it (shapely `.wkt`, 16 significant decimals). */
export function formatWktNumber(d: number): string {
  if (Number.isNaN(d)) return "NaN";
  if (d === Infinity) return "Infinity";
  if (d === -Infinity) return "-Infinity";
  if (d === 0) return "0";
  const a = Math.abs(d);
  if (a >= 1e17 || a < 1e-4) return d.toExponential(); // shortest round-trip digits, e.g. 1e-7, 1.5e+20
  const s = String(d); // shortest round-trip digits; fixed notation in this range
  const dot = s.indexOf(".");
  if (dot >= 0 && s.length - dot - 1 > 16) return trimFraction(d.toFixed(16));
  return s;
}

/** C++ iostream / printf `%.{p}g` formatting (used by GEOS in messages). */
function formatG(v: number, p: number): string {
  if (Number.isNaN(v)) return "nan";
  if (v === Infinity) return "inf";
  if (v === -Infinity) return "-inf";
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const exp = Number(v.toExponential(p - 1).split("e")[1]);
  if (exp < -4 || exp >= p) {
    const [mant, e] = v.toExponential(p - 1).split("e");
    const en = Number(e);
    return `${trimFraction(mant)}e${en < 0 ? "-" : "+"}${String(Math.abs(en)).padStart(2, "0")}`;
  }
  return trimFraction(v.toFixed(Math.max(0, p - 1 - exp)));
}

// ---------------------------------------------------------------------------------------------------------------
// WKT reader (GEOS 3.14 WKTReader behaviour, as used by shapely.wkt.loads)
// ---------------------------------------------------------------------------------------------------------------

/** Error raised by `readWkt`; `message` is the text shapely puts in its exception (`str(exc)`). */
export class WktError extends Error {}

const parseError = (msg: string) => new WktError(`ParseException: ${msg}`);
const parseErrorArg = (msg: string, arg: string) => new WktError(`ParseException: ${msg}: '${arg}'`);
const illegalArgument = (msg: string) => new WktError(`IllegalArgumentException: ${msg}`);

type Token =
  | { t: "(" | ")" | "," | "eof" }
  | { t: "num"; n: number; s: string }
  | { t: "word"; s: string };

const C_STRTOD =
  /^[+-]?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|0[xX](?:[0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN])$/;

/** C `strtod` when it consumes the whole token, else null. */
function strtodFull(s: string): number | null {
  if (!C_STRTOD.test(s)) return null;
  const neg = s.startsWith("-");
  const body = s.replace(/^[+-]/, "");
  const lower = body.toLowerCase();
  if (lower === "nan") return NaN;
  if (lower.startsWith("inf")) return neg ? -Infinity : Infinity;
  if (lower.startsWith("0x")) {
    const m = /^0x([0-9a-f]*)\.?([0-9a-f]*)(?:p([+-]?\d+))?$/.exec(lower)!;
    const intPart = m[1] || "0";
    const frac = m[2] || "";
    let v = 0;
    for (const ch of intPart + frac) v = v * 16 + parseInt(ch, 16);
    v = v / Math.pow(16, frac.length);
    if (m[3]) v *= Math.pow(2, Number(m[3]));
    return neg ? -v : v;
  }
  return Number(s);
}

const SKIP = new Set([" ", "\t", "\n", "\r", "\v", "\f"]);
const WORD_END = new Set(["\n", "\r", "\t", "(", ")", " ", ","]);

class Tokenizer {
  private pos = 0;
  constructor(private readonly str: string) {}

  next(): Token {
    const s = this.str;
    while (this.pos < s.length && SKIP.has(s[this.pos])) this.pos++;
    if (this.pos >= s.length) return { t: "eof" };
    const c = s[this.pos];
    if (c === "(" || c === ")" || c === ",") {
      this.pos++;
      return { t: c };
    }
    let end = this.pos;
    while (end < s.length && !WORD_END.has(s[end])) end++;
    const tok = s.slice(this.pos, end);
    this.pos = end;
    const n = strtodFull(tok);
    return n === null ? { t: "word", s: tok } : { t: "num", n, s: tok };
  }

  peek(): Token {
    const save = this.pos;
    const t = this.next();
    this.pos = save;
    return t;
  }
}

const upper = (s: string) => s.replace(/[a-z]/g, (ch) => ch.toUpperCase());

interface Flags {
  z: boolean;
  m: boolean;
  specified: boolean; // given by a type suffix or a Z/M/ZM keyword
  fixed: boolean; // dimension known (specified or taken from the first coordinate)
}

/** A curved geometry (parsed for syntax only – shapely does not support them). */
const CURVED = Symbol("curved");
type Parsed = Geometry | typeof CURVED;

const LINEAR_TYPES = new Set([
  "POINT",
  "LINESTRING",
  "LINEARRING",
  "POLYGON",
  "MULTIPOINT",
  "MULTILINESTRING",
  "MULTIPOLYGON",
  "GEOMETRYCOLLECTION",
]);
const CURVED_TYPES = new Set(["CIRCULARSTRING", "COMPOUNDCURVE", "CURVEPOLYGON", "MULTICURVE", "MULTISURFACE"]);

class WktParser {
  constructor(private readonly tk: Tokenizer) {}

  nextWord(): string {
    const t = this.tk.next();
    switch (t.t) {
      case "eof":
        throw parseError("Expected word but encountered end of stream");
      case "num":
        throw parseErrorArg("Expected word but encountered number", formatG(t.n, 6));
      case "word":
        return upper(t.s);
      default:
        return t.t;
    }
  }

  nextNumber(): number {
    const t = this.tk.next();
    switch (t.t) {
      case "eof":
        throw parseError("Expected number but encountered end of stream");
      case "num":
        return t.n;
      case "word":
        throw parseErrorArg("Expected number but encountered word", t.s);
      default:
        throw parseError(`Expected number but encountered '${t.t}'`);
    }
  }

  isNumberNext(): boolean {
    return this.tk.peek().t === "num";
  }

  closerOrComma(): string {
    const w = this.nextWord();
    if (w === "," || w === ")") return w;
    throw parseErrorArg("Expected ')' or ',' but encountered", w);
  }

  emptyOrOpener(flags: Flags): string {
    let w = this.nextWord();
    if (w === "Z" || w === "M" || w === "ZM") {
      if (flags.specified) {
        if (w === "Z") throw parseError("'Z' found but 'ZM' or 'Z' or 'M' has been specified in previous type");
        throw parseError(`'${w}' found but 'ZM' or 'Z' or 'M' has been specified previously`);
      }
      flags.z = w !== "M";
      flags.m = w !== "Z";
      flags.specified = flags.fixed = true;
      w = this.nextWord();
    }
    if (w === "EMPTY" || w === "(") return w;
    throw parseErrorArg("Expected 'Z', 'M', 'ZM', 'EMPTY' or '(' but encountered ", w);
  }

  readCoordinate(flags: Flags): Coordinate {
    const x = this.nextNumber();
    const y = this.nextNumber();
    let z = NaN;
    let m: number | undefined;
    if (flags.fixed) {
      if (flags.z) z = this.nextNumber();
      if (flags.m) m = this.nextNumber();
    } else {
      if (this.isNumberNext()) {
        z = this.nextNumber();
        flags.z = true;
        if (this.isNumberNext()) {
          m = this.nextNumber();
          flags.m = true;
        }
      }
      flags.fixed = true;
    }
    return coord(x, y, z, m);
  }

  coordinates(flags: Flags): Coordinate[] {
    if (this.emptyOrOpener(flags) === "EMPTY") return [];
    const cs = [this.readCoordinate(flags)];
    while (this.closerOrComma() === ",") cs.push(this.readCoordinate(flags));
    return cs;
  }

  pointText(flags: Flags): Geometry {
    const cs = this.coordinates(flags);
    if (cs.length > 1) throw illegalArgument("Point coordinate list must contain a single element");
    return setDims(cs.length ? factory.createPoint(cs[0]) : factory.createPoint(), flags);
  }

  lineStringText(flags: Flags, minPoints = 2): Geometry {
    const cs = this.coordinates(flags);
    if (cs.length > 0 && cs.length < minPoints) {
      throw illegalArgument(`point array must contain 0 or >${minPoints - 1} elements\n`);
    }
    return setDims(makeLine(cs), flags);
  }

  ringText(flags: Flags): Geometry {
    const cs = this.coordinates(flags);
    if (cs.length === 1) throw illegalArgument("point array must contain 0 or >1 elements\n");
    if (cs.length > 0) {
      const a = cs[0];
      const b = cs[cs.length - 1];
      if (!(a.x === b.x && a.y === b.y)) {
        throw illegalArgument("Points of LinearRing do not form a closed linestring");
      }
      if (cs.length < 3) {
        throw illegalArgument(`Invalid number of points in LinearRing found ${cs.length} - must be 0 or >= 3`);
      }
    }
    return setDims(makeRing(cs), flags);
  }

  polygonText(flags: Flags): Geometry {
    if (this.emptyOrOpener(flags) === "EMPTY") return setDims(factory.createPolygon(), flags);
    const rings = [this.ringText(flags)];
    while (this.closerOrComma() === ",") rings.push(this.ringText(flags));
    if (rings[0].isEmpty() && rings.slice(1).some((r) => !r.isEmpty())) {
      throw illegalArgument("shell is empty but holes are not");
    }
    return setDims(makePolygonFromRings(rings), flags);
  }

  multiPointText(flags: Flags): Geometry {
    if (this.emptyOrOpener(flags) === "EMPTY") return setDims(factory.createMultiPoint([]), flags);
    const pts: Geometry[] = [];
    const first = this.tk.peek();
    if (first.t === "num") {
      // MULTIPOINT (1 2, 3 4)
      do pts.push(setDims(factory.createPoint(this.readCoordinate(flags)), flags));
      while (this.closerOrComma() === ",");
    } else if (first.t === "(" || first.t === "word") {
      // MULTIPOINT ((1 2), (3 4))
      do pts.push(this.pointText(flags));
      while (this.closerOrComma() === ",");
    } else {
      throw parseError(`Unexpected token: ${first.t === "eof" ? "EOF or EOL" : first.t}\n`);
    }
    for (const p of pts) setDims(p, flags);
    return setDims(factory.createMultiPoint(pts), flags);
  }

  /** Comma separated items inside `( … )` (the opener already read). */
  items<T>(read: () => T): T[] {
    const out = [read()];
    while (this.closerOrComma() === ",") out.push(read());
    return out;
  }

  /** Item of a curved collection: untagged text of the default kind, or a tagged geometry. */
  curvedItem(flags: Flags, untagged: () => unknown): void {
    if (this.tk.peek().t === "(") untagged();
    else this.taggedText();
  }

  taggedText(): Parsed {
    let type = this.nextWord();
    const flags: Flags = { z: false, m: false, specified: false, fixed: false };
    const known = (t: string) => LINEAR_TYPES.has(t) || CURVED_TYPES.has(t);
    if (!known(type)) {
      if (type.length > 2 && type.endsWith("ZM") && known(type.slice(0, -2))) {
        type = type.slice(0, -2);
        Object.assign(flags, { z: true, m: true, specified: true, fixed: true });
      } else if (type.length > 1 && type.endsWith("Z") && known(type.slice(0, -1))) {
        type = type.slice(0, -1);
        Object.assign(flags, { z: true, specified: true, fixed: true });
      } else if (type.length > 1 && type.endsWith("M") && known(type.slice(0, -1))) {
        type = type.slice(0, -1);
        Object.assign(flags, { m: true, specified: true, fixed: true });
      } else {
        throw parseErrorArg("Unknown type", type);
      }
    }
    switch (type) {
      case "POINT":
        return this.pointText(flags);
      case "LINESTRING":
        return this.lineStringText(flags);
      case "LINEARRING":
        return this.ringText(flags);
      case "POLYGON":
        return this.polygonText(flags);
      case "MULTIPOINT":
        return this.multiPointText(flags);
      case "MULTILINESTRING": {
        if (this.emptyOrOpener(flags) === "EMPTY") return setDims(factory.createMultiLineString([]), flags);
        return setDims(factory.createMultiLineString(this.items(() => this.lineStringText(flags))), flags);
      }
      case "MULTIPOLYGON": {
        if (this.emptyOrOpener(flags) === "EMPTY") return setDims(factory.createMultiPolygon([]), flags);
        return setDims(factory.createMultiPolygon(this.items(() => this.polygonText(flags))), flags);
      }
      case "GEOMETRYCOLLECTION": {
        if (this.emptyOrOpener(flags) === "EMPTY") return setDims(factory.createGeometryCollection([]), flags);
        const parts = this.items(() => this.taggedText());
        // Curved members cannot be represented in jsts; they are kept as empty placeholders (the collection itself
        // is an unsupported type for this program anyway).
        const geoms = parts.map((p) => (p === CURVED ? factory.createGeometryCollection([]) : p));
        let z = flags.z;
        let m = flags.m;
        for (const g of geoms) {
          const d = dimsOf(g);
          z ||= d.z;
          m ||= d.m;
        }
        return setDims(factory.createGeometryCollection(geoms), { z, m });
      }
      case "CIRCULARSTRING":
        this.lineStringText(flags, 3);
        return CURVED;
      case "COMPOUNDCURVE":
        if (this.emptyOrOpener(flags) !== "EMPTY") this.items(() => this.curvedItem(flags, () => this.lineStringText(flags)));
        return CURVED;
      case "CURVEPOLYGON":
        if (this.emptyOrOpener(flags) !== "EMPTY") this.items(() => this.curvedItem(flags, () => this.ringText(flags)));
        return CURVED;
      case "MULTICURVE":
        if (this.emptyOrOpener(flags) !== "EMPTY") this.items(() => this.curvedItem(flags, () => this.lineStringText(flags)));
        return CURVED;
      case "MULTISURFACE":
        if (this.emptyOrOpener(flags) !== "EMPTY") this.items(() => this.curvedItem(flags, () => this.polygonText(flags)));
        return CURVED;
      default:
        throw parseErrorArg("Unknown type", type);
    }
  }
}

/**
 * shapely `wkt.loads`: parse WKT exactly as GEOS does (no repair, no closing). Throws `WktError` whose message is
 * shapely's exception text (e.g. "ParseException: Expected number but encountered end of stream").
 */
export function readWkt(text: string): Geometry {
  const tk = new Tokenizer(text);
  const parser = new WktParser(tk);
  const g = parser.taggedText();
  if (tk.peek().t !== "eof") throw parseError("Unexpected text after end of geometry");
  if (g === CURVED) throw new WktError("Nonlinear geometry types are not currently supported");
  return g;
}

// ---------------------------------------------------------------------------------------------------------------
// WKT writer (shapely 2 `.wkt`)
// ---------------------------------------------------------------------------------------------------------------

function wktCoord(c: Coordinate, d: Dims): string {
  const parts = [formatWktNumber(c.x), formatWktNumber(c.y)];
  if (d.z) parts.push(formatWktNumber(c.z));
  if (d.m) parts.push(formatWktNumber(typeof c.getM === "function" ? c.getM() : NaN));
  return parts.join(" ");
}

function wktSeq(g: Geometry, d: Dims): string {
  if (g.isEmpty()) return "EMPTY";
  return `(${g.getCoordinates().map((c) => wktCoord(c, d)).join(", ")})`;
}

function wktPolygonBody(g: Geometry, d: Dims): string {
  if (g.isEmpty()) return "EMPTY";
  const rings = [g.getExteriorRing()];
  for (let i = 0; i < g.getNumInteriorRing(); i++) rings.push(g.getInteriorRingN(i));
  return `(${rings.map((r) => wktSeq(r, d)).join(", ")})`;
}

function wktTag(d: Dims): string {
  return d.z && d.m ? " ZM" : d.z ? " Z" : d.m ? " M" : "";
}

/** shapely `geom.wkt`: e.g. `POLYGON ((34 31, 35 31, 35 32, 34 31))`, full precision, trailing zeros trimmed. */
export function writeWkt(g: Geometry): string {
  const d = dimsOf(g);
  const t = g.getGeometryType();
  const name = t.toUpperCase() + wktTag(d);
  switch (t) {
    case "Point":
      return `${name} ${wktSeq(g, d)}`;
    case "LineString":
    case "LinearRing":
      return `${name} ${wktSeq(g, d)}`;
    case "Polygon":
      return `${name} ${wktPolygonBody(g, d)}`;
    case "MultiPoint":
    case "MultiLineString":
    case "MultiPolygon": {
      if (g.isEmpty() && g.getNumGeometries() === 0) return `${name} EMPTY`;
      const parts: string[] = [];
      for (let i = 0; i < g.getNumGeometries(); i++) {
        const c = g.getGeometryN(i);
        parts.push(t === "MultiPolygon" ? wktPolygonBody(c, d) : wktSeq(c, d));
      }
      return `${name} (${parts.join(", ")})`;
    }
    default: {
      if (g.getNumGeometries() === 0) return `${name} EMPTY`;
      const parts: string[] = [];
      for (let i = 0; i < g.getNumGeometries(); i++) parts.push(writeWkt(g.getGeometryN(i)));
      return `${name} (${parts.join(", ")})`;
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Construction helpers (shapely constructors)
// ---------------------------------------------------------------------------------------------------------------

export type Position = [number, number] | [number, number, number];

const toCoord = (p: readonly number[]) => coord(p[0], p[1], p.length > 2 ? p[2] : NaN);

/** shapely `Point(x, y)`. */
export function point(x: number, y: number): Geometry {
  return factory.createPoint(coord(x, y));
}

/** shapely `LineString(coords)`. */
export function lineString(coords: readonly (readonly number[])[]): Geometry {
  if (coords.length === 1) throw new WktError("IllegalArgumentException: point array must contain 0 or >1 elements\n");
  return makeLine(coords.map(toCoord));
}

/** shapely `Polygon(shell, holes)` – like shapely, an unclosed coordinate list is closed (explicit constructor). */
export function polygon(shell: readonly (readonly number[])[], holes: readonly (readonly (readonly number[])[])[] = []): Geometry {
  const ring = (cs: readonly (readonly number[])[]) => {
    const out = cs.map(toCoord);
    if (out.length > 0) {
      const a = out[0];
      const b = out[out.length - 1];
      if (!(a.x === b.x && a.y === b.y)) out.push(coord(a.x, a.y, a.z));
    }
    return makeRing(out);
  };
  if (shell.length === 0) return factory.createPolygon();
  return makePolygonFromRings([ring(shell), ...holes.map(ring)]);
}

/** Coordinates of a geometry as [x, y] pairs (shapely `get_coordinates`). */
export function coordsOf(g: Geometry): XY[] {
  return g.getCoordinates().map((c) => [c.x, c.y]);
}

// ---------------------------------------------------------------------------------------------------------------
// GeoJSON
// ---------------------------------------------------------------------------------------------------------------

export interface GeoJsonGeometry {
  type: string;
  coordinates?: unknown;
  geometries?: GeoJsonGeometry[];
}

function gjCoord(c: Coordinate, z: boolean): number[] {
  return z ? [c.x, c.y, c.z] : [c.x, c.y];
}

function gjSeq(g: Geometry, z: boolean): number[][] {
  return g.getCoordinates().map((c) => gjCoord(c, z));
}

function gjPolygon(g: Geometry, z: boolean): number[][][] {
  if (g.isEmpty()) return [];
  const rings = [gjSeq(g.getExteriorRing(), z)];
  for (let i = 0; i < g.getNumInteriorRing(); i++) rings.push(gjSeq(g.getInteriorRingN(i), z));
  return rings;
}

/** shapely `mapping(geom)` (`__geo_interface__`). */
export function toGeojson(g: Geometry): GeoJsonGeometry {
  const t = g.getGeometryType();
  const z = hasZ(g);
  const parts = (fn: (c: Geometry) => unknown) => {
    const out: unknown[] = [];
    for (let i = 0; i < g.getNumGeometries(); i++) out.push(fn(g.getGeometryN(i)));
    return out;
  };
  switch (t) {
    case "Point":
      return { type: t, coordinates: g.isEmpty() ? [] : gjCoord(g.getCoordinate()!, z) };
    case "LineString":
    case "LinearRing":
      return { type: t, coordinates: gjSeq(g, z) };
    case "Polygon":
      return { type: t, coordinates: gjPolygon(g, z) };
    case "MultiPoint":
      return { type: t, coordinates: parts((p) => (p.isEmpty() ? [] : gjCoord(p.getCoordinate()!, z))) };
    case "MultiLineString":
      return { type: t, coordinates: parts((l) => gjSeq(l, z)) };
    case "MultiPolygon":
      return { type: t, coordinates: parts((p) => gjPolygon(p, z)) };
    default:
      return { type: "GeometryCollection", geometries: parts((c) => toGeojson(c)) as GeoJsonGeometry[] };
  }
}

/** Alias of `toGeojson`. */
export const toGeoJson = toGeojson;

/** shapely `shape(geojson)`. */
export function fromGeoJson(gj: GeoJsonGeometry): Geometry {
  const c = gj.coordinates as never;
  const pos = (p: number[]) => toCoord(p);
  const line = (cs: number[][]) => {
    if (cs.length === 1) throw new WktError("IllegalArgumentException: point array must contain 0 or >1 elements\n");
    return makeLine(cs.map(pos));
  };
  const poly = (rings: number[][][]) => (rings.length === 0 ? factory.createPolygon() : polygon(rings[0], rings.slice(1)));
  switch (gj.type) {
    case "Point":
      return (c as number[]).length ? factory.createPoint(pos(c)) : factory.createPoint();
    case "LineString":
      return line(c);
    case "LinearRing":
      return makeRing((c as number[][]).map(pos));
    case "Polygon":
      return poly(c);
    case "MultiPoint":
      return factory.createMultiPoint((c as number[][]).map((p) => (p.length ? factory.createPoint(pos(p)) : factory.createPoint())));
    case "MultiLineString":
      return factory.createMultiLineString((c as number[][][]).map(line));
    case "MultiPolygon":
      return factory.createMultiPolygon((c as number[][][][]).map(poly));
    case "GeometryCollection":
      return factory.createGeometryCollection((gj.geometries ?? []).map(fromGeoJson));
    default:
      throw new Error(`Unknown geometry type: ${gj.type}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Issues and parse result
// ---------------------------------------------------------------------------------------------------------------

export class Issue {
  constructor(
    public code: string,
    public severity: Severity,
    public message: string,
  ) {}

  toDict(): { code: string; severity: Severity; message: string } {
    return { code: this.code, severity: this.severity, message: this.message };
  }
}

const hasError = (issues: Issue[]) => issues.some((i) => i.severity === "error");

export class ParsedGeometry {
  constructor(
    public original_wkt: string,
    /** In the source CRS. */
    public geometry: Geometry | null,
    /** EPSG:4326. */
    public normalized: Geometry | null,
    public issues: Issue[] = [],
  ) {}

  get originalWkt(): string {
    return this.original_wkt;
  }

  get isValid(): boolean {
    return this.normalized !== null && !hasError(this.issues);
  }

  get geometryType(): string | null {
    return this.geometry !== null ? this.geometry.getGeometryType() : null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Coordinate transforms
// ---------------------------------------------------------------------------------------------------------------

export type CoordFn = (x: number, y: number) => XY;

/** shapely `transform(geom, fn)` (2D output). Ring structure is kept as is – nothing is closed or repaired. */
export function transformGeometry(g: Geometry, fn: CoordFn): Geometry {
  const cs = (geom: Geometry) =>
    geom.getCoordinates().map((c) => {
      const [x, y] = fn(c.x, c.y);
      return coord(x, y);
    });
  const t = g.getGeometryType();
  const parts = (map: (c: Geometry) => Geometry) => {
    const out: Geometry[] = [];
    for (let i = 0; i < g.getNumGeometries(); i++) out.push(map(g.getGeometryN(i)));
    return out;
  };
  switch (t) {
    case "Point":
      return g.isEmpty() ? factory.createPoint() : factory.createPoint(cs(g)[0]);
    case "LineString":
      return makeLine(cs(g));
    case "LinearRing":
      return makeRing(cs(g));
    case "Polygon": {
      if (g.isEmpty()) return factory.createPolygon();
      const rings = [makeRing(cs(g.getExteriorRing()))];
      for (let i = 0; i < g.getNumInteriorRing(); i++) rings.push(makeRing(cs(g.getInteriorRingN(i))));
      return makePolygonFromRings(rings);
    }
    case "MultiPoint":
      return factory.createMultiPoint(parts((p) => transformGeometry(p, fn)));
    case "MultiLineString":
      return factory.createMultiLineString(parts((p) => transformGeometry(p, fn)));
    case "MultiPolygon":
      return factory.createMultiPolygon(parts((p) => transformGeometry(p, fn)));
    default:
      return factory.createGeometryCollection(parts((p) => transformGeometry(p, fn)));
  }
}

/** Python name `shapely_transform(fn, geom)`. */
export function shapelyTransform(fn: CoordFn, g: Geometry): Geometry {
  return transformGeometry(g, fn);
}

/** shapely `force_2d`. */
export function force2d(g: Geometry): Geometry {
  return transformGeometry(g, (x, y) => [x, y]);
}

/** A transform that, like pyproj, yields `inf` for a point it cannot transform (instead of throwing). */
function safe(fn: CoordFn): CoordFn {
  return (x, y) => {
    try {
      const [ox, oy] = fn(x, y);
      return [ox ?? Infinity, oy ?? Infinity];
    } catch {
      return [Infinity, Infinity];
    }
  };
}

export function toWgs84(g: Geometry, sourceCrs: string): Geometry {
  resolveCrs(sourceCrs); // CrsValidationError for an unknown CRS
  if (isWgs84(sourceCrs)) return g;
  return transformGeometry(g, safe(transformer(sourceCrs, WGS84)));
}

/**
 * Forward/inverse between WGS84 and a local azimuthal equidistant projection centred on (lon, lat) – PROJ's ellipsoidal
 * aeqd, which is the geodesic (distance, azimuth) from the centre: geod_inverse forward, geod_direct inverse. Computed
 * with GeographicLib directly (proj4js's aeqd returns [0, 0] for points on the centre latitude west of the centre).
 */
function localAeqdTransforms(lon: number, lat: number): { fwd: CoordFn; inv: CoordFn } {
  const EPS = 1e-10;
  const fwd: CoordFn = (x, y) => {
    if (Math.abs(y - lat) < EPS && Math.abs(x - lon) < EPS) return [0, 0];
    const r = GEOD.Inverse(lat, lon, y, x);
    const a = (r.azi1! * Math.PI) / 180;
    return [r.s12! * Math.sin(a), r.s12! * Math.cos(a)];
  };
  const inv: CoordFn = (x, y) => {
    const s12 = Math.hypot(x, y);
    if (s12 < 1e-10) return [lon, lat];
    const r = GEOD.Direct(lat, lon, (Math.atan2(x, y) * 180) / Math.PI, s12);
    return [r.lon2!, r.lat2!];
  };
  return { fwd: safe(fwd), inv: safe(inv) };
}

// ---------------------------------------------------------------------------------------------------------------
// Validity (GEOS IsValidOp / explain_validity)
// ---------------------------------------------------------------------------------------------------------------

interface ValidityError {
  message: string;
  x: number;
  y: number;
}

function nonRepeatedCount(cs: Coordinate[]): number {
  let n = 0;
  let prev: Coordinate | null = null;
  for (const c of cs) {
    if (prev === null || !(c.x === prev.x && c.y === prev.y)) n++;
    prev = c;
  }
  return n;
}

function firstInvalidCoordinate(g: Geometry): Coordinate | null {
  for (const c of g.getCoordinates()) if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) return c;
  return null;
}

function polygonRings(p: Geometry): Geometry[] {
  if (p.isEmpty()) return [];
  const rings = [p.getExteriorRing()];
  for (let i = 0; i < p.getNumInteriorRing(); i++) rings.push(p.getInteriorRingN(i));
  return rings;
}

/** The checks GEOS's IsValidOp runs before the topology analysis (coordinates, point counts). */
function basicValidityError(g: Geometry): ValidityError | null {
  const t = g.getGeometryType();
  const invalidCoord = (geom: Geometry): ValidityError | null => {
    const c = firstInvalidCoordinate(geom);
    return c ? { message: "Invalid Coordinate", x: c.x, y: c.y } : null;
  };
  const tooFew = (geom: Geometry, min: number): ValidityError | null => {
    if (geom.isEmpty()) return null;
    const cs = geom.getCoordinates();
    if (nonRepeatedCount(cs) < min) return { message: "Too few points in geometry component", x: cs[0].x, y: cs[0].y };
    return null;
  };
  switch (t) {
    case "Point":
    case "MultiPoint":
      return invalidCoord(g);
    case "LineString":
      return invalidCoord(g) ?? tooFew(g, 2);
    case "LinearRing":
      return invalidCoord(g) ?? tooFew(g, 4);
    case "MultiLineString": {
      for (let i = 0; i < g.getNumGeometries(); i++) {
        const e = invalidCoord(g.getGeometryN(i)) ?? tooFew(g.getGeometryN(i), 2);
        if (e) return e;
      }
      return null;
    }
    case "Polygon":
    case "MultiPolygon": {
      for (let i = 0; i < g.getNumGeometries(); i++) {
        const p = g.getGeometryN(i);
        const e = invalidCoord(p);
        if (e) return e;
        for (const r of polygonRings(p)) {
          const f = tooFew(r, 4);
          if (f) return f;
        }
      }
      return null;
    }
    default: {
      for (let i = 0; i < g.getNumGeometries(); i++) {
        const e = validityError(g.getGeometryN(i));
        if (e) return e;
      }
      return null;
    }
  }
}

/** JTS (jsts) messages → GEOS 3.14 messages. */
const GEOS_MESSAGE: Record<string, string> = {
  "Too few distinct points in geometry component": "Too few points in geometry component",
  // GEOS's IsValidOp (JTS ≥ 1.18) reports overlapping identical rings as a self-intersection
  "Duplicate Rings": "Self-intersection",
};

function validityError(g: Geometry): ValidityError | null {
  const basic = basicValidityError(g);
  if (basic) return basic;
  const t = g.getGeometryType();
  if (t !== "Polygon" && t !== "MultiPolygon" && t !== "LinearRing") return null;
  if (g.isEmpty()) return null;
  const op = new IsValidOp(g);
  if (op.isValid()) return null;
  const err = op.getValidationError() as unknown as { getMessage(): string; getCoordinate(): Coordinate | null };
  const msg = err.getMessage();
  const c = err.getCoordinate();
  return { message: GEOS_MESSAGE[msg] ?? msg, x: c ? c.x : NaN, y: c ? c.y : NaN };
}

/** shapely `geom.is_valid`. */
export function isValidGeometry(g: Geometry): boolean {
  return validityError(g) === null;
}

/** shapely `explain_validity(geom)`: "Valid Geometry" or e.g. "Self-intersection[0.5 0.5]". */
export function explainValidity(g: Geometry): string {
  const e = validityError(g);
  if (!e) return "Valid Geometry";
  return `${e.message}[${formatG(e.x, 15)} ${formatG(e.y, 15)}]`;
}

// ---------------------------------------------------------------------------------------------------------------
// make_valid (only for computing – stored geometry is never changed)
// ---------------------------------------------------------------------------------------------------------------

function collectionOf(geoms: Geometry[]): Geometry {
  const nonEmpty = geoms.filter((g) => !g.isEmpty());
  if (nonEmpty.length === 1) return nonEmpty[0];
  return factory.createGeometryCollection(nonEmpty);
}

/** Even-odd area enclosed by noded linework (GEOS MakeValid "BuildArea"). */
function buildArea(lines: Geometry): Geometry {
  const pz = new Polygonizer() as unknown as { add(g: Geometry): void; getPolygons(): { toArray(): Geometry[] } };
  pz.add(lines);
  let area: Geometry = factory.createPolygon();
  for (const face of pz.getPolygons().toArray()) {
    area = area.symDifference(factory.createPolygon(face.getExteriorRing().getCoordinates()));
  }
  return area;
}

function makeValidPolygonal(g: Geometry): Geometry {
  const rings: Geometry[] = [];
  for (let i = 0; i < g.getNumGeometries(); i++) {
    for (const r of polygonRings(g.getGeometryN(i))) {
      if (!r.isEmpty()) rings.push(makeLine(r.getCoordinates()));
    }
  }
  if (rings.length === 0) return factory.createPolygon();
  let cut = (UnaryUnionOp as unknown as { union(g: Geometry): Geometry }).union(factory.createMultiLineString(rings));
  let area: Geometry = factory.createPolygon();
  for (let guard = 0; guard < 100 && !cut.isEmpty(); guard++) {
    const newArea = buildArea(cut);
    if (newArea.isEmpty()) break;
    area = area.symDifference(newArea);
    cut = cut.difference(newArea.getBoundary());
  }
  if (area.isEmpty()) return cut;
  if (cut.isEmpty()) return area;
  return collectionOf([area, cut]);
}

function makeValidLineal(g: Geometry): Geometry {
  const parts: Geometry[] = [];
  for (let i = 0; i < g.getNumGeometries(); i++) {
    const l = g.getGeometryN(i);
    if (l.isEmpty()) continue;
    const cs: Coordinate[] = [];
    for (const c of l.getCoordinates()) {
      const prev = cs[cs.length - 1];
      if (!prev || !(prev.x === c.x && prev.y === c.y)) cs.push(c);
    }
    parts.push(cs.length < 2 ? factory.createPoint(cs[0]) : makeLine(cs));
  }
  return collectionOf(parts);
}

/** shapely `make_valid` (GEOS "linework" method, collapsed parts kept). */
export function makeValid(g: Geometry): Geometry {
  if (isValidGeometry(g)) return g;
  const t = g.getGeometryType();
  if (t === "Polygon" || t === "MultiPolygon") return makeValidPolygonal(g);
  if (t === "LineString" || t === "MultiLineString" || t === "LinearRing") return makeValidLineal(g);
  if (t === "GeometryCollection") {
    const parts: Geometry[] = [];
    for (let i = 0; i < g.getNumGeometries(); i++) parts.push(makeValid(g.getGeometryN(i)));
    return factory.createGeometryCollection(parts);
  }
  return g;
}

/**
 * A geometry safe for topological operations. Valid input is returned unchanged; a self-intersecting polygon
 * becomes the area it encloses (make_valid). Used only for computing – stored geometry is never changed.
 */
export function computable(g: Geometry): Geometry {
  return isValidGeometry(g) ? g : makeValid(g);
}

// ---------------------------------------------------------------------------------------------------------------
// Parsing and validation
// ---------------------------------------------------------------------------------------------------------------

function checkLonlatRanges(g: Geometry): Issue[] {
  const cs = g.getCoordinates();
  if (cs.length === 0) return [];
  if (!cs.every((c) => Number.isFinite(c.x) && Number.isFinite(c.y))) {
    return [new Issue("non_finite_coordinates", "error", "הגאומטריה מכילה קואורדינטות לא סופיות")];
  }
  const lonOk = cs.every((c) => c.x >= -180 && c.x <= 180);
  const latOk = cs.every((c) => c.y >= -90 && c.y <= 90);
  if (!(lonOk && latOk)) {
    return [
      new Issue(
        "coordinates_out_of_range",
        "error",
        "קואורדינטות מחוץ לטווח קו אורך/רוחב תקין. ייתכן שה-CRS שנבחר שגוי " + "או שסדר הצירים הפוך",
      ),
    ];
  }
  return [];
}

/** Parse and validate a WKT string. Never repairs or closes geometry. */
export function parseWkt(text: string | null | undefined, sourceCrs: string, maxVertices = 200_000): ParsedGeometry {
  const raw = text === null || text === undefined ? "" : String(text);
  const stripped = raw.trim();
  if (!stripped) return new ParsedGeometry(raw, null, null, [new Issue("empty_wkt", "error", "תא הגאומטריה ריק")]);
  let geom: Geometry;
  try {
    geom = readWkt(stripped);
  } catch (exc) {
    const msg = exc instanceof Error ? exc.message : String(exc);
    return new ParsedGeometry(raw, null, null, [new Issue("malformed_wkt", "error", `WKT לא תקין: ${msg}`)]);
  }

  const issues: Issue[] = [];
  const gt = geom.getGeometryType();
  if (!SUPPORTED_TYPES.has(gt)) {
    issues.push(new Issue("unsupported_type", "error", `סוג גאומטריה לא נתמך: ${gt}`));
    return new ParsedGeometry(raw, geom, null, issues);
  }
  if (geom.isEmpty()) {
    issues.push(new Issue("empty_geometry", "error", "הגאומטריה ריקה (EMPTY)"));
    return new ParsedGeometry(raw, geom, null, issues);
  }
  if (hasZ(geom)) {
    issues.push(new Issue("z_ignored", "warning", "לגאומטריה ערכי Z; הם נשמרים במקור אך אינם משמשים לחישוב"));
    geom = force2d(geom);
  }
  const n = geom.getNumPoints();
  if (n > maxVertices) {
    issues.push(new Issue("too_many_vertices", "error", `מספר הקודקודים (${n}) חורג מהמגבלה (${maxVertices})`));
    return new ParsedGeometry(raw, geom, null, issues);
  }

  let normalized: Geometry;
  try {
    normalized = toWgs84(geom, sourceCrs);
  } catch (exc) {
    if (!(exc instanceof CrsValidationError)) throw exc;
    issues.push(new Issue("invalid_crs", "error", exc.message));
    return new ParsedGeometry(raw, geom, null, issues);
  }

  issues.push(...checkLonlatRanges(normalized));
  issues.push(...validateTopology(normalized));
  return new ParsedGeometry(raw, geom, normalized, issues);
}

/** Invalid only because edges cross (bow-tie / figure-eight), with a non-empty enclosed area. */
function onlySelfIntersection(g: Geometry): boolean {
  if (!explainValidity(g).includes("Self-intersection")) return false;
  const fixed = makeValid(g);
  return !fixed.isEmpty() && fixed.getArea() > 0;
}

export function validateTopology(g: Geometry): Issue[] {
  const issues: Issue[] = [];
  const gt = g.getGeometryType();
  if (gt === "Polygon" || gt === "MultiPolygon") {
    const valid = isValidGeometry(g);
    if (!valid && onlySelfIntersection(g)) {
      // Allowed (user decision D-043): kept exactly as drawn/imported, never repaired. Computations
      // (containment, grading) use the area it encloses – see `computable`.
      issues.push(new Issue("self_intersecting_polygon", "warning", "הפוליגון חותך את עצמו"));
    } else if (!valid) {
      issues.push(new Issue("invalid_polygon", "error", `פוליגון לא תקין: ${explainValidity(g)}`));
    } else if (g.getArea() === 0) {
      issues.push(new Issue("degenerate_polygon", "error", "פוליגון בעל שטח אפס"));
    }
  } else if (gt === "LineString" || gt === "MultiLineString") {
    if (!isValidGeometry(g)) {
      issues.push(new Issue("invalid_line", "error", `קו לא תקין: ${explainValidity(g)}`));
    } else if (g.getLength() === 0) {
      issues.push(new Issue("degenerate_line", "error", "קו באורך אפס"));
    } else if (!g.isSimple()) {
      issues.push(new Issue("self_intersecting_line", "warning", "הקו חותך את עצמו"));
    }
  } else if (gt === "MultiPoint") {
    const keys = new Set<string>();
    let nan = 0;
    for (let i = 0; i < g.getNumGeometries(); i++) {
      const p = g.getGeometryN(i);
      const c = p.getCoordinate();
      if (!c) continue;
      if (Number.isNaN(c.x) || Number.isNaN(c.y)) nan++; // NaN never equals NaN (as in Python)
      else keys.add(`${c.x} ${c.y}`);
    }
    if (keys.size + nan !== g.getNumGeometries()) {
      issues.push(new Issue("duplicate_points", "warning", "קיימות נקודות כפולות"));
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------------------------------------------
// Boundary
// ---------------------------------------------------------------------------------------------------------------

export class BoundaryResult {
  constructor(
    public polygon: Geometry | null,
    public issues: Issue[],
    public converted_from_linestring = false,
  ) {}

  get convertedFromLinestring(): boolean {
    return this.converted_from_linestring;
  }

  get isValid(): boolean {
    return this.polygon !== null && !hasError(this.issues);
  }
}

/**
 * Turn a parsed boundary geometry into a validated Polygon (EPSG:4326).
 *
 * * A valid Polygon is accepted directly.
 * * A closed, simple LineString (a ring) is converted to a Polygon.
 * * Open lines are NOT closed automatically; invalid geometry is NOT repaired.
 */
export function normalizeBoundary(parsed: ParsedGeometry): BoundaryResult {
  const issues = [...parsed.issues];
  if (parsed.normalized === null || hasError(issues)) {
    issues.push(new Issue("boundary_unparseable", "error", "לא ניתן לפענח את גאומטריית התיחום"));
    return new BoundaryResult(null, issues);
  }

  const geom = parsed.normalized;
  const gt = geom.getGeometryType();
  if (gt === "Polygon") {
    if (!isValidGeometry(geom)) {
      // a boundary must be a simple polygon (self-intersection is allowed for objects only)
      issues.push(new Issue("boundary_invalid_polygon", "error", `פוליגון התיחום אינו תקין: ${explainValidity(geom)}`));
      return new BoundaryResult(null, issues);
    }
    return new BoundaryResult(geom, issues);
  }

  if (gt === "LineString") {
    const cs = geom.getCoordinates();
    if (!geom.isClosed()) {
      issues.push(
        new Issue(
          "boundary_not_closed",
          "error",
          "קו התיחום אינו סגור (הנקודה הראשונה שונה מהאחרונה). " + "המערכת אינה סוגרת קווים אוטומטית",
        ),
      );
      return new BoundaryResult(null, issues);
    }
    if (cs.length < 4) {
      issues.push(new Issue("boundary_too_few_vertices", "error", "קו תיחום סגור חייב לכלול לפחות 3 קודקודים שונים"));
      return new BoundaryResult(null, issues);
    }
    if (!geom.isSimple()) {
      issues.push(new Issue("boundary_self_intersection", "error", "קו התיחום חותך את עצמו ואינו טבעת פשוטה"));
      return new BoundaryResult(null, issues);
    }
    const poly = makePolygonFromRings([makeRing(cs.map((c) => coord(c.x, c.y)))]);
    if (!isValidGeometry(poly)) {
      issues.push(
        new Issue("boundary_invalid_polygon", "error", `הטבעת אינה יוצרת פוליגון תקין: ${explainValidity(poly)}`),
      );
      return new BoundaryResult(null, issues);
    }
    if (poly.getArea() === 0) {
      issues.push(new Issue("boundary_degenerate", "error", "שטח התיחום הוא אפס"));
      return new BoundaryResult(null, issues);
    }
    issues.push(new Issue("boundary_converted", "info", "קו סגור ותקין הומר לפוליגון תיחום"));
    return new BoundaryResult(poly, issues, true);
  }

  issues.push(
    new Issue(
      "boundary_unsupported_type",
      "error",
      `גאומטריית תיחום מסוג ${gt} אינה נתמכת (נדרש POLYGON או LINESTRING סגור)`,
    ),
  );
  return new BoundaryResult(null, issues);
}

// ---------------------------------------------------------------------------------------------------------------
// Containment
// ---------------------------------------------------------------------------------------------------------------

function components(g: Geometry): Geometry[] {
  if (g.getGeometryType() !== "GeometryCollection") return [g];
  const out: Geometry[] = [];
  for (let i = 0; i < g.getNumGeometries(); i++) out.push(...components(g.getGeometryN(i)));
  return out.filter((c) => !c.isEmpty());
}

/**
 * Topological containment of `geom` relative to `boundary`.
 *
 * * INSIDE            – entirely in the interior (does not touch the boundary line)
 * * TOUCHES_BOUNDARY  – inside or outside but sharing only boundary points/edges
 *                       (no part beyond the boundary's interior), or touching from outside
 * * PARTIALLY_OUTSIDE – part inside, part outside
 * * OUTSIDE           – no common point at all
 */
export function classifyContainment(boundary: Geometry, geom: Geometry): Containment {
  const g = computable(geom);
  if (g.isEmpty()) return "OUTSIDE"; // no predicate holds for an empty geometry
  // jsts's relate does not accept GeometryCollections (make_valid output with collapsed parts): evaluate per part.
  const parts = components(g);
  const im = parts.map((p) => boundary.relate(p));
  if (im.every((m) => m.matches("T**FF*FF*"))) return "INSIDE"; // contains_properly
  if (im.every((m) => m.matches("T*****FF*") || m.matches("*T****FF*") || m.matches("***T**FF*") || m.matches("****T*FF*"))) {
    return "TOUCHES_BOUNDARY"; // covers
  }
  if (!im.some((m) => !m.matches("FF*FF****"))) return "OUTSIDE"; // not intersects
  // touches: they intersect and the interiors do not
  if (im.every((m) => m.matches("F********"))) return "TOUCHES_BOUNDARY";
  return "PARTIALLY_OUTSIDE";
}

// ---------------------------------------------------------------------------------------------------------------
// Lines (local metric projection)
// ---------------------------------------------------------------------------------------------------------------

export class LineSnap {
  constructor(
    /** Snapped position on the line (EPSG:4326). */
    public point: Geometry,
    /** Metric distance from the requested position to the line. */
    public offset_m: number,
    /** Geodesic distance from the line start to the snapped position. */
    public along_m: number,
  ) {}

  get offsetM(): number {
    return this.offset_m;
  }

  get alongM(): number {
    return this.along_m;
  }
}

interface IndexedLine {
  project(c: Coordinate): number;
  extractPoint(index: number): Coordinate;
}

const indexed = (line: Geometry) => new LengthIndexedLine(line) as unknown as IndexedLine;

/** shapely `line.project(point)`. */
export function lineProject(line: Geometry, p: Geometry): number {
  return indexed(line).project(p.getCoordinate()!);
}

/** shapely `line.interpolate(distance)`. */
export function lineInterpolate(line: Geometry, distance: number): Geometry {
  const c = indexed(line).extractPoint(distance);
  return factory.createPoint(coord(c.x, c.y));
}

/** shapely.ops.substring (distances in the line's units). */
export function substring(line: Geometry, startDist: number, endDist: number): Geometry {
  const length = line.getLength();
  if (startDist === endDist) return lineInterpolate(line, startDist);
  if (startDist >= length && endDist >= length) return lineInterpolate(line, length);
  if (-startDist >= length && -endDist >= length) return lineInterpolate(line, 0);
  if (startDist < 0 && 0 < endDist && Math.abs(startDist) + endDist === length) return lineInterpolate(line, endDist);
  if (endDist < 0 && 0 < startDist && Math.abs(endDist) + startDist === length) return lineInterpolate(line, startDist);

  const startPoint = lineInterpolate(line, startDist).getCoordinate()!;
  const endPoint = lineInterpolate(line, endDist).getCoordinate()!;
  if (startDist < 0) startDist = length + startDist;
  if (endDist < 0) endDist = length + endDist;
  const reverse = startDist > endDist;
  if (reverse) [startDist, endDist] = [endDist, startDist];
  startDist = Math.max(startDist, 0);

  let vertices: Coordinate[] = [reverse ? endPoint : startPoint];
  const cs = line.getCoordinates();
  let current = 0;
  for (let i = 0; i + 1 < cs.length; i++) {
    const p1 = cs[i];
    const p2 = cs[i + 1];
    if (startDist < current && current < endDist) vertices.push(p1);
    else if (current >= endDist) break;
    current += ((p2.x - p1.x) ** 2 + (p2.y - p1.y) ** 2) ** 0.5;
  }
  vertices.push(reverse ? startPoint : endPoint);
  if (reverse) vertices = vertices.reverse();
  return makeLine(vertices.map((c) => coord(c.x, c.y)));
}

/** Nearest point on `line` to (lon, lat), computed in a local metric projection. */
export function snapToLine(line: Geometry, lon: number, lat: number): LineSnap {
  const { fwd, inv } = localAeqdTransforms(lon, lat);
  const pline = transformGeometry(line, fwd);
  const [px, py] = fwd(lon, lat);
  const ppt = point(px, py);
  const d = lineProject(pline, ppt);
  const snappedLocal = lineInterpolate(pline, d);
  const offset = ppt.distance(snappedLocal);
  const [sx, sy] = inv(snappedLocal.getX(), snappedLocal.getY());
  const snapped = point(sx, sy);
  const along = d > 0 ? geodesicLengthM(substring(line, 0, lineProject(line, snapped))) : 0.0;
  return new LineSnap(snapped, offset, along);
}

export function distanceToLineM(line: Geometry, lon: number, lat: number): number {
  const { fwd } = localAeqdTransforms(lon, lat);
  const [px, py] = fwd(lon, lat);
  return transformGeometry(line, fwd).distance(point(px, py));
}

/** shapely `representative_point()` (GEOS point on surface). */
export function representativePoint(g: Geometry): Geometry {
  return g.getInteriorPoint();
}

/**
 * Buffer a WGS84 geometry by a distance in metres.
 *
 * Uses a local azimuthal equidistant projection centred on the geometry, so the buffer distance is metric and not
 * a naive degree offset.
 */
export function metricBuffer(g: Geometry, meters: number): Geometry {
  if (meters <= 0) return g;
  const c = representativePoint(g);
  const { fwd, inv } = localAeqdTransforms(c.getX(), c.getY());
  const projected = transformGeometry(g, fwd);
  const buffered = projected.buffer(meters, 16);
  return transformGeometry(buffered, inv);
}

// ---------------------------------------------------------------------------------------------------------------
// Geodesic measures (pyproj Geod.geometry_area_perimeter / geometry_length)
// ---------------------------------------------------------------------------------------------------------------

function polygonAreaPerimeter(cs: Coordinate[]): [number, number] {
  const p = GEOD.Polygon(false);
  for (const c of cs) p.AddPoint(c.y, c.x);
  const r = p.Compute(false, true);
  return [r.area ?? 0, r.perimeter ?? 0];
}

function lineLength(cs: Coordinate[]): number {
  let total = 0;
  for (let i = 0; i + 1 < cs.length; i++) {
    total += GEOD.Inverse(cs[i].y, cs[i].x, cs[i + 1].y, cs[i + 1].x).s12 ?? 0;
  }
  return total;
}

/** pyproj `Geod.geometry_area_perimeter` (signed area: counter-clockwise positive). */
export function geometryAreaPerimeter(g: Geometry): [number, number] {
  const t = g.getGeometryType();
  if (t === "Point" || t === "LineString" || t === "LinearRing") return polygonAreaPerimeter(g.getCoordinates());
  if (t === "Polygon") {
    if (g.isEmpty()) return [0, 0];
    let [area, perimeter] = polygonAreaPerimeter(g.getExteriorRing().getCoordinates());
    for (let i = 0; i < g.getNumInteriorRing(); i++) {
      area += polygonAreaPerimeter(g.getInteriorRingN(i).getCoordinates())[0];
    }
    return [area, perimeter];
  }
  let area = 0;
  let perimeter = 0;
  for (let i = 0; i < g.getNumGeometries(); i++) {
    const [a, p] = geometryAreaPerimeter(g.getGeometryN(i));
    area += a;
    perimeter += p;
  }
  return [area, perimeter];
}

export function geodesicAreaM2(g: Geometry): number {
  return Math.abs(geometryAreaPerimeter(g)[0]);
}

/** pyproj `Geod.geometry_length` (a polygon's length is its exterior ring). */
export function geodesicLengthM(g: Geometry): number {
  const t = g.getGeometryType();
  if (t === "Point" || t === "LineString" || t === "LinearRing") return lineLength(g.getCoordinates());
  if (t === "Polygon") return g.isEmpty() ? 0 : lineLength(g.getExteriorRing().getCoordinates());
  let total = 0;
  for (let i = 0; i < g.getNumGeometries(); i++) total += geodesicLengthM(g.getGeometryN(i));
  return total;
}

// ---------------------------------------------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------------------------------------------

/** shapely `geom.bounds` as a list: [minx, miny, maxx, maxy] (NaN for an empty geometry). */
export function bbox(g: Geometry): [number, number, number, number] {
  const e = g.getEnvelopeInternal();
  if (g.isEmpty() || e.isNull()) return [NaN, NaN, NaN, NaN];
  return [e.getMinX(), e.getMinY(), e.getMaxX(), e.getMaxY()];
}

/** shapely `geom.geom_type`. */
export function geomType(g: Geometry): string {
  return g.getGeometryType();
}
