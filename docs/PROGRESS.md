# Progress

## Session 1 – 2026-11-05

### Environment
Windows 11, Python 3.13.14 (venv `backend/.venv`), Node 24.18, npm 11.16.
Key versions: FastAPI 0.162, Shapely 2.2.0, PyProj 3.8.0 (PROJ bundled), Rasterio 1.5.2 (GDAL 3.12.2), SQLAlchemy 2.1.8,
Alembic 1.20.1, openpyxl 3.1.5 · Cesium 1.147, React 19.3, Vite 8.3, TypeScript 7.0, Zustand 5, Tailwind 4.3, Vitest 5.1, Playwright 1.64.
The original Excel file was **not** in the workspace → synthetic fixture (`backend/app/services/imports/fixtures.py`).

### M1 – Foundation ✅
Backend (FastAPI, SQLite + Alembic migration 0001, JSON logging, structured errors, 127.0.0.1 binding),
frontend (React/Vite/Cesium, Hebrew RTL), health API, tests, docs.

### M2 – Simulation Area import ✅ (synthetic data)
WKT parsing/validation, configurable boundary row, closed-LineString→Polygon, rejection of open/self-intersecting/degenerate
boundaries, topological containment classes, duplicate name/geometry/import detection, column/sheet/header/CRS mapping,
mandatory CRS confirmation, transactional commit preserving original WKT/sheet/row/batch, invalid rows preserved.
UI: 3-step import wizard with preview and warnings.

### M3 – Offline viewer ✅ (DEMO terrain only)
Cesium without ion/base layer; local heightmap terrain + imagery tiles from the backend; boundary, points, lines, polygons
(with holes) rendered with containment colours; selection; initial framing; 2D/3D morph with preserved view; DEMO environment
(synthetic DEM near 0°,0°) with banners/badges. Real terrain acceptance is **blocked** (no licensed data).

### M4 – Camera & teleport 🟡
Done: coordinate search (WGS84 lat,lon or ITM via backend transform), map-pick teleport, teleport from any feature vertex,
oblique / near-ground presets, authoritative DEM elevation, fallback clearly labelled, camera kept above terrain, target marker,
return to 2D. Not done: optional navigation restrictions to the area, question-defined targets (needs M7).

### M6 – Measurement engine 🟡 (pulled forward for teleport)
Done: geodesic, ECEF 3D and terrain-surface distance, bilinear DEM elevation with NoData/coverage detection, slope (% / °,
direction), CRS transform endpoint, result envelope with dataset/quality metadata, UI measurement panel. Not done: elevation
profile UI, persisted Measurement entity.

### Files
`backend/app/**` (config, database, models, services, api, main), `backend/alembic/**`, `backend/run.py`,
`backend/scripts/e2e_server.py`, `apps/web/src/**`, `apps/web/e2e/app.spec.ts`, `tests/geospatial/test_geometry.py`,
`tests/integration/*.py`, `backend/tests/test_migrations.py`, docs.

### Test results (executed 2026-11-05)
- `pytest`: **60 passed** (geometry/CRS reference tests, import API, measurements, DEMO tiles, migrations)
- `ruff`: clean · `tsc`: clean
- `vitest`: **5 passed**
- Playwright E2E against the production build: **2 passed** (Excel import through UI; DEMO terrain, 2D/3D centre
  preservation, teleport, invalid input) with **zero external requests**.

### Open issues / limitations
- Heightmap tiling caches the full DEM band in memory (D-004) – fine for area-sized rasters.
- Rendered terrain is not geoid-corrected (display only, see ACCURACY.md).
- Cesium JS bundle ≈ 4.4 MB (gzip 1.2 MB); acceptable for a local app.
- Top bar is dense at 1366 px; verified usable, can be refined.

### Missing external inputs
Original XLSX; licensed DEM/DTM + orthophoto for the real boundary; accuracy requirements.

### Next milestone (end of part A)
M5 – Drawing tools.

## Session 1, part B – 2026-11-05 · M5 Drawing tools ✅

### Completed
- **DrawingToolEngine** (`apps/web/src/tools/drawing/DrawingEngine.ts`): pure-TS state machine for Point, Line, Polygon and
  LinePoint tools – activation/deactivation, live preview, confirmation, cancel, selection, editing (move / insert / remove
  vertex), deletion, rename, global undo/redo stack, serial persistence queue (no action is dropped while a save is in flight).
  Deleted features are restored with the **same stable id** (and their line points) on undo.
- **Map interaction** (`MapController`, `tools/drawing/interaction.ts`): click to add, double-click / Enter to finish,
  right-click / Backspace to remove the last vertex, Esc to cancel, Ctrl+Z / Ctrl+Y, drag vertex handles (camera locked during
  drag), click midpoint handles to insert, right-click a handle to delete a vertex. Coordinate entry ("רוחב, אורך") for every tool.
- **Line points**: POINT features with `parent_feature_id` + `properties.kind = "line_point"`, any number per line (limit
  `TA_MAX_LINE_POINTS_PER_LINE`, default 1000), snapped by the **backend** in a local metric projection, with
  `distance_along_m`, `sequence`, `snap_offset_m`, and placeholders `question_id` / `answer_state` for M7. Allowed on imported
  reference lines. When a parent line is edited, its line points are **flagged** (`off_parent_line`), never moved silently.
- **Backend** (`backend/app/api/features.py`): client-supplied ids, `GET /features/{id}`, `parent_feature_id` filter, snap on
  create/patch, cascade delete of line points, imported features protected.
