/** pytest.approx: |actual - expected| <= max(rel * |expected|, abs) (defaults rel=1e-6, abs=1e-12). */
import { expect } from "vitest";
import { GEOD } from "../src/services/geometry/core.js";

export function approx(actual: number, expected: number, o: { rel?: number; abs?: number } = {}): void {
  const rel = o.rel ?? (o.abs !== undefined ? 0 : 1e-6);
  const tol = Math.max(rel * Math.abs(expected), o.abs ?? 1e-12);
  expect(Math.abs(actual - expected), `${actual} ≈ ${expected} ± ${tol}`).toBeLessThanOrEqual(tol);
}

/** pyproj Geod(ellps="WGS84").inv(lon1, lat1, lon2, lat2) → distance (m). */
export function geodDist(lon1: number, lat1: number, lon2: number, lat2: number): number {
  return GEOD.Inverse(lat1, lon1, lat2, lon2).s12!;
}
