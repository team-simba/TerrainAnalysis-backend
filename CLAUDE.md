# CLAUDE.md – backend rules

The project is two folders side by side: `TerrainAnalysis-backend` (this one: Node + TypeScript + Express + MongoDB)
and `TerrainAnalysis-frontend` (React + Vite + TypeScript). Shared project documents (decisions, progress, contracts)
live in `docs/` here.

Start of every session: read this file and `docs/PROGRESS.md`, inspect the repo, run the tests, then continue from the
next incomplete milestone. Talk to the user in Hebrew; code in English.

## Hard rules
- Fully offline runtime: no CDN, no online tiles/geocoding/telemetry. The server binds 127.0.0.1 unless `TA_HOST`
  says otherwise (containers set `0.0.0.0`). The frontend E2E test fails on any non-local request; keep it that way.
- All application data lives in MongoDB (`TA_MONGO_URI` / `TA_MONGO_DB` from a git-ignored `.env`; never commit
  credentials). Map rasters stay files. Document shapes = `src/db/models.ts` (the same documents the earlier Python
  server wrote – an existing database is used as is).
- Never fabricate terrain, measurements or grading. Synthetic data is DEMO only, labelled everywhere (area name
  prefix `[DEMO]`, dataset status `DEMO`, UI banner). DEMO datasets are never auto-assigned to real areas.
- The backend is authoritative for geometry validation, CRS transforms, elevation sampling, measurements, grading.
  Cesium is for display only; the rendered mesh is never a measurement source.
- Never repair or auto-close geometries silently. Invalid rows are preserved and flagged, not dropped.
- Never hardcode the simulation area, its name or coordinates. The one fixed area is data in `seed/area.json`
  (+ `seed/datasets/`), ensured active on start-up and after restore (`src/services/fixedArea.ts`); tests disable it
  (`TA_SEED_DIR` → an empty folder).
- CRS is always explicit (`source_crs` + `crs_confirmed`). Normalized geometry = EPSG:4326 (lon, lat). Supported CRS
  codes are listed in `src/services/geometry/crs.ts` (offline – an unknown code is an error, never a guess).
- Browsers never send file paths. Uploads get a server-side token; datasets are scanned from `data/datasets/`.
- Drawings and layers belong to a device (`owner_id` from the `X-TA-Client` header, `api/common.isPersonal`);
  imported data, the boundary and exam material are shared. Never list another device's drawings.
- One geometry model (`geo_features` with `role`) for imported and user-created objects. Line points are features
  with `parent_feature_id` + `properties.kind = "line_point"`.
- Grading only reads the submission snapshot; bump `ENGINE_VERSION` in `src/services/grading/engine.ts` whenever
  grading behaviour changes. Never add default tolerances.
- Schema changes that need existing documents converted bump `SCHEMA_VERSION` in `src/db/migrate.ts` with the step.
- API contract changes must be mirrored in the frontend (`src/api/types.ts` there) and `docs/DATA-CONTRACTS.md`.

## Commands
- Tests: `npm test` (throw-away MongoDB via mongodb-memory-server; a real server: `TA_TEST_MONGO_URI=<uri> npm test`)
- Types: `npx tsc --noEmit` · build: `npm run build` · run: `npm run dev` (port 8765, `.env`)
- Throw-away servers: `npx tsx scripts/throwawayServer.ts preview` (8797) / `e2e` (8799, used by the frontend's
  Playwright config)
- Closed network (Windows, D-080): `npm run prepare-offline` → copy both folders → `start.cmd` (`src/offline.ts`: the
  server's Node.js + the network MongoDB from `TA_MONGO_URI` in offline-settings.env; `--bundle-runtime` bundles both).
  Guide: INSTALL-he.md
- Map rebuild (outside the network only, Python): `tools/datasets/` (see docs/DATASET-ACQUISITION.md)

## Conventions
- `src/api/*.ts` – Express routers (`h()` wrapper, `parse(zod)`, `ApiError`); `src/services/**` – logic;
  `src/db/mongo.ts` – database helpers (`withTransaction` for multi-write changes).
- Record significant decisions in `docs/DECISIONS.md`; update `docs/PROGRESS.md` after each milestone.