- UI: drawing toolbar, floating draw/edit panel with vertex list, feature rename/edit/delete (with confirmation), line-point
  list, real save status in the top bar ("נשמר" / "שומר…" / "שגיאת שמירה").

### Tests (executed 2026-11-05)
- `pytest`: **71 passed** (+11: precision round-trip, self-intersection rejection, stable-id restore, snapping against geodesic
  reference values, limits, flag-after-edit, cascade, off-line restore)
- `vitest`: **19 passed** (+14: WKT precision, self-intersection, engine draw/edit/undo/redo/delete-restore/queue/errors)
- Playwright: **3 passed** – the new M5 test drives line-by-coordinates, polygon validation, line points, undo/redo,
  delete + undo, map-click point and reload persistence; zero external requests.
- Manual (in-app browser): polygon by clicks + double-click, vertex drag / midpoint insert / right-click remove, save + undo,
  line point by map click (7.84 m click offset snapped; 792.31 m along the line).

### Known limitations
- Polygons with holes can't be edited with the drawing tools (import only); multi-geometries are display-only.
- Individual steps inside an open edit session are not undoable one by one (cancel reverts the session; undo after save
  reverts the whole edit).
- Undo history lives in the browser session and is cleared when the active area changes.

### Next milestone (end of part B)
M7 – Exercise engine.

## Session 1, part C – 2026-11-05 · M7 Exercise engine ✅

### Completed
- **Schema** (Alembic `0002`): `exercises`, `exercise_versions` (immutable snapshot incl. dataset id/version, reference features,
  initial camera, grading config), `questions` (row per version; `question_key` stable across versions), `attempts`, `answers`
  (unique per attempt+question, revisioned).
- **Definitions** (`backend/app/services/exercises/definitions.py`): Pydantic schema for all 8 question types with per-type rules;
  referenced features are checked to exist in the area with the right geometry type; line points must belong to the line.
- **API** (`backend/app/api/exercises.py`): `GET/POST /exercises`, `GET /exercises/{id}` (grading hidden unless
  `include_grading=true`), `POST /exercises/{id}/versions`, `POST/GET /attempts`, `GET /attempts/{id}`,
  `PUT /attempts/{id}/answers/{questionId}` (DRAFT may be partial, CONFIRMED must be complete; optimistic revision).
- **Student answers on the map**: features with `role = student_answer` and `properties.attempt_id/question_key`; the backend
  refuses them without an open attempt and a matching question. Only the current attempt's answer features are shown.
- **Frontend** (`apps/web/src/exercises/`): session logic (drafts, 800 ms debounced autosave, flush on navigation, explicit
  confirmation, re-open for editing, resume via server list or automatically after reload), per-question tool activation
  (Point / Line / Polygon / LinePoint tools, measurement tool), drawn feature → answer binding (undo/delete clears it),
  per-point dropdown classification for predefined points and for points along a line (incl. student-added points),
  question-defined teleport target, "copy measurement as answer" with provenance (method, dataset, version).
- **DEMO exercise** created by `/demo/setup`: 8 questions, one of each type, plus 3 predefined line points.

### Tests (executed 2026-11-05)
- `pytest`: **79 passed** (+8: all-types attempt flow, partial vs confirmed, foreign/other-attempt features, versioning keeps
  attempts on their version, definition validation, grading hidden, student-feature guard; migration parity incl. 0002)
- `vitest`: **26 passed** (+7: debounced autosave, confirm/lock/reopen, server validation error, flush on navigation,
  drawn feature → answer, removal clears answer/classification)
- Playwright: **4 passed** – new M7 test answers all 8 types through the UI (tools activated by the questions), checks server
  state and auto-resume after reload; zero external requests.
- Manual: text autosave + confirm; measurement → numeric answer copy (338.90 m DEMO elevation).

### Known limitations
- No exercise authoring UI yet (exercises are created via `POST /api/v1/exercises` JSON or the DEMO setup).
- Submission, grading and results are M8 (attempts stay `IN_PROGRESS`).
- `initial_camera` is stored but not yet applied when an attempt opens.

### Next milestone (end of part C)
M8 – Grading and results.

## Session 1, part D – 2026-11-05 · M8 Grading and results ✅

### Completed
- **Grading engine** (`backend/app/services/grading/engine.py`, version `1.0.0`), deterministic, per type:
  open text exact / normalized (NFC, case-fold, niqqud and punctuation removed) / manual; dropdown by stable option id(s);
  point by WGS84 geodesic distance ≤ `tolerance_m`; line by buffer coverage (and optional precision) in a local AEQD
  projection; polygon by IoU (and optional area-ratio error); classifications by point id (`all_or_nothing` / `per_point`,
  student-added points reported as ungraded); numeric by abs/rel tolerance with unit check against a fixed value or an
  **authoritative reference measurement** (elevation / horizontal distance / slope from the DEM).
- **No invented thresholds**: missing tolerance/threshold → `NOT_GRADABLE`; malformed grading definitions are rejected when the
  exercise is created (`invalid_exercise_definition`).
- **Submission** (`services/grading/submission.py`, Alembic `0003`): requires all answers confirmed (or explicit
  `allow_unconfirmed` → `UNANSWERED`), builds an **immutable snapshot** (question definitions, answers, student geometries as WKT,
  resolved reference geometries, reference measurement with dataset id/version, engine version), grades only from the snapshot,
  stores per-question automatic results + totals, locks answers and answer geometries (`properties.locked`).
- **Manual review** of `PENDING_MANUAL` / `NOT_GRADABLE` questions (score within 0..points, reviewer, comment) – stored next to,
  never over, the automatic result. **Verification** re-grades the snapshot and reports whether the results are reproduced.
