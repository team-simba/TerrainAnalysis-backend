# Porting the Python backend to TypeScript – conventions

The original server (Python / FastAPI) is kept for reference in `reference/python-app/` (code) and
`reference/python-tests/` (pytest suite). The TypeScript port must behave the same: same HTTP paths, JSON fields,
status codes, error codes and Hebrew messages, same MongoDB documents (an existing database is used as is).

## Layout
| Python | TypeScript |
|---|---|
| `app/config.py` | `src/config.ts` (`getSettings()`, `dirs.*`) |
| `app/database/mongo.py`, `session.py` | `src/db/mongo.ts` (driver helpers, `withTransaction`) |
| `app/models/orm.py` | `src/db/models.ts` (document types + defaults/indexes) |
| `app/models/schemas.py` | zod schemas next to the route that uses them (`src/api/*.ts`) |
| `app/api/<x>.py` | `src/api/<x>.ts` (camelCase file names: `examVideo.ts`) exporting `router` |
| `app/services/<pkg>/<x>.py` | `src/services/<pkg>/<x>.ts` (camelCase: `fixedArea.ts`, `adminAuth.ts`) |
| `tests/**/test_x.py` | `test/**/x.test.ts` (vitest) |

## Rules
- ESM, `NodeNext`: relative imports end with `.js` (`import { x } from "./core.js"`).
- Function names camelCase; JSON/Mongo field names stay snake_case exactly as in Python.
- Database: use the helpers in `src/db/mongo.ts` (`get`, `find`, `findOne`, `ins`, `upd`, `updMany`, `del`, `count`,
  `col`, `withTransaction`). Documents keep `_id` as the primary key; API output maps `_id` → `id` where Python did.
  A Python request handler that does several writes and one `session.commit()` → wrap those writes in
  `withTransaction(async () => …)`.
- Everything that touches the database or files is `async`.
- Errors in routes: `throw new ApiError(status, code, message, details?)` (`src/http/errors.ts`); route handlers are
  wrapped with `h(async (req, res) => …)` – returning a value sends it as JSON. Bodies are validated with
  `parse(zodSchema, req.body)` (422 `validation_error`, like FastAPI).
- Pydantic `datetime` fields: return `Date` objects (JSON → ISO string).
- CRS: `src/services/geometry/crs.ts` (`resolveCrs`, `transformer`, `WGS84`, `CrsValidationError`, `localAeqd`).
- Geometry: `jsts` (JTS port – the same model as shapely/GEOS); WKT read/write with jsts `WKTReader` / `WKTWriter`.
- Geodesic math (pyproj `Geod(ellps="WGS84")`): `geographiclib-geodesic` (`Geodesic.WGS84`) – the same algorithm.
- Rasters: `geotiff` (COG with overviews, masks), PNG via `pngjs`, JPEG via `jpeg-js`.
- Excel: `exceljs`.
- Never invent tolerances, terrain or results; never silently repair geometry (see the project rules in CLAUDE.md).
- Tests: `test/helpers.ts` – `freshEnv()` (empty database + data folder), `makeClient()` (supertest client acting as
  the instructor). Port the pytest tests one to one where possible (same inputs, same expected values).
- Run: `npm test`, `npx tsc --noEmit` (TypeScript 7).

## Already ported (use these, do not rewrite them)
- `src/services/geometry/core.ts` – shapely/pyproj equivalent: `readWkt`, `writeWkt` (shapely `.wkt` format),
  `parseWkt`, `normalizeBoundary`, `classifyContainment`, `snapToLine`, `distanceToLineM`, `metricBuffer`,
  `geodesicAreaM2`, `geodesicLengthM`, `toGeojson`, `fromGeoJson`, `bbox`, `representativePoint`, `point`,
  `lineString`, `polygon`, `coordsOf`, `geomType`, `lineProject`, `lineInterpolate`, `substring`, `GEOD`
  (geographiclib – only via this export), classes `Issue`, `ParsedGeometry`, `BoundaryResult`, `LineSnap`.
- `src/services/geometry/boundary.ts` – `boundaryFeature`, `areaBoundary`, `containment`, `reclassifyArea`,
  `applyBoundary(area, poly)` (updates `area` in place and in the db), `parseBoundary` → `[poly|null, issues]`.
- `src/services/datasets/raster.ts` – async `RasterHandle` (`sampleBilinear` …) and tile functions.
- `src/services/datasets/registry.ts` – `getHandle(ds, kind)`, `datasetForTiles`, `closeAllHandles`,
  `registerFromManifest(folder)`, `scanDatasets()`, `datasetCovers`, `autoAssignDataset(area)` (writes the area),
  `generateDemoDataset(bounds)`, `DEMO_DATASET_ID`, `DatasetError`, `boxWkt`.
- `src/services/measurement/engine.ts` – `Context`, `Result.toDict()`, `elevation`, `distance`, `profile`, `slope`,
  `geodesicDistance`, `inv`, `fwd`, `ecef`, `MeasurementError` (all async where they sample).
- `src/services/fixedArea.ts` – `loadSpec`, `fixedAreaId`, `fixedHomeBbox`, `areasLocked`, `fixedDatasetId`,
  `ensureFixedArea()`.
- `src/services/adminAuth.ts`, `src/services/backup.ts`, `src/db/migrate.ts`, `src/api/admin.ts`.
- `src/api/common.ts` – `areaOut`, `datasetOut` (async), `featureOut`, `getAreaOr404`, `resolveArea`,
  `ensureAreasUnlocked`, `ensureBoundaryMutable`, `isAdmin`, `ensureAdmin`, `requireAdmin` (middleware), `clientId`,
  `isPersonal`, `visibleTo`, `getFeatureOr404`, `SHARED_OWNER`, `q(req, name)` (query string).
- `src/app.ts` registers the routers of `src/api/{routes,imports,features,exercises,admin,instructor,layers,
  examVideo,help}.ts` under `/api/v1` (each exports `router`; paths inside a router are relative to `/api/v1`).
