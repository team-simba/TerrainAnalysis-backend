/**
 * Coordinate reference systems (offline – no lookups over the network).
 *
 * proj4js has no EPSG database, so the codes this program can transform are listed here explicitly: WGS84
 * (4326 / 4979 / 4978-free subset), Web Mercator, the Israeli grids, and the UTM zones (WGS84 and ETRS89). Anything
 * else may be given as a PROJ string (`+proj=…`) or OGC WKT. An unknown code is an explicit error – never a guess.
 */
import proj4 from "proj4";

export const WGS84 = "EPSG:4326";

export class CrsValidationError extends Error {}

const DEFS: Record<number, string> = {
  4326: "+proj=longlat +datum=WGS84 +no_defs",
  4979: "+proj=longlat +datum=WGS84 +no_defs",
  4258: "+proj=longlat +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +no_defs",
  4269: "+proj=longlat +datum=NAD83 +no_defs",
  3857: "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs",
  900913: "+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs",
  3395: "+proj=merc +lon_0=0 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs",
  // Israel: Israeli Transverse Mercator (new Israeli grid) and its geographic CRS. Datum shift = the one PROJ picks
  // ("Israel 1993 to WGS 84 (2)", coordinate-frame rotations written here in proj4js position-vector form)
  2039: "+proj=tmerc +lat_0=31.7343936111111 +lon_0=35.2045169444444 +k=1.0000067 +x_0=219529.584 +y_0=626907.39 +ellps=GRS80 +towgs84=23.772,17.49,17.859,-0.3132,-1.85274,1.67299,-5.4262 +units=m +no_defs",
  4141: "+proj=longlat +ellps=GRS80 +towgs84=23.772,17.49,17.859,-0.3132,-1.85274,1.67299,-5.4262 +no_defs",
  // Israeli Grid 05 (Israel 1993 / ITM via IG05) – same projection parameters as ITM
  6991: "+proj=tmerc +lat_0=31.7343936111111 +lon_0=35.2045169444444 +k=1.0000067 +x_0=219529.584 +y_0=626907.39 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs",
  // Palestine 1923 / Israeli CS Grid (old Israeli grid)
  28193: "+proj=cass +lat_0=31.7340969444444 +lon_0=35.2120805555556 +x_0=170251.555 +y_0=1126867.909 +a=6378300.789 +b=6356566.435 +towgs84=-275.7224,94.7824,340.8944,-8.001,-4.42,-11.821,1 +units=m +no_defs",
  28191: "+proj=cass +lat_0=31.7340969444444 +lon_0=35.2120805555556 +x_0=170251.555 +y_0=126867.909 +a=6378300.789 +b=6356566.435 +towgs84=-275.7224,94.7824,340.8944,-8.001,-4.42,-11.821,1 +units=m +no_defs",
  28192: "+proj=tmerc +lat_0=31.7340969444444 +lon_0=35.2120805555556 +k=1 +x_0=170251.555 +y_0=1126867.909 +a=6378300.789 +b=6356566.435 +towgs84=-275.7224,94.7824,340.8944,-8.001,-4.42,-11.821,1 +units=m +no_defs",
};

/** Zone-based codes: WGS84 / UTM north (326zz) and south (327zz), ETRS89 / UTM (258zz). */
function generated(code: number): string | null {
  const zone = code % 100;
  if (zone >= 1 && zone <= 60) {
    if (code - zone === 32600) return `+proj=utm +zone=${zone} +datum=WGS84 +units=m +no_defs`;
    if (code - zone === 32700) return `+proj=utm +zone=${zone} +south +datum=WGS84 +units=m +no_defs`;
    if (code - zone === 25800 && zone >= 28 && zone <= 38) return `+proj=utm +zone=${zone} +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs`;
  }
  return null;
}

/** EPSG number of a code like "EPSG:2039" / "epsg:2039", or null. */
export function epsgNumber(text: string): number | null {
  const m = /^\s*EPSG\s*:\s*(\d+)\s*$/i.exec(text);
  return m ? Number(m[1]) : null;
}

const cache = new Map<string, string>();

/** The proj4 definition of a CRS given as "EPSG:<n>", a PROJ string or WKT. Throws CrsValidationError. */
export function resolveCrs(crsText: string): string {
  const hit = cache.get(crsText);
  if (hit) return hit;
  const text = (crsText ?? "").trim();
  let def: string | null = null;
  const n = epsgNumber(text);
  if (n !== null) def = DEFS[n] ?? generated(n);
  else if (text.startsWith("+proj=")) def = text;
  else if (/^(PROJCS|GEOGCS|PROJCRS|GEOGCRS)\[/i.test(text)) def = text;
  if (def === null) throw new CrsValidationError(`מערכת קואורדינטות לא מוכרת: ${crsText}`);
  try {
    proj4(def, DEFS[4326]); // throws for an unusable definition
  } catch {
    throw new CrsValidationError(`מערכת קואורדינטות לא מוכרת: ${crsText}`);
  }
  cache.set(crsText, def);
  return def;
}

/** True when the CRS is geographic WGS84 lon/lat (no transformation needed). */
export function isWgs84(crsText: string): boolean {
  const n = epsgNumber(crsText);
  return n === 4326 || n === 4979 || resolveCrs(crsText) === DEFS[4326];
}

export type XY = [number, number];
export type Transform = (x: number, y: number) => XY;

const trCache = new Map<string, Transform>();

/** (x, y) → (x, y) between two CRSs, always in x = easting / longitude order. */
export function transformer(src: string, dst: string): Transform {
  const key = `${src}\u0000${dst}`;
  const hit = trCache.get(key);
  if (hit) return hit;
  let fn: Transform;
  if (src === dst || (isWgs84(src) && isWgs84(dst))) fn = (x, y) => [x, y];
  else {
    const conv = proj4(resolveCrs(src), resolveCrs(dst));
    fn = (x, y) => {
      const [ox, oy] = conv.forward([x, y]) as [number, number];
      return [ox, oy];
    };
  }
  trCache.set(key, fn);
  return fn;
}

/** A local azimuthal equidistant projection centred on (lon, lat) – metres, for local metric operations. */
export function localAeqd(lon: number, lat: number): string {
  return `+proj=aeqd +lat_0=${lat} +lon_0=${lon} +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs`;
}

export function transformCoords(coords: XY[], src: string, dst: string): XY[] {
  const tr = transformer(src, dst);
  return coords.map(([x, y]) => tr(x, y));
}

/** EPSG code for a GeoTIFF (ProjectedCSTypeGeoKey / GeographicTypeGeoKey), as "EPSG:<n>". */
export function geoTiffCrs(geoKeys: Record<string, unknown>): string {
  const proj = geoKeys.ProjectedCSTypeGeoKey as number | undefined;
  const geog = geoKeys.GeographicTypeGeoKey as number | undefined;
  const code = proj && proj !== 32767 ? proj : geog && geog !== 32767 ? geog : null;
  if (!code) throw new CrsValidationError("לקובץ הרסטר אין מערכת קואורדינטות מוכרת (EPSG)");
  const crs = `EPSG:${code}`;
  resolveCrs(crs);
  return crs;
}