- **API**: `POST /attempts/{id}/submit`, `GET /attempts/{id}/results`, `POST /attempts/{id}/results/{questionId}/review`,
  `POST /attempts/{id}/results/verify`.
- **UI**: submit confirmation (lists unconfirmed questions), results view (total, per-question status/score/metrics, reference
  measurement provenance), manual review form, reproducibility check, reference answer overlay on the map (dashed green),
  submitted attempts listed with "צפייה בתוצאות", locked answer geometries.
- DEMO exercise grading definitions finalized; correct answers for points along the line are derived from the DEMO DEM
  (slope ±25 m around each point, |slope| < 2 % = flat – a DEMO-author rule, not a professional threshold).

### Tests (executed 2026-11-05)
- `pytest`: **103 passed** (+24: 18 engine unit tests with analytic expectations – geodesic point distance, line
  coverage/precision incl. meridian-arc length, polygon IoU = 1/3, per-point scoring, tolerances, no invented thresholds,
  determinism; 6 API tests – submit rules, full correct attempt, wrong answers, manual review, verify, locking, version
  independence, definition rejection)
- `vitest`: **30 passed** (+4: WKT overlay parser, submit flow, refused submission)
- Playwright: **5 passed** – new M8 test submits through the UI, checks scores/statuses, manual review, reproducibility, overlay
  and locked geometry; zero external requests.

### Known limitations
- No authoring UI for exercises/grading (JSON via API).
- Reviewer identity is a free-text name (no user accounts – single offline computer).
- Classification of student-added line points cannot be auto-graded (no answer key exists); reported as ungraded.
- `initial_camera` of an exercise is stored but not applied yet.

### Next milestone (end of part D)
M9 – Windows offline packaging.

## Session 1, part E – 2026-11-05 · M9 Windows offline packaging ✅ (clean-machine test pending)

### Completed
- **Launcher** (`backend/app/launcher.py`): in-process uvicorn on 127.0.0.1, single instance (second start only opens the UI),
  free-port fallback, Edge `--app` window with an isolated profile in the data folder (default browser fallback), Hebrew Tk
  control window (open UI / backup / exit), rotating JSON log, `PROJ_NETWORK=OFF`, headless `--no-window`, `--backup`.
- **Frozen-mode paths** (`app/config.py`): program files read-only; data in `%LOCALAPPDATA%\TerrainAnalysis\data`;
  bundled UI/migrations from `_MEIPASS`.
- **Backup & restore** (`app/services/backup.py`, `/api/v1/admin/backups`): SQLite online-backup copies with integrity and
  schema check; restore by file name only, automatic safety backup, migrations after restore. UI: "מאגר" → "גיבוי ושחזור";
  control window "יצירת גיבוי".
- **Build** (`deployment/build.py` + PyInstaller spec): onedir package with Python runtime, GDAL 3.12.2 + data, PROJ 9.8.1 +
  proj.db, Shapely/GEOS, Alembic migrations, built UI incl. Cesium assets; `TerrainAnalysis.exe` (windowed) and
  `TerrainAnalysis-diagnostics.exe` (console). Output: portable folder, ZIP (108 MB; 252 MB unpacked), SHA256SUMS.
- **Installer**: per-user, no admin, offline – `install.ps1` / `uninstall.ps1` (Start menu + desktop shortcuts, data kept on
  uninstall), Hebrew `INSTALL-he.txt`; Inno Setup script for an optional `setup.exe` (built automatically when ISCC exists).
- **Verification** (`deployment/verify_package.py`, `npm --prefix apps/web run e2e:packaged`).

### Tests (executed 2026-11-05)
- `pytest`: **106 passed** (+3: backup/restore round trip, restore path/garbage rejection, launcher headless start +
  single instance + `--backup`)
- `vitest`: **30 passed** · `tsc`, `ruff`: clean
- `verify_package.py`: **14/14** – stripped environment (PATH = Windows folders only, no Python/Node variables, dead HTTP(S)
  proxy, fresh data folder): health, UI + CSP, Cesium assets, DEMO DEM + tiles, DEM elevation, ITM→WGS84 with bundled
  PROJ data, XLSX import, exercise submit + reproducible grading, backup, **no DLL from the development environment
  (169 modules)**, **listening on 127.0.0.1 only**.
- `e2e:packaged`: **5/5 Playwright tests passed against the packaged exe**, zero external requests.
- Windowed exe started: server ready, Hebrew control window shown; install scripts parse without errors.

### Findings / known limitations
- **Windows Smart App Control / WDAC on this machine blocks fresh copies of the unsigned exe** (WinError 4551); the build
  output itself runs. Target machines with such a policy need a **code-signed** build or an approved exception – decision
  required (see DECISIONS D-022). The ZIP install itself was therefore not executed here.
- No `setup.exe` built (Inno Setup not installed on this machine); ZIP + `install.ps1` is the offline installer.
- The **clean, disconnected Windows computer** acceptance test (docs/OFFLINE.md checklist) has not been performed yet.
- E2E on the package must be started from Node (Store-Python child processes see a virtualised %LOCALAPPDATA%).

### Next steps
1. Run the clean offline machine checklist (docs/OFFLINE.md); decide on code signing.
2. Provide the original XLSX and licensed DEM/orthophoto; define accuracy requirements → VERIFIED dataset.
3. Open items: exercise authoring UI, apply `initial_camera`, camera navigation limits (M4), elevation profile UI (M6).

## Session 1, part F – 2026-11-05 · First real elevation dataset (UNVERIFIED)

