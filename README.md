# Terrain Analysis Simulator – backend ("חדר ניתוח")

Node + TypeScript + Express + MongoDB. The REST API (`/api/v1`) of the offline terrain-analysis training simulator:
simulation area and its map (elevation + imagery tiles), geometry validation and CRS transforms, measurements from the
original DEM, Excel import, drawings and layers, exams, grading, instructor mode, backups.

The UI is the sibling folder `TerrainAnalysis-frontend`.

## Layout
```
src/api/          Express routers (/api/v1/...)
src/services/     geometry (jsts, proj4, geographiclib) · datasets (geotiff rasters, tiles) · measurement ·
                  imports (exceljs) · exercises · grading · backups · instructor auth · fixed area
src/db/           MongoDB documents (models.ts), helpers, schema version
seed/             the fixed simulation area (area.json + its map – rasters are not in git, see tools/datasets)
tools/datasets/   Python scripts that rebuild the map from its public sources (outside the network only)
start.cmd         closed network (Windows): starts the site on the server's Node.js + MongoDB – see INSTALL-he.md
scripts/          prepareOffline.ts (bundles Node.js + MongoDB + builds), throw-away dev/E2E servers
test/             vitest (unit, geospatial, API integration on a throw-away MongoDB)
docs/             decisions, progress, architecture, API, data contracts, accuracy, offline
reference/        the earlier Python implementation and its tests (kept for comparison during the port)
```

## Development
Node.js 22+.
```
npm install
copy .env.example .env      # set TA_MONGO_URI
npm run dev                 # http://127.0.0.1:8765
npm test
```
The frontend's dev server (`npm run dev` in `TerrainAnalysis-frontend`) proxies `/api` to port 8765.

## Closed network (Windows server with Node.js and MongoDB)
The two folders are the whole system. On the development computer run `npm run prepare-offline` (builds both folders,
nothing is downloaded), copy both folders side by side to the server, set `TA_MONGO_URI` in `offline-settings.env`
and double-click `start.cmd`: the site is at `http://<server>:8080` for every computer in the network.
`--bundle-runtime` also bundles Node.js and MongoDB for a server that has neither.
Step by step (Hebrew): [INSTALL-he.md](INSTALL-he.md). `Dockerfile` / `render.yaml` are for the internet test site.
# TerrainAnalysis-backend
