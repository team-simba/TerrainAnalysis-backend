# Accuracy policy

Numerical accuracy requirements for the product have **not been set yet**. Until they are:

1. No result is described as professionally accurate unless its dataset is `VERIFIED` (requires a validation report).
2. Every measurement carries dataset id/version, quality status and the CRS/vertical datum context.
3. Computation precision (float64, Karney geodesics) is not source-data accuracy; uncertainty is copied from the dataset
   manifest (`accuracy`) and is `null` when unknown.
4. Missing elevation → explicit error (`no_elevation_dataset`, `nodata`, `outside_coverage`). Values are never invented.

## Methods
| Measurement | Method id | Notes |
|---|---|---|
| Horizontal distance | `geodesic_wgs84_karney` | pyproj `Geod.inv`, sum of segments |
| Elevation | `raster_bilinear_original_dem` | Bilinear between pixel centres of the original raster, in its own CRS; NoData in any of the 4 neighbours → NoData |
| Straight 3D | `ecef_chord_with_dem_heights` | ECEF chord using DEM heights as ellipsoidal heights (geoid separation not applied – warning returned) |
| Surface distance | `dem_profile_sampling_geodesic` | Geodesic densified at the dataset resolution; Σ√(dh²+dz²) |
| Slope | `average_slope_endpoints_dem` | (z_B − z_A) / geodesic distance; % and degrees; direction |
| Area | geodesic (pyproj `geometry_area_perimeter`) | |
| Buffer | local azimuthal-equidistant projection centred on the geometry | metric, not degree-based |

## Grading methods (M8)
| Type | Method id | Computation |
|---|---|---|
| Point | `geodesic_distance_wgs84` | Karney geodesic between answer and accepted point ≤ `tolerance_m` |
| Line | `buffer_coverage_local_aeqd` | reference length inside buffer(answer, `buffer_m`) / reference length (and the reverse for precision), metric local AEQD |
| Polygon | `iou_local_aeqd` | area(A∩R)/area(A∪R) in local AEQD; optional area ratio |
| Numeric | `numeric_tolerance` | \|given − expected\| ≤ max(tolerance_abs, \|expected\|·tolerance_rel); expected may be a DEM measurement frozen at submission |

Thresholds always come from the exercise author. The DEMO thresholds are labelled "DEMO author".

## Reference tests (independent values)
- 1° longitude on the equator = a·π/180 = 111 319.490 793 m (to 1e-6 m).
- 1° meridian arc at the equator = 110 574.389 m (to 0.01 m).
- EPSG:4326 (3°E, 0°) → UTM 31N = (500 000, 0) by definition.
- DEM plane z = 100 + 1000·(lon − 0.01): bilinear sampling of a plane is exact → elevation, slope, surface
  distance asserted to 1e-6 m; ECEF chord vs. analytic chord at mean height to 1e-6 relative.
- Metric buffer of 1000 m checked geodesically to 0.2 %.

## Installed real data
`copernicus-glo30-n32e035` is a **DSM** (surface incl. buildings and vegetation) with EGM2008 heights; the stated 4 m LE90 is the
product specification, not a local validation → quality status `UNVERIFIED` on every measurement.

## Known accuracy limitations
- Visual terrain heights in Cesium are DEM heights placed on the ellipsoid (no geoid correction). In Israel the
  geoid undulation is roughly +17…+21 m, so the rendered surface is offset vertically. Display only – never measured.
- Rendered terrain at coarse zoom levels is resampled; small DEMs may be invisible at global zoom.