### Done
- With the user's explicit approval, downloaded **Copernicus DEM GLO-30**, tile `Copernicus_DSM_COG_10_N32_00_E035_00_DEM`
  (35–36° E, 32–33° N, ~30 m, EGM2008 heights, DSM) from the official AWS Open Data distribution: 44,324,196 bytes,
  SHA-256 `5b088dc8…bf602d22`. Validated with rasterio (EPSG:4326, 3600×3600, float32). Sanity values: Sea of Galilee
  −214.5 m (lake level ≈ −210…−214 m), tile max 1248 m (Ajloun highlands), Carmel slope ≈ 407 m, Kishon valley ≈ 28 m.
- Registered as dataset `copernicus-glo30-n32e035`, status **UNVERIFIED**, licence + attribution recorded, accuracy stated as
  product *specification* only (4 m LE90, not validated locally).
- New: `derived_imagery: "hillshade"` for real DEMs without an orthophoto (Alembic `0004`); the UI labels it
  "הצללת תבליט מחושבת ממודל הגובה – אינה תצלום". Hypsometric tint uses each dataset's own elevation range.
- Reproducible install: `deployment/datasets/fetch_copernicus_glo30.py` (+ manifest copy under version control).
- Visual check on an isolated scratch instance with a temporary test rectangle (35.06–35.13 E, 32.64–32.70 N, from the
  illustrative coordinates in the brief – **not** the user's boundary): dataset auto-assigned, 2D shaded relief shows the
  Carmel slopes and the Jezreel/Kishon valley, 3D teleport uses DEM heights. Nothing written to the user's database.

### Tests
- `pytest` **107 passed** (+1 derived hillshade), `vitest` 30 passed, `tsc`/`ruff` clean.

### Still missing / limits
- **The real boundary**: the Excel file (or image) has not been received in this session → no real simulation area yet.
  As soon as it is imported, the DEM is assigned automatically if its coverage (boundary + buffer) lies inside 35–36° E, 32–33° N.
- No orthophoto (only derived hillshade). DSM, not DTM (buildings/trees included). Rendered 3D heights are EGM2008 values
  placed on the ellipsoid (≈ 20 m vertical display offset in Israel; measurements unaffected).
- The packaged ZIP in deployment/dist predates migration 0004 – rebuild before shipping.

## Session 1, part G – 2026-11-05 · Real simulation area (transcribed from photo) on real terrain

- The original XLSX is not available; the user supplied a **photo** of sheet "Helios". All 6 rows were **typed manually**
  (`data/source/build_helios_from_photo.py` → `helios_transcribed_from_photo.xlsx`, local only, not committed) and imported as
  area **"תיחום גדול לדוגמא (הוקלד מתמונה – לא מאומת)"**: boundary = closed LINESTRING → polygon 34.892187–35.111285 E,
  32.532327–32.710102 N (405.4 km²); objects גזרת התעניינות, גב"ל, שטח היערכות, קו שלב א', ג"ג – all valid, no
  self-intersections, all INSIDE. Digits are not verified against the source file.
- With approval, downloaded Copernicus GLO-30 tile **N32 E034** (6,011,978 B, SHA-256 `da4d0a27…5c616`).
- New `deployment/datasets/build_area_mosaic.py`: mosaic + clip to the area coverage **without resampling**; bounds are snapped
  to the source grid (rasterio `merge` otherwise shifted the grid by 0.74 × 0.34 cells ≈ 20 m – caught by the built-in lossless
  check) and every output cell is compared with its source cell. Result `copernicus-glo30-helios` (1015 × 843 cells,
  34.8607–35.1426 E, 32.5040–32.7382 N, max 542.6 m ≈ Rom Carmel 546 m); bilinear samples equal the originals to 3e-10 m.
- Registered (UNVERIFIED, derived hillshade) and auto-assigned to the area; checked in 2D and 3D.
- Sea cells are 0 m in the DSM (no water mask installed).

## Session 1, part H – 2026-11-05 · Realistic imagery (Sentinel-2) and rendering

- Searched the Sentinel-2 L2A catalogue (Earth Search STAC on AWS Open Data) for the area; chose scene
  **S2A_36SXB_20261023_0_L2A** (2026-10-23, cloud 0.0036 %, covers the whole area). With approval, downloaded **only the area
  window** of its true-colour COG via HTTP range reads (`deployment/datasets/fetch_sentinel2_clip.py`): 2695 × 2648 px, 10 m,
  EPSG:32636, 17.9 MB, no empty pixels, copied without resampling. Attached as `imagery` of `copernicus-glo30-helios`
  (version `dem-2022-05-09+s2-2026-10-23`), attribution "Contains modified Copernicus Sentinel data 2026".
- Rendering: fixed late-morning sun lighting, ground/sky atmosphere, distance fog, finer screen-space error.
- Fixes: tile URLs now include the dataset version (browser cache showed stale hillshade); a dataset rescan updates
  `dataset_version` of areas already using it.
- Tests: pytest 107, vitest 30, Playwright 5 – all passed.
- Limit: 10 m/pixel – realistic from ~1–10 km altitude, blurry close-up. Google-Earth-level detail needs a licensed
  orthophoto (e.g. Survey of Israel ~25 cm or commercial imagery); the system already displays any GeoTIFF orthophoto.

## Session 2 – 2026-11-08 · UX/UI redesign and Unity-style navigation

User feedback: UX not intuitive (especially 3D); UI not professional. References: six Pinterest map-app designs
(viewed through their public preview images – no sign-in) and Google Earth.

### Done
- **Design system** (`apps/web/src/index.css`): dark green-charcoal palette with one lime accent, glass surfaces over a
  full-bleed map, Heebo font bundled locally (`@fontsource/heebo`, offline), icons via `lucide-react` (bundled).
  Tailwind slate/cyan scales remapped so all existing components inherit the palette.
- **Layout**: navigation rail (תרגיל / אובייקטים / מדידה / נתונים / ייבוא) + one sliding glass side panel (remembered per
  viewer); floating top bar (area, data quality, coordinate search + teleport, 2D/3D); tool dock (navigate, teleport pick,
  measure, point/line/polygon/line-point, undo/redo); map controls (live compass, zoom, tilt, fly mode, frame area);
  HUD pill (mode, cursor, height, altitude/heading or fly speed/AGL + key hints, scale, save, server); floating object card
  and teleport card; toasts. Map framing accounts for the space covered by the side panel.
- **Navigation**: `FlyController` – Unity-style flight (RMB look with pointer lock, WASD/QE, Shift/Ctrl speed, wheel
  speed, middle-drag pan, smoothed acceleration, speed scaled by height above ground, terrain clearance enforced every
  frame). Orbit mode tuned Google-Earth-like (inertia, zoom to cursor, double-click fly-to, compass/north, tilt toggle).
  Shortcuts F / H / N / Esc.
- Map styling: softer object fills, amber boundary, lime selection, sea-tone outside imagery.

### Bugs found and fixed while testing
- Camera callback threw during 2D↔3D morph → stopped Cesium's render loop (guarded).
- Floating drawing panel inherited `pointer-events: none` (clicks fell through to the map).
- Fly camera could end ~5 m below terrain after a fast dive (clearance now enforced every frame).
- **"אישור תשובה" clicks could be lost** when they landed during an autosave (button was disabled for ~150 ms) – button no
  longer disabled; confirm waits for the pending save (new unit test). Status line + footer no longer shift layout.

### Tests
- vitest **31 passed** (+1), Playwright **6 passed** twice in a row (new: fly mode WASD/QE/look/clearance/Esc, compass, zoom;
  existing tests adapted to the navigation rail), pytest 107 (unchanged backend).

## Session 2b – 2026-11-08 · Navigation simplified, terrain-edge artifacts fixed

- **No separate fly mode**: in 3D the Unity-style navigator is always on – right-drag looks around (pointer lock),
  left-drag pans (Cesium), wheel zooms to cursor, WASD/QE fly, Shift/Ctrl speed, wheel-while-looking = speed,
  middle/Ctrl-drag orbit-tilt. Fly toggle button, `F` key and `navMode` state removed; HUD shows the key hints in 3D.
- **Edge artifacts (user screenshot)** – two causes, both fixed:
  1. Heightmap tiles crossing the DEM boundary dropped to 0 m in one step → vertical walls with stretched imagery.
     Display heights are now one continuous surface: DEM inside, edge value faded to 0 over 3 km outside (smoothstep),
     identical tile seams (test). Measurements still read the original DEM only.
  2. The imagery layer had a non-tile-aligned `rectangle` → Cesium clamped edge pixels across tiles (stripes). Layer is
     now unbounded; the server returns transparent PNG tiles outside the imagery (was 204).
- Tests: pytest 108 (+1 seam/continuity), vitest 31, Playwright 6 (navigation test rewritten for the default controls).

## Session 2c – 2026-11-08 · Mouse refinements
- Middle-button drag pans exactly like left-drag (3D `rotateEventTypes`, 2D `translateEventTypes`); orbit-tilt remains on Ctrl-drag/pinch.
- Right button held + wheel zooms along the current view direction (step ∝ height above ground, terrain clearance kept);
  flight speed is no longer changed with the wheel (Shift/Ctrl still ×4 / ×¼).
- Tests: Playwright navigation test extended (middle-drag pan, right+wheel zoom), all 6 E2E pass; vitest 31.

## Session 2d – 2026-11-08 · Example workbook, empty start, slope-coloured measurement
- `GET /api/v1/imports/template`: downloadable example XLSX (boundary row "תיחום גדול לדוגמא", point/line/polygon
  examples, Hebrew instructions sheet). Linked from the start screen and the import wizard; importable as-is (tested).
- Empty map on every start: the frontend no longer opens the backend's last active area. The start screen lists existing
  areas (most recent 5) and the selector shows "בחרו אזור…". Import / DEMO setup open the new area explicitly.
- `POST /api/v1/measure/profile`: DEM profile along the measured line (geodesic densification at DEM resolution,
  signed slope per interval). The measurement line on the map is drawn in slope-class colours (0–5 / 5–10 / 10–20 /
  20–35 / >35 %, display bands only), with a profile chart, legend with length shares, max/mean slope.
- Tests: pytest 110 (profile on a plane, template importable), vitest 34 (slope classes), Playwright 6 (empty start +
  open existing area, template link/download, slope-profile line and card; other tests open the area explicitly).

## Session 2e – 2026-11-08 · Clean map of the working area, Excel import any time
- User feedback: "empty start" was wrong – they work on one real area and want its map clean of markings, with Excel
  import available at any moment, and a working example workbook.
- Start-up opens the last used area CLEAN (terrain + imagery; previous markings and boundary hidden, not deleted). Objects
  panel explains it and offers "הצגת הסימונים הקודמים" / "ייבוא Excel". Top bar has a permanent "ייבוא נתונים" button.
  Area selector shows creation date/time to tell same-named imports apart.
- Example workbook `?area_id=`: boundary = the open area's boundary, three "(דוגמה)" objects generated inside it
  (checked with Shapely, also for concave boundaries). Verified on a copy of the real data: imports with 4 objects, all
  INSIDE, dataset `copernicus-glo30-helios` assigned, same bbox. The previous fixed example ran east beyond the installed
  terrain/imagery.
- Tests: pytest 112, vitest 34, Playwright 6 (clean start, reveal markings, top-bar import + area template link).


## Session 2f – 2026-11-08 · Example workbook downloaded as HTML – fixed
- Cause: the user's running backend predated the template route; the SPA fallback answered `/api/v1/imports/template`
  with `index.html`, which the browser saved as `template.htm`.
- Backend: unknown `/api/*` paths now return a JSON 404, never the web page (regression test).
- Frontend: the download button fetches the file, checks it is an XLSX (content type + ZIP signature) and only then
  saves `דוגמה_ייבוא_אזור_סימולציה.xlsx`; otherwise it explains that the local server is outdated and must be restarted.
- Workbook redesigned: sheet "אובייקטים" with columns # · שם האובייקט · גאומטריה (WKT) · סוג · הסבר (A, D, E are
  reading aids, ignored by the importer), highlighted boundary row, 15 numbered empty rows, frozen header, filter;
  sheet "הסבר" as a topic / explanation / example table (columns, boundary rules, geometry types, coordinates, import
  steps). Opened and exported by Microsoft Excel without errors.
