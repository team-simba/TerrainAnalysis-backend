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

## Offline Docker (Linux x64 or Docker Desktop in Linux containers mode)
Download **TerrainAnalysis-USB-linux-amd64.zip** from the [latest release](https://github.com/team-simba/TerrainAnalysis-backend/releases/latest).
Extract the ZIP and copy the whole `TerrainAnalysis` directory. Open `guide.html` for Hebrew instructions.
Run `start.cmd` on Windows or `sh start.sh` on Linux. The site is at http://127.0.0.1:8080.
The target needs Docker with Compose and AVX support. The launcher verifies the archive, loads both images
and runs Compose with builds and pulls disabled. MongoDB has a private network and no published port.

On a connected Windows workstation with Node 22, curl.exe and tar.exe, double-click `prepare-usb.cmd`
or run `npm run download-usb` from the backend to download and verify the latest tested release into
`../USB/TerrainAnalysis`. Use `prepare-usb.cmd E:` to choose another drive. This requires no local Docker installation.

To rebuild on a connected machine, check out both projects side by side. With Node 22+ and Linux Docker
available, run `npm run prepare-docker` in the backend. The output is `deployment/dist/TerrainAnalysis`.
The build verifies the two local map rasters against the dataset manifest, fetching missing files from
[the map release](https://github.com/team-simba/TerrainAnalysis-backend/releases/tag/maps-cog1-2026-09).
It uses `deployment/Dockerfile` with an allowlist of source files. The root Dockerfile is for Render only.
To publish a new ZIP, update the frontend commit in `.github/workflows/offline.yml` and run **Offline Docker USB**
in GitHub Actions. The workflow checks the archive on internal Docker networks and verifies data after restart.

## Closed network (Windows server with Node.js and MongoDB)
The two folders are the whole system. On the development computer run `npm run prepare-offline` (builds both folders,
nothing is downloaded), copy both folders side by side to the server, set `TA_MONGO_URI` in `offline-settings.env`
and double-click `start.cmd`: the site is at `http://<server>:8080` for every computer in the network.
`--bundle-runtime` also bundles Node.js and MongoDB for a server that has neither.
Step by step (Hebrew): [INSTALL-he.md](INSTALL-he.md). `Dockerfile` / `render.yaml` are for the internet test site.
# TerrainAnalysis-backend
