# Architecture

```
Browser UI (React + CesiumJS)  ──same-origin HTTP──▶  FastAPI (127.0.0.1)  ──▶  SQLite (Alembic)
   display, interaction               /api/v1              │
                                                            ├─ Shapely / PyProj  (geometry, CRS, geodesy)
                                                            └─ Rasterio / GDAL   (DEM sampling, tiles)
```

## Frontend (`apps/web`)
| Module | Responsibility |
|---|---|
| `map/MapController.ts` | Owns the Cesium `Viewer`. Offline config (no ion, no base layer), terrain/imagery providers pointing at the local backend, entity rendering, picking, 2D/3D morph, camera moves, scale. |
| `map/MapView.tsx` | Mounts the controller and subscribes it to the store. No business logic. |
| `tools/TeleportTool.ts` | Teleport workflow (validate → coverage → backend elevation → morph to 3D → camera → clearance → highlight). |
| `tools/MeasureTool.ts` | Collects map points; all values come from `/measure/*`. |
| `tools/drawing/DrawingEngine.ts` | DrawingToolEngine: tool state machine + command-based undo/redo over injected persistence. |
| `tools/drawing/interaction.ts` | Map input / keyboard → engine routing, line hit-testing, snap tolerance from screen scale. |
| `tools/drawing/geometry.ts` | Lossless WKT emission, draft validation (self-intersection), preview geometry helpers. |
| `exercises/session.ts` | Exercise session (zustand): attempts, drafts, debounced autosave, confirm/reopen, navigation, per-question tool activation, feature→answer binding. |
| `exercises/ResultsView.tsx` | Results, manual review, reproducibility check, reference overlay. |
| `exercises/ExercisePanel.tsx` | Right-panel UI: exercise list/resume, question navigation, answer controls per type. |
| `tools/coordinates.ts` | Explicit-axis-order coordinate parsing/formatting. |
| `state/appStore.ts` | Zustand store: areas, dataset, features, selection, view mode, morphing lock, tool, teleport, measurement. |
| `components/*` | Hebrew RTL UI (top bar, objects/measure panel, question panel, import wizard, dataset dialog, status bar). |

Mode switching uses Cesium scene morphing. The visible rectangle is captured before the morph
and restored after `morphComplete`; interactions are locked (`morphing`) during the transition.
Geometries are stored in the store/DB as lon/lat and never modified by a mode change.

## Backend (`backend/app`)
| Package | Responsibility |
|---|---|
| `services/geometry/core.py` | WKT parsing/validation, CRS normalization to EPSG:4326, boundary normalization (closed LineString → Polygon), topological containment, metric buffer (local AEQD), geodesic area/length. |
| `services/imports/excel.py` | XLSX sheet listing, header detection, column mapping, row parsing, duplicate detection, boundary detection, preview, transactional commit. |
| `services/imports/fixtures.py` | Synthetic fixture workbook (tests + DEMO). |
| `services/datasets/registry.py` | Dataset manifests (`data/datasets/*/dataset.json`), checksums, coverage, auto-assignment, DEMO DEM generation. |
| `services/datasets/raster.py` | Authoritative bilinear DEM sampling; visualization heightmap/imagery tiles (GeographicTilingScheme). |
| `services/measurement/engine.py` | Distance (geodesic / ECEF 3D / surface profile), elevation, slope. Result envelope with dataset + quality metadata. |
| `services/exercises/` | Question schemas, definition/answer validation, DEMO exercise. |
| `api/exercises.py` | Exercises, versions, attempts, answers. |
| `services/grading/engine.py` | Deterministic grading per question type (engine version recorded). |
| `services/grading/submission.py` | Snapshot, submit (transactional, locks), manual review, verification. |
| `api/routes.py` | Versioned REST API; structured errors `{error:{code,message,details}}`. |

## Terrain pipeline (MVP)
Terrain is served as **heightmap tiles generated on demand from the original GeoTIFF**
(`/datasets/{id}/terrain/{z}/{x}/{y}`) and consumed by Cesium's `CustomHeightmapTerrainProvider`.
This works with any GDAL-readable DEM in any CRS without a separate tiling toolchain. A pre-built
quantized-mesh pipeline can replace it later (see DECISIONS D-004). Visualization tiles are never
used for measurement.

## Packaged mode
The backend serves `apps/web/dist` from the same origin, so the product is one local process
(M9 will bundle it with a launcher). The production HTML carries a CSP with `connect-src 'self'`.