- Tests: pytest 113, vitest 35, Playwright 6 (download event, `.xlsx`, ZIP signature, area-based request).

## Session 2g – 2026-11-08 · Middle-button drag restored
- At the user's request middle-button (wheel) held + drag is orbit/tilt again (as before 2c); left-drag remains pan.
  Navigation E2E checks that a horizontal middle-drag changes the heading.

## Session 2h – 2026-11-08 · Imported objects and the boundary are editable and deletable
- Backend: protection of `reference`/`simulation_boundary` removed (D-030). Boundary edit → area geometry, bbox, coverage,
  dataset re-check, containment recomputed; boundary delete → objects UNKNOWN, area kept; boundary create/restore only when
  the area has none. Containment is always tested against the boundary feature (`services/geometry/boundary.py`).
  `FeatureCreate.restore` puts back import provenance / original WKT (and invalid rows without geometry) on undo.
- Frontend: DrawingEngine edits/deletes every object (locked answers excepted); the boundary is drawn from its feature,
  listed first in the objects panel ("גבול האזור"), editable ("עריכת התיחום") and deletable with an explanation;
  open area + containment refresh after boundary changes; "נערך לאחר הייבוא" note.
- Tests: pytest 117 (4 new: edit/delete/restore of imports, boundary edit/invalid/delete/recreate), vitest 35,
  Playwright 6 (rename imported object + undo, delete boundary → "ללא תיחום" + undo).

## Session 3 – 2026-11-09 · Training product: start screen, exams, instructor mode
- Start screen: area picker + three modes – free terrain analysis, exam entry (exam, full name, personal number;
  same name+number resumes an open exam), instructor (local password, set on first use).
- Exam mode: question panel only (+ measurement); map shows the area's boundary, the objects the questions use and the
  trainee's own answers; multiple choice as radio buttons; new question type "point on a line" (`point_on_line`).
  After submission the trainee sees results or "submitted – results after release" per the exam's policy.
- Instructor mode: exam list (open/close to trainees, archive, results), exam editor (name, description, results
  policy, questions of all 9 types, reorder), reference answers from Excel (CRS confirmed explicitly, rows validated),
  drawn on the map or copied from an area object; graded closeness thresholds; tuning tool (draw trial answers →
  metric + score; re-score submitted answers with draft thresholds); results table (name, number, score), detailed
  results with manual review, release/hide results; add objects to the area from Excel; change password.
- Backend: migration 0005 (app_settings, exercises.results_policy/results_released_at, attempts.participant_number);
  `/api/v1/admin/*` (auth, exercise patch, attempts, references/rows, areas/{id}/features/import, grading/preview,
  exercises/{id}/trial); grading engine 1.1.0.
- Windows Smart App Control blocked unsigned DLLs (SQLAlchemy, rasterio) during this session; resolved by the user.
- Tests: pytest 133 (closeness scoring, instructor API), vitest 40 (exam draft model), Playwright 7 (modes, exam
  entry/resume, instructor review, new UI-authoring test with hidden results and release).

## Session 3b – 2026-11-09 · Start-screen backdrop
- User asked for a professional, realistic, moving background unrelated to the specific area (reference: Earth from
  orbit at sunrise). Implemented as an offline Cesium globe (D-035) with a CSS sun starburst; static synthetic
  contour backdrop as fallback; main map rendering paused on the start screen.
- Navigation E2E: zoom buttons now verified by movement along the view direction (height alone is not meaningful near
  the ground at a horizontal view).
- Tests: vitest 42 (contour generator), Playwright 7 (no external requests with the globe).

## Session 3c – 2026-11-09 · Start screen: real ISS footage
- The Cesium globe backdrop and its sun were rejected as not realistic. With the user's approval one public-domain
  NASA clip was downloaded (Wikimedia Commons, ISS072, 2025-01-09, 1,935,244 bytes, sha256 b8ff7a01…2b4a) and is
  served locally as the start-screen video (D-036). Globe component removed.
- Tests: vitest 42, Playwright 7 (no external requests).


## Session 3d – 2026-11-09 · Liquid-glass start screen, new logo
- Start-screen controls restyled as "liquid glass": translucent tinted surface, blur + saturation of the video behind,
  SVG refraction (`#lg-refract`, Chromium/Edge), gradient light rim, pointer-following specular sheen, glass chips,
  fields and pill buttons; legible over both the night and the bright daytime part of the video.
- New logo mark (`LogoMark`): nested irregular contour lines of a hill with a summit point inside a compass ring, plus a
  wordmark; also used for the home button on the rail.
- DEMO E2E waits for the camera to arrive over the area before measuring (timing flake on loaded machines).

## Session 3e – 2026-11-09 · Liquid glass for the whole app
- Built on a parallel session's uncommitted work (materials, class swaps across components, preset lens filters) and
  added the per-element lens engine (D-037); clear glass tint raised for legibility over bright imagery.
- Measured in the app on the development machine (Intel iGPU): 30 fps with glass = same as without backdrop; ~25 fps
  while the camera moves. Headless E2E (software rendering) runs without the lens; suite time ~10 min.
- Tests: vitest 46, Playwright 7.

## Session 3f – 2026-11-09 · Pure glass layout, deletions, restore fix, offline check
- Backup restore fixed (WinError 32 while the DB was open) – regression test with an open connection.
- Instructor: delete areas (objects, exams, submissions) and maps; impact + automatic safety backup.
- Offline verified: server binds 127.0.0.1 and makes no outbound calls; Cesium defaults disabled; every E2E test
  blocks non-local requests. External URLs in the bundle are only Cesium's unused provider defaults / comments.
- Map screen redesigned (D-038, D-039): monochrome glass, area capsule, search capsule, tool column, bottom control
  row with a sliding 2D/3D pill, compact status bar; no overlaps at 1366×768. Neutral status badges with a colour dot.
- Start screen: thin large title, compact centred cards with round glass icon lenses; new logo (glass lens with a
  white mountain silhouette).
- No-GPU machines (and headless E2E) get "flat" glass: no backdrop filters, opaque tint (`.lg-flat`).
- E2E per-test timeout raised to 180 s: the same suite ran ~2× slower in this environment on the previous commit too.
- Tests: pytest 136, vitest 46, Playwright 7.


## Session 3g – 2026-11-09 · Name "המנתח" and logo
- Renamed to "המנתח" everywhere (start screen, tab title, launcher, README).
- Logo = the user's supplied artwork, round crop (`src/assets/logo-hamenateach.webp`, 33 kB), also used as favicon;
  shown larger (116 px) on the start screen (D-041).

## Session 3h – 2026-11-10 · Fixed simulation area
- `seed/area.json` + `seed/datasets/copernicus-glo30-helios/` (D-042): the area is created/linked/activated on every
  start-up and after restore; bundled in the package (`verify_package.py` checks it on a clean first start).
- Not deletable from the instructor screen (API 409 `fixed_area` / `fixed_dataset`, UI shows "קבוע").
- Live data cleaned at the user's request: all other areas (7) and maps (DEMO, N32E035 tile) deleted after one safety
  backup (`terrain-20261110-081235-before-fixed-area-cleanup`); map files moved to `data/datasets/_deleted/`.
- Areas locked while the fixed area exists: no import/DEMO of areas, no switching, fixed boundary immutable (409
  `areas_locked`); UI shows the area name as text and has no import button.
- Tests: pytest 143 (+7 `test_fixed_area.py`), vitest 46, Playwright 7 (E2E runs without the seed).

## Session 3i – 2026-11-10 · Fixes and new features (user list)
- Start screen: exam / instructor sign-in is a centred dialog (Esc / click outside closes), never past the window.
- Middle-button (wheel) drag in 2D switches to 3D and keeps tilting/rotating with the same drag.
- Measurement shows only "מרחק בין הנקודות" (surface distance) + slope + profile; object details trimmed (no
  source / vertices / CRS / role).
- Self-intersecting polygons allowed (D-043). Answers with several points/lines/polygons (D-044, engine 1.2.0).
- Exam: the submit box appears only after the last question is confirmed (or all are).
- Layers (D-045), exam intro video (D-046, migration 0006), tutorial mode (D-047).
- 2D/3D is one smooth camera movement (D-048); middle-drag from 2D tilts immediately.
- Tests: pytest 158 (+ layers, migrations parity, exam video, multi answers, self-intersection), vitest 49.
- UI trimmed at the user's request: with the fixed area there is no area capsule (top bar) and no area pill (start
  screen); the "נתונים" tab is gone – backup & restore moved to instructor mode ("גיבוי ושחזור").
- Coordinate search = only coordinate entry: WGS84 (lat, lon) or UTM (zone E N; zone of the area when omitted, shown in
  the field). ITM entry and the camera-preset selector were removed from the bar.

## Session 3j – 2026-11-11 · Rename, layers 2, multi-select, question objects, surround
- Name "חדר ניתוח". Liquid-glass dropdowns everywhere; no stale UI from the browser cache (D-053).
- Layers: default "שכבה 1", per-layer style editor (colour, fill pattern, line) drawn on the map (D-049).
- Multi-selection with batch delete / move-to-layer (D-050).
- Questions: given objects, draw/Excel for question objects, mixed answers, several points on a line, a question per
  line point (D-051, engine 1.3.0).
- Blurred surround outside the real terrain (D-052).
- Tests: pytest 160, vitest 56, Playwright 7.
- Tutorial updated to the current tools and their on-screen names (12 lessons: + point on a line, + selecting several
  objects; WGS84/UTM search; "מרחק בין הנקודות"; middle-drag from 2D; layers with "שכבה 1" and styles). Practice
  drawings go to the active layer; layers created and styles changed while practising are reverted on exit. While a
  lesson opens another tab, its task stays visible in a glass strip over the map.
- Tutorial sounds (Web Audio, synthesized – no files, offline): tick on a lesson, chime on a completed task, fanfare
  when all are done; mute toggle in the panel. A lesson's check waits until the camera settles (the map's own flight
  to the area no longer completes "move the map").
- Exam UI/UX pass (instructor + trainee): buttons wrap long text; exam header with progress and round question pills;
  clearer question card; results with a large score, per-question breakdown (incl. mixed / per-point questions) and
  technical details only for the instructor; glass sections instead of framed fieldsets; Hebrew file pickers; light
  radios / checkboxes; floating actions over a fade. Full-resolution review with `apps/web/scripts/ui-shots.mjs`
  (against a DEMO server only).
- Layers: the last layer of an area cannot be deleted (409 `last_layer`; no delete button).
- Questions: no scoring any more – every question weighs the same; one accuracy field per question (m for points /
  lines, % overlap for polygons, one per kind for mixed answers); several objects are judged one by one, an equal share
  each (D-054, engine 1.4.0). Results show "X מתוך Y אובייקטים נכונים".
- Missing fixed-area boundary restored on start-up; "ללא תיחום" / "בתוך התיחום" badges no longer shown on every object.
- Rail: a real "מסך הבית" button in every mode; logo only on the home screen. Each mode opens on its own clean map
  and in the default 2D view of the whole area (D-055).
- Exam: the map shows only the open question's objects and answers; no moving ahead before confirming (D-056).
  The fixed boundary is not drawn; the instructor's object pickers list exam objects only; glass action bar.
- Package verification split into a fixed-area run and a DEMO run (no seed), since areas are locked with a seed.
- Points on a line only on a line of the same layer; lines move layers with their points (D-057). Panel actions pinned
  outside the scrolling content (clean glass, no band).
- Desktop app: no control window – closing the app window stops the program (D-058).
- Large areas: windowed, overview-aware display reads; dataset re-pack script (lossless elevation, JPEG imagery);
  disk tile cache; installed data updated from the seed by version (D-059).
- The fixed area is now Israel and its surroundings (~90,000 km², Copernicus DEM + Sentinel-2 mosaic, 627 MB) (D-060).
- Opens on central Israel (2D); zoom-out still shows the blurred surround (D-061).
- Instructor panel: area management and backup/restore sections removed (D-062).
- MongoDB replaces SQLite (all app data); Docker/Render + Vercel deployment files (D-063).
- Internet test deployment (2026-11-15): server + UI on Render (free plan, Docker, region Virginia next to Atlas),
  data in MongoDB Atlas; private repo noamamram/terrain-analysis. The UI on Vercel was not deployed (Render serves the
  UI itself); `apps/web/vercel.json` + `VITE_API_BASE` / `TA_CORS_ORIGINS` remain ready for it.
- Map loading: pre-rendered imagery tiles, max useful zoom, browser caching, loading indicator (D-064).
- Opening view fitted inside the data; instructor deletes single results; credits screen (D-065).
- Layer style edits debounced (no error loop / 502); glass colour picker (D-066).
- Terrain tiles: throttled + retried; a failed tile shows its parent's heights, never 0 m (D-067).
- Phone layout (bottom bar + bottom sheet, touch gestures); the map-loading indicator stays visible in 3D (D-068).
- Drawings and layers per device (`X-TA-Client`); old shared drawings removed after a backup (D-069).
- Feedback round 2026-11-29: tutorial (no auto jump, plain texts, lesson order), faster 3D flight, measurement
  lines with a height per point, layers always assigned + list by layer, no overlapping panels, teleport cleared
  between modes, exams by personal number, password lock, duplicate, confirm → next, single-object redraw, help box
  (D-070 – D-074). Not done (per the notes): map catalogue switching (waiting for Yoel's maps), per-instructor
  permissions.
- Round 2026-12-01: tutorial order + clearer height / distance + layer-objects lesson; measuring stops when its
  window closes, works inside the exam question, can be switched off per exam; mode visibility audit (exam results,
  instructor sees only the edited exam's objects); exam password visible to the instructor; wrong password stays on
  the entry form; duplicate from the editor (D-075, D-076).
- Round 2026-12-01 (b): measurement undo / redo; tutorial returns to the lesson after a task succeeds; "are you
  sure" before leaving the tutorial (D-077).
- 2026-12-02: closed-network installation kit (`deployment/closed-network/`, guide `INSTALL-he.md`, D-078). Script
  flow tested with a stand-in docker; a real run (build outside + install on a Linux server) is still to be done.
- 2026-12-02 (b): split into `TerrainAnalysis-frontend` + `TerrainAnalysis-backend`; backend rewritten in
  Node/TypeScript/Express (D-079). All tests pass (backend 355, frontend 77, E2E 9 against the Node backend); the real
  fixed area and its map load in the browser. Not yet done: a real Docker build of the three images, the Render
  deployment from the new backend folder, removing `reference/` once the port is accepted.
- 2026-12-03: closed network on Windows from the two folders only (D-080): `npm run prepare-offline`, `start.cmd`,
  guide `INSTALL-he.md`. Default: the server's Node.js + the network MongoDB (`TA_MONGO_URI`); `--bundle-runtime`
  bundles both. Tested from copies (system Node + a separate MongoDB; bundled). Not yet tried on the real network server.
- 2026-12-06: measuring is opened only from the map tool dock (left); the "מדידה" item left the mode rail / phone
  bottom bar. Frontend tests 77, E2E 9.
