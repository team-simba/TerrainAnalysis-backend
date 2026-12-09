# Decisions

**D-001 · Project root = workspace root.** The workspace folder `TerrainAnalysis/` plays the role of `terrain-analysis/`.

**D-002 · Normalized CRS = EPSG:4326 (lon, lat).** Originals (WKT + CRS) are kept verbatim; all display, containment and
measurement inputs use the normalized geometry. Projected sources are transformed with PyProj (`always_xy`).

**D-003 · CRS confirmation is mandatory.** Excel cells carry no CRS. The API refuses preview/commit without
`crs_confirmed: true` rather than guessing (Israeli data may be WGS84 or ITM).

**D-004 · Terrain via on-demand heightmap tiles.** Cesium `CustomHeightmapTerrainProvider` reads 65×65 Float32 tiles that the
backend resamples from the original GeoTIFF (any CRS). Avoids an external quantized-mesh toolchain for the MVP. Cost: CPU per
tile and the full band is cached in memory (fine for area-sized DEMs; revisit for very large rasters with COG windowed reads or
pre-built quantized-mesh tiles).

**D-005 · Containment "touches from outside" = TOUCHES_BOUNDARY.** A geometry that only shares boundary points/edges (from
inside or outside) is TOUCHES_BOUNDARY; any interior crossing is PARTIALLY_OUTSIDE.

**D-006 · Packaged runtime (open).** Backend serves the built UI on the same origin. Whether the launcher opens the default
browser or an embedded WebView2 window is decided in M9. Electron is not used (spec).

**D-007 · DEMO isolation.** Synthetic fixture/DEM placed near 0°E 0°N; area names prefixed `[DEMO]`; DEMO datasets are only
auto-assigned to `[DEMO]` areas; UI shows a permanent banner.

**D-008 · Imported features are immutable via API.** `reference`/`simulation_boundary` features cannot be deleted or have their
geometry edited; re-import instead. User features use optimistic revisions.

**D-009 · CSP allows `'unsafe-eval'`.** Required by protobufjs bundled in Cesium. Network directives stay `'self'`.

**D-010 · E2E specs in `apps/web/e2e`.** Playwright must resolve `@playwright/test` from the web package; runtime data for E2E
lives in `tests/e2e/.tmp` (generated, ignored).

**D-011 · Teleport clearance uses the DEM.** After the camera flight the backend elevation at the camera position (and the
rendered height, whichever is higher) is used to keep the camera above terrain, because unloaded tiles report height 0.

**D-012 · Line points are GeoFeatures.** No separate LinePoint table: a POINT with `parent_feature_id` and
`properties.kind = "line_point"` keeps one geometry model (spec 7.5). Snapping is done by the backend in a local AEQD projection.

**D-013 · Undo/redo = server commands with stable ids.** Each persisted change is a command (create/update/delete). Undo of a
create deletes; redo re-creates with the same client-generated id; undo of a delete restores the feature and its line points
with their original ids. Operations are serialized through a queue.

**D-014 · Edited parent lines flag, not move, their line points** (`off_parent_line` warning); dragging a line point re-snaps it.

**D-015 · Versioned questions.** Each ExerciseVersion owns its Question rows (new ids per version) while `question_key` stays
stable; answers reference the exact question row, so an attempt is always bound to the version it started on.

**D-016 · Grading definitions are hidden from attempts.** `grading` is returned only with `include_grading=true` (authoring).
The local single-user setting is not a security boundary, but answers are not shown in the student UI.

**D-017 · Student answers are GeoFeatures** (`role = student_answer`, attempt/question in properties), drawn with the same
DrawingEngine; the backend refuses them without an open attempt. Only the current attempt's answer features are displayed.

**D-018 · Grade from an immutable snapshot only.** At submission everything needed for grading (definitions, answers, student
geometry WKT, reference geometry, DEM reference measurement + dataset version, engine version) is frozen into
`attempt_gradings.snapshot`. Later exercise versions, feature edits or dataset changes cannot alter a submitted grade;
`/results/verify` re-grades the snapshot to prove it.

**D-019 · Missing thresholds → NOT_GRADABLE.** The engine never substitutes default tolerances; definitions without them are
refused at authoring time, and anything still incomplete is reported instead of guessed.

**D-020 · Manual review overlays, never replaces, the automatic result** (`answer_results.auto` stays untouched).

**D-006 (resolved) · Packaged runtime.** One local process (PyInstaller onedir) serving API + UI on 127.0.0.1; UI opened in
Microsoft Edge app mode with an isolated profile (fallback: default browser); a Tk control window owns the lifetime.
No Electron/WebView2 dependency to ship.

**D-021 · Per-user install, data in %LOCALAPPDATA%.** No admin rights needed; upgrades replace only the program folder;
migrations run at start-up; data and backups survive uninstall unless explicitly removed.

**D-022 · Code signing (open).** Unsigned executables are blocked by Windows Smart App Control/WDAC on machines that enforce
it (observed on the development machine for fresh copies). Before deployment either sign `TerrainAnalysis*.exe` (and the
installer) with an organisational certificate, or have the target's administrator approve the application.

**D-023 · First real DEM = Copernicus GLO-30 (UNVERIFIED).** Chosen because its licence allows offline storage and it covers the
illustrative area; kept as the full 1°×1° tile (no clip) until the real boundary is known. Display uses a derived hillshade
explicitly labelled as not a photograph. A higher-accuracy licensed DTM should replace it for professional use.

**D-024 · Map-first glass UI.** One rail + one side panel at a time; everything else floats over the map inside a "map stage"
that excludes the open panel (so nothing overlaps at 1366×768). Palette is defined once (tokens + remapped Tailwind scales).
Fonts and icons are bundled – no network.

**D-025 · Two navigation modes.** Orbit (Google-Earth-like, Cesium controller tuned) for analysis; Fly (custom
`FlyController`, Unity scene-view controls) for terrain inspection. Fly disables Cesium's default handlers and enforces
terrain clearance itself every frame.

**D-026 (supersedes D-025) · One 3D navigation.** 3D always combines Cesium's pan/zoom/tilt with the Unity-style
right-drag look + WASD/QE flight; there is no separate fly mode. 2D keeps plain map controls.

**D-027 · Display surface outside data.** Terrain beyond the DEM fades to 0 over 3 km (display only, continuous across
tiles); imagery outside its raster is transparent and the imagery layer is unbounded (no clamped edge pixels).

**D-028 (revised) · Clean map at start.** The last used area (`is_active`) is opened at start-up with its existing
markings and boundary hidden (display only – nothing deleted); new markings and newly imported data are shown. The example
workbook is generated from the open area's boundary so importing it lands on the same installed terrain/imagery.

**D-029 · Slope colours are display bands.** The slope-coloured line uses backend profile slopes between consecutive DEM
samples; the class boundaries (5/10/20/35 %) are visual only and are not used for grading or any tolerance.

**D-030 (supersedes D-008) · Everything is editable and deletable.** At the user's request imported objects and the
simulation boundary can be renamed, re-shaped and deleted like user objects (submitted exam answers stay locked).
Imported objects keep their provenance (batch, sheet, row) and record `edited_after_import` + the imported WKT/label on
first change. The boundary is the area's `simulation_boundary` feature: editing it (valid POLYGON or closed simple
LINESTRING only – never repaired) updates the area extent/coverage and re-classifies all objects; deleting it keeps the
area, terrain and objects, whose containment becomes UNKNOWN ("ללא תיחום"). Undo restores deleted objects with the same
id and their import provenance (also invalid rows, as-is). At most one boundary per area.

**D-031 · Three modes from a start screen.** Free analysis (the previous app), exam (trainee: name + personal number,
only the exam's objects and own answers on the map, no free drawing/import) and instructor (authoring, results).
Leaving to the start screen ends the instructor session.

**D-032 · Instructor password is local.** Salted PBKDF2 hash in `app_settings`; in-memory session tokens (8 h) in the
`X-Admin-Token` header. It keeps trainees out of authoring/answers on a shared machine – not a network security boundary.
Authoring, `include_grading`, manual review, results lists and grading trials require it.

**D-033 · Graded closeness scoring (engine 1.1.0).** Drawing answers may be scored between two author-set thresholds:
point distance (m), line mean deviation (m, symmetric, sampled), polygon IoU. Full points at/better than the full
threshold, zero at/worse than the zero threshold, linear between. No default thresholds; pass/fail definitions still work.
Tuning tools (trial answer preview, re-scoring of submitted snapshots) are read-only – stored grades never change.

**D-034 · Results release per exam.** `results_policy` = `immediate` | `after_release`; until released, trainees see only
"submitted". New exams default to `after_release` in the editor.

**D-035 · Start-screen backdrop = Earth from orbit, offline.** A separate lightweight `CesiumWidget` renders the globe with
Cesium's bundled Natural Earth II imagery (public domain) and Tycho star map: camera at 2,300 km on the night side with
the sun just above the limb, slow drift around the sun axis (the sun stays on the limb), atmosphere rim, white CSS
starburst placed on the sun's screen position. Day/night use two imagery layers (Cesium skips lighting when day/night
alphas are set). The main map stops rendering while the start screen is shown. Fallback without WebGL: static contour
backdrop generated from a synthetic field. Decorative only – unrelated to any simulation area.

**D-036 (supersedes D-035) · Start-screen backdrop = real ISS video.** The rendered globe was not realistic enough. The
start screen plays a NASA ISS time-lapse (night → sunrise → day, public domain, 1.9 MB, provenance in
`apps/web/public/media/SOURCE.md`) from the local server, flipped (Earth below) and cropped (station structure out of
frame), two players cross-fading at the loop point; still frame for reduced motion; static contour backdrop if the video
cannot play. The main map does not render while the start screen is shown.

**D-037 · Liquid glass across the app.** One material system (index.css): "clear" glass for floating controls,
"regular" (more tint and frost) for text-heavy panels, light rim from inset highlights, capsule controls. Lens
refraction like a thick glass slab: `glass/liquidGlass.ts` gives every glass element its own SVG displacement filter
(rounded-rectangle SDF map from `LiquidGlass.tsx`) for its exact size and corner radius, bending the backdrop only in a
rim band; stylesheet presets `#lg-lens-*` are the fallback. Unused filters are pruned. Without a GPU (SwiftShader /
llvmpipe / WARP) the lens is switched off entirely and only the blur glass remains; non-Chromium engines keep the blur.

**D-038 · Pure liquid glass, no accent colour.** UI chrome is monochrome: neutral cool greys, white highlights; the
selected item / primary action is a white glass pill. Colour is kept only where it carries data (slope classes,
containment, dataset-status dot). Map boundary and selection are white.

**D-039 · Map-screen layout.** Top: area capsule (name + status) on the start side, coordinate search / fly capsule on
the end side. End side, top: drawing/tool column. Bottom end: one horizontal row – 2D/3D segmented control, compass,
zoom, tilt/frame. Bottom start: compact status bar. Import lives in the rail. No two floating groups share space at
1366×768 with the side panel open.

**D-040 · Deleting areas and maps** (instructor only): impact shown first, safety backup taken automatically, dataset
files moved to `data/datasets/_deleted/` (ignored by scans). **Restore** writes the backup into the open database with
the SQLite backup API (replacing the file failed on Windows while the app held it open).


**D-041 · Name and logo.** The simulator is called **"המנתח"** (title, launcher window, README). The logo is the
user's own artwork (glass sphere, surgeon, scalpel over contour lines) cut out as a round transparent WEBP and bundled
in `apps/web/src/assets/` (offline); the same image is the browser-tab favicon. No hand-drawn redraw of the logo.

**D-042 · One fixed simulation area, active on every start.** At the user's request the system has exactly one
working area ("תיחום גדול לדוגמא", Copernicus GLO-30 + Sentinel-2 terrain). It is DATA, not code: `seed/area.json`
(stable area id, name, boundary WKT + explicit CRS, dataset id) and `seed/datasets/<id>/` (versioned, ~19 MB), shipped
inside the package. On every start-up and after every backup restore `services/fixed_area.ensure_fixed_area`:
copies the dataset into the data folder when missing and registers it, recreates the area under its id when missing
(same boundary validation as an import – an invalid seed is logged, never repaired), links its dataset (never a DEMO
dataset to a real area) and makes it the active area. So it never depends on a backup. The area and its map cannot be
deleted from the instructor screen ("קבוע"). While a fixed area exists the set of areas is CLOSED (user request,
2026-11-10): no Excel import of areas, no DEMO setup, no switching to another area, no change/delete of the fixed
boundary – refused by the server (409 `areas_locked`) and the controls are removed from the UI (area name shown as
text, no import button). Objects inside the area are still drawn, edited and imported into it as before. Tests and E2E point `TA_SEED_DIR` at an empty folder (start from an empty system).

**D-043 · Self-intersecting polygons are allowed (objects and answers).** User request. A polygon whose only defect is
crossing edges (bow-tie) is accepted with a warning `self_intersecting_polygon` and stored exactly as drawn – never
repaired. Computations use the area it encloses (`geometry.core.computable` = `shapely.make_valid`, in memory only):
containment and grading (IoU). Other invalid polygons (e.g. a hole outside the shell) are still rejected, and a
simulation boundary must still be a simple polygon.

**D-044 · Answers made of several objects.** Question config `multiple` (select_point / draw_line / draw_polygon):
the answer value is `{"feature_ids": [...]}`; the trainee's tool stays on to add more objects. Expected answers:
MULTI* `reference_wkt`, `reference_feature_ids`, `accepted_feature_ids` or `accepted_points`. Grading (engine 1.2.0):
lines → all lines together (MULTILINESTRING), polygons → their union, points → one-to-one pairing, closest pairs
first; missing and extra points count against the answer (pass/fail: all must match; graded: per-point closeness
divided by max(#reference, #given)).

**D-045 · Layers.** Table `layers` (per area, unique names); an object's layer is `properties.layer_id` (so undo/redo
and restore keep it; moving an object between layers is a DrawingEngine command). Deleting a layer keeps its
objects (without a layer). Show/hide and the layer new drawings go to are per-browser view settings (localStorage).

**D-046 · Exam intro video.** Instructor uploads MP4/WEBM/OGG per exam (stored in `<data>/media`, max 2 GB,
`exercises.intro_video`). Shown full-screen when a trainee STARTS a new attempt (not on resume); the exam opens
after the video ends (or immediately if the video cannot play). Served locally with range requests.

**D-047 · Tutorial mode ("הדרכה").** Fourth start-screen mode: 10 short lessons (navigation, 3D, teleport,
measurement, elevation, point/line/polygon, edit+undo, layers), each with a practice task checked live from the app
state. Practice drawings are marked `properties.tutorial` by the DrawingEngine context and are deleted – with layers
created during the tutorial – when leaving it.

**D-048 · 2D/3D without a scene morph.** The Cesium scene is always 3D (`scene3DOnly`). "2D" is a north-up,
straight-down camera with tilt and free look locked; "3D" unlocks them. Switching views is our own ease-in-out orbit
of the camera around the ground point at the centre of the view (0.9 s, every frame), so the place never changes and
nothing jumps (Cesium's morph re-projected the globe and stuttered). A middle-button drag in 2D unlocks 3D on the
spot and the same drag keeps tilting / rotating – one continuous movement. Teleport switches to 3D without the tilt
animation (its flight sets the view).

**D-049 · Layer styles and the default layer.** Every area has "שכבה 1" (created on first listing); it is the active
layer for new drawings until another is chosen. `layers.style` (migration 0007) = {color, fill: none/solid/diagonal/
cross(X)/dots/grid, opacity, line: solid/dashed, width}; new layers cycle a palette (red diagonal, blue X, green dots,
…). Objects in a layer are drawn in its style (pattern fills are a repeating canvas tile sized to the polygon).
Display only – never affects geometry, containment or grading.

**D-050 · Multi-selection.** Ctrl+click (map or list) builds a selection of 2+ objects; delete and "move to layer"
act on all of them as ONE DrawingEngine command (one undo).

**D-051 · Question objects and new question types (engine 1.3.0).** `given_feature_ids` on any question: objects of
the area shown with the question and highlighted on the map while it is open. Objects a question needs (given
objects, the line, points on the line, points to classify) can be drawn in the editor (they stay in the area as
`reference` objects), imported from Excel, or picked. New types: `draw_mixed` (answer = any mix of points / lines /
polygons; per-kind author thresholds, score = mean over kinds in reference ∪ answer, a missing or extra kind = 0) and
`line_point_questions` (a line with preset points, each with its own question and options). `point_on_line` can take
several points ("multiple").

**D-052 · Blurred surround (display only).** Outside the dataset coverage the map shows one image built from the real
imagery: edges stretched outwards, blurred more the farther out (up to 1.5× the coverage size on each side), slightly
washed out – so it reads as "not real terrain". No heights (terrain still fades to 0 outside the DEM) and never a
data source. Cached per dataset version and style (`SURROUND_STYLE`).

**D-053 · Dropdowns and caching.** Every `<select>` is a liquid-glass pill; the open list uses Chromium's
customizable select (`appearance: base-select`). The UI page is served with `Cache-Control: no-cache` (hashed assets
immutable) so an updated app is never shown from a stale browser cache.

**D-054 · Accuracy per object instead of scoring (engine 1.4.0).**
- The instructor no longer sets points, thresholds or graded/pass-fail curves. Every question is worth the same
  (`points: 1`); the exam score is the share of questions answered correctly.
- One accuracy value per question: points – distance from the expected location (m); lines – mean deviation from the
  expected line (m, `max_deviation_m`); polygons – overlap with the expected area (%, `min_iou`); mixed answers – one
  value per kind (`points_tolerance_m`, `lines_max_deviation_m`, `polygons_min_iou`).
- Several objects: drawn and expected objects are paired one-to-one, best match first; each object is judged on its own
  and is an equal share – score = correct / max(expected, drawn), so an extra object counts against the answer.
- Older definitions (thresholds, graded curves) are still graded as before; in the editor they load with an empty
  accuracy, which must be filled before saving. No default accuracy is ever assumed.
- The fixed area's boundary is put back from the seed on start-up when it is missing (it was lost in an early clean-up,
  so every object read "ללא תיחום"); the object list shows a containment badge only when an object is not inside.

**D-055 · Each mode on its own map.** `inModeScope(feature, mode)` (appStore) filters the map and the object list:
free analysis – the boundary, imported data and free drawings (no question objects, instructor sketches, trainees'
answers or practice drawings); instructor – the boundary, imported data and exam material; tutorial – its practice
drawings (plus boundary / imported data); the exam keeps its own list (`examVisibleIds`). Nothing is deleted, only
filtered. Entering any mode clears selection / measurement and resets the camera to the default view: 2D, north-up,
straight down, framing the whole area (`MapController.resetView`). The rail has a labelled "מסך הבית" button; the
logo is shown only on the home screen.

**D-056 · Exam: one question at a time.** The trainee's map shows only the open question's objects (its given
objects, points, line and line points) and the trainee's own answers to that question (`showQuestionOnMap`,
`examQuestionKey`); nothing from other questions or other exams. A question opens only after every question before it
has a confirmed answer ("הבאה" and later question pills are disabled until then; going back is always allowed). The
fixed area's boundary is not drawn (it cannot be changed). The question editor offers only exam objects (instructor
scope), not free-analysis drawings. The floating action bar is frosted glass, not a dark band.

**D-057 · A point on a line is in its line's layer.** The line-point tool snaps only to lines shown in the mode, in
visible layers and in the layer the new point goes to (the active layer); a click next to a line of another layer says
so. Moving a line to another layer moves its points with it (one undoable command); a line point is never moved
alone. The server refuses a line point whose `layer_id` differs from its line's (`line_point_other_layer`; trainee
answers and restores excepted). Panels with pinned actions (`PanelSplit`): the content scrolls above the actions and
fades out; no band behind the buttons. The side panel is frosted glass without the refracting lens rim
(`lens-none`): over varied imagery the rim read as a band of another colour along the bottom.

**D-058 · The app window is the program.** The launcher no longer shows a control window: it opens the UI as an Edge
app window (private profile in the data folder) and serves while that window is open, then stops the server. Edge
re-launches itself (the started process exits at once), so the window is followed through its profile's `lockfile`,
which Edge holds while it runs. Without Edge (default browser) or if the window never comes up, the small control
window (exit / backup / open) is shown as before, since the program could not be closed otherwise.

**D-059 · Ready for large areas.** Display tiles never load a whole raster: each tile reads only its window from the
coarsest level (base or internal overview) that is still fine enough, so a tile costs about the same for any area
size (before, every band was held in memory as float32 – ~2.6 GB for all of Israel at 10 m). Authoritative sampling
(measurements, grading) still reads the base elevation raster only. `deployment/datasets/optimize_dataset.py` re-packs
a dataset once: elevation losslessly (deflate + predictor, base pixels verified identical) with overviews; imagery as
JPEG/YCbCr (display only) with overviews and "no data" as an internal mask. Its version gets `+cog1`; an installation
whose copy is older is replaced from the seed on start-up (old tile cache removed). Generated display tiles are kept on
disk (`data/tiles/<dataset>/<version>-s<TILE_STYLE>/…`, not for DEMO data); fully opaque imagery tiles are JPEG.
The fixed area: 19.8 MB → 6.6 MB; a zoomed-out imagery tile 926 ms → 63 ms (11 ms from the cache).

**D-060 · The fixed area is Israel and its surroundings.** Rectangle 34.15–36.1° E, 29.3–33.7° N (~90,000 km²,
chosen by the user). `deployment/datasets/build_region.py` builds its data reproducibly: 14 Copernicus DEM GLO-30 tiles
mosaicked on their own 1" grid without resampling (the one all-sea tile is not published – those cells stay no data,
nothing invented), and a Sentinel-2 L2A true-colour mosaic on one 10 m UTM-36 grid – 18 scenes of one pass
(2026-09-16) plus 7 of 2026-08-24 filling its gaps (`region-israel.scenes.json`); zone-36 scenes are copied on the grid,
zone-37 scenes reprojected (display only). After `optimize_dataset.py`: elevation 291 MB (lossless + overviews),
imagery 336 MB (JPEG + overviews). Tiles: 16–35 ms imagery, 1–2 ms terrain, no memory growth. The rasters are not in
git (sources and SHA-256 in `dataset.json`; rebuild with the script); they ship in `seed/` and in the package.
An installed area follows the seed: a changed boundary replaces the installed one (objects keep their coordinates and
are re-classified), and the seed's dataset is assigned when it covers the area itself.

**D-061 · Opening view.** The fixed area's seed has `home_view_bbox` (central Israel), exposed as `home_bbox` on the
area; the map opens there and every mode entry resets to it (2D). Zooming out and panning stay free, so the blurred
surround around the real data can be seen (a camera limit to the data edge was tried and dropped at the user's request); zooming out stops at ~3 area widths (`setZoomOutLimit`), never a whole-globe view where the surround would be smeared over half the earth.

**D-062 · Instructor panel without area management and backups.** With one fixed area the "ניהול אזורים ומפות" and
"גיבוי ושחזור" sections were removed from the instructor panel (user request). The server keeps its safety backups
(before a restore and before a fixed-area clean-up) and the backup API; `TerrainAnalysis.exe --backup` still makes a
manual backup from the command line.

**D-063 · MongoDB instead of SQLite; server deployment.** All application data (areas, objects, layers, exams and
versions, attempts, answers, grading, settings) lives in MongoDB – Atlas for the internet test deployment, a MongoDB on
the closed network later. Map rasters stay files next to the server.
- The ORM classes in `models/orm.py` remain the schema (collection per table, `_id` = primary key, unique constraints
  as unique indexes). `database/mongo.py` implements the subset of SQLAlchemy's Session the services use (get / add /
  delete / flush / commit / rollback, `select / update / delete` with where, order_by incl. `IS NULL`, offset / limit,
  `count`, `max`) on MongoDB, with an identity map and change tracking; on a replica set (Atlas) a session's writes run
  in a transaction. The services and API therefore kept their code.
- Alembic is gone; `migrate.upgrade_database` ensures indexes and records a schema version in `app_meta`.
- Backups: gzip Extended-JSON files of all collections (`terrain-<stamp>[-label].json.gz`); restore replaces every
  collection (in a transaction where supported) after a safety backup.
- Connection: `TA_MONGO_URI` / `TA_MONGO_DB` from the environment or a git-ignored `.env` (development) /
  `config.env` (installed). Tests use `mongomock://` (in memory, a database per test); `TA_TEST_MONGO_URI` runs them
  against a real server, each test in its own database, dropped afterwards.
- Existing SQLite data is copied once with `deployment/migrate_sqlite_to_mongo.py` (counts compared per table).
- Server deployment: `Dockerfile` (UI + API + map; the map is rebuilt from the recorded public sources at image build
  time, the rasters are not in git), `render.yaml` (Render, secrets entered in the dashboard), `apps/web/vercel.json`
  (UI on Vercel, built with `VITE_API_BASE` = the server address; the server allows it with `TA_CORS_ORIGINS`).
  The desktop program still binds 127.0.0.1; only the container sets `TA_HOST=0.0.0.0`.

**D-064 · Fast map on a small server.** On Render's free plan (0.1 CPU) cutting imagery tiles on demand queued up
(30 s per view, 502 under parallel load). Now: imagery tiles up to the level that matches the imagery's own pixel
(`raster.imagery_max_level`, 13 for 10 m Sentinel-2) are rendered at image build time
(`deployment/datasets/prerender_tiles.py`, same code as the server, written into the server's tile cache);
the API reports `imagery_max_level` and the map does not request deeper imagery tiles (Cesium enlarges level 13 –
same detail, no requests). Live rendering is limited to two at a time; versioned tile URLs are cached by the browser
for a year (`immutable`); `GDAL_CACHEMAX=64` in the container. The status bar shows map loading (tiles still loading,
as a bar) and "רזולוציה מלאה" when everything in view is at its best available resolution. Detail is bounded by the
data (10 m imagery, 30 m DEM) – sharper pictures need a higher-resolution source, nothing is invented.

**D-065 · Opening view without margins; deleting a result; credits.** On every entry the map opens on the home view
and is then fitted (zoomed in / slid) so the whole screen lies inside the real imagery – zooming out and panning stay
free afterwards. The instructor can delete one trainee's result (`DELETE /admin/attempts/{id}`: attempt, answers,
results, grading and drawn answers; a safety backup first), two-step confirm in the results table. Home screen:
"קרדיטים" – נועם עמרם (מפתח), יואל הורוביץ (מומחה תוכן).

**D-066 · Layer styles without a request storm; glass colour picker.** Dragging a colour or a slider used to send a
PATCH per tick; on the small server they piled up (502) and concurrent transactions on the same layer conflicted
(500), each failure rolling the style back – an error loop. Now a style change shows at once and is saved 450 ms
after the last change (latest style only, one request at a time, a late answer never overwrites a newer local
change; on failure the saved layers are reloaded). A MongoDB transaction write conflict is answered with 409
`write_conflict` ("נסו שוב") instead of 500. The native colour input is replaced by `GlassColorPicker` (glass popover:
preset colours, hue strip, hex).

**D-067 · Terrain tiles under load.** Cesium does not throttle a custom heightmap provider, so a view fired dozens of
terrain requests at once and the small server answered some with 502; a failed tile was then drawn flat at 0 m –
black walls in the hills. Now (`map/terrainFetch.ts`) at most six terrain requests run at a time, a busy server
(5xx / no answer) is retried after 0.5, 1, 2 and 4 s, a client error fails at once, and a tile that still fails is
rejected so Cesium shows its parent tile's real (coarser) heights – never an invented flat surface.

**D-068 · Phone layout; the map-loading indicator never clipped.** Below 768 px width (`state/useCompact.ts`) the rail
becomes a bottom bar and the side panel a bottom sheet above it (half height by default so the map above stays usable
for tapping; a button grows it). The map stage (floating map UI) ends above the bar / sheet; the tool dock scrolls
when short; cards, top bar search, tutorial chip and home cards fit the width. 3D on touch uses Cesium's gestures:
one finger pans, two fingers pinch-zoom / tilt / rotate; drawing has on-screen buttons (finish, remove vertex).
The status bar used to be one clipped row – in 3D the longer flight info pushed the loading indicator out of view.
Now view mode, loading, save and server status never shrink; position info gives way first; and when the map stage
is narrower than 760 px (container query: phone, or a small window with a panel open) the bar sits above the map
controls at full width.

**D-069 · Drawings and layers per device.** The user's request: opening the app for the first time on the phone must
not show the layers and objects made on the computer. Every browser keeps a random device id (`ta.client`) and sends
it as `X-TA-Client`; there is no user account (trainees and free analysis need none). The data still lives in MongoDB
(backend validation, measurements and containment unchanged) – each drawing and layer carries `owner_id`:
- personal (owner = device): `annotation` / `measurement` drawings of free analysis and the tutorial, and the layers.
- shared (no owner / `"shared"`): imported Excel data, the boundary, exam material (question objects, instructor
  sketches), trainees' answers, and the instructor's layers (`scope=shared`: the exam draws its objects in their
  style; only the instructor changes them).
Another device's drawing is answered 404. Upgrade (`SCHEMA_VERSION` 2, also when restoring an older backup): the
drawings and layers made before were shared by everyone and have no owner – by the user's decision they are deleted
after a backup (`before-personal-objects`); layers that exam material uses become shared. A cleared browser (or a
private window) gets a new device id, and with it an empty personal set – the old drawings stay in the database but
are not shown. Imported objects stay shared and editable by everyone, as before.

**D-070 · Tutorial: the lesson stays until the trainee acts; plain wording.** Feedback (2026-11-29): lessons jumped
to the "מדידה" / "אובייקטים" tab before the instructions could be read, and several texts were unclear. A lesson
never switches tab by itself now; "לביצוע התרגול" (`Lesson.go`) opens what the task needs – the tab, the measuring
tool or the drawing tool – and the strip on the map keeps the task in view. Texts rewritten in plain Hebrew (no
server / display-mesh wording). "שכבות" comes before "בחירת כמה אובייקטים", so moving objects to a layer is
practised after creating one. Flight in 3D (WASD/QE) is about ×1.7 faster (at least 15 m/s near the ground).

**D-071 · Measurement: a height for every point, separate lines.** Every point gets its ground height at once
(`/measure/elevation`), shown next to its coordinates – also with many points, also usable as an exam answer.
Points form separate lines: "קו חדש" (or stopping the tool) closes the current line, and the next point starts a new
one – previously stopping and starting again joined the new points to the old ones. Distance, slope and the slope
profile are computed per line. Applies in every mode (tutorial, free analysis, exam).

**D-072 · Every object is in a layer.** "ללא שכבה" was offered as a move target and then appeared as a pseudo layer
that could not be renamed or deleted. The move choices are the layers plus "שכבה חדשה…" (name it, it is created and
the objects move into it, one undoable step). Deleting a layer moves its objects to another layer
(`DELETE /layers/{id}?move_to=`, default the first other layer) instead of leaving them without one. Objects that
were never in a layer (imported data, the boundary) are listed as "ללא שכבה (נתוני השטח)" – not selectable as the
active layer. The objects list is divided by layer, in each layer's colour.

**D-073 · Exams: identity by personal number; password lock; duplicate; confirm moves on.**
- `POST /attempts` with a personal number that already has an open attempt of that exam returns it (200,
  `resumed: true`) – the name is not part of the identity, so a re-entry never creates a duplicate. A submitted
  number cannot start the exam again (409 `already_submitted`; the instructor can delete a result, D-065).
- An exam can be locked with a password (`PATCH /admin/exercises/{id}` `access_password`, "" unlocks; stored only as
  a salted PBKDF2 hash, `ExerciseOut.locked`). Starting and resuming need it (403 `exam_locked` /
  `wrong_exam_password`).
- "שכפול": a new DRAFT exam with the same questions, order and settings (texts, answers, thresholds) – no
  submissions, results, password or intro video. Question objects on the map are shared with the original.
- "אישור תשובה" confirms and moves to the next question.
- A question that takes one object: drawing again replaces the previous drawing (undoable) instead of collecting
  several and asking which one is the answer. Multi-object questions are unchanged.

**D-074 · Help box; floating UI that never overlaps.** A "?" in the top-left corner of every screen opens the help
box: title, text and contact details written by the instructor (instructor mode → "חלון העזרה"; MongoDB
`app_settings.help`), a presentation to download and an explanation video (files in `<data>/media`, like the exams'
intro videos; on a host without a persistent disk they must be uploaded again after a restart). The floating map UI
shares two CSS variables set on the map stage: `--top-ui` (below the top bar, and below the tutorial strip while it
shows) and `--bottom-ui` (how high the bottom controls reach – one row on a wide map, two when the map is narrower
than 760 px). The tool dock, the object / teleport cards, the drawing panel and notices are bounded by them, so no
panel covers another at any window size.

**D-075 · Measuring: visible or off; inside the exam question; per-exam switch.** The measuring tool works only while
its window is open – closing the "מדידה" window (or the phone sheet) stops it, so the map never collects points
without a visible tool; in an exam it may also stay on while the exam window is open. During an exam the numeric
question shows the measurement itself (points with heights, distance / slope, "כתשובה" copies a value into the
answer) – the trainee no longer has to find the results in another tab, which made the tool look broken. An exam
version can switch measuring off (`ExerciseIn.allow_measure`, stored on the immutable version; older versions =
allowed): then no measuring tool appears in that exam at all (rail, tool dock, question) – numeric answers are typed.
The measurement endpoints themselves stay open (they serve every mode); the switch is a UI rule.

**D-076 · What each mode shows; exam passwords; exam entry; tutorial order.**
- `inModeScope`: free – imported data + the device's own drawings; tutorial – imported data + practice drawings;
  exam – imported data, question objects, own answers (each question narrows it, and with no open question only the
  trainee's answers show – previously "everything"); instructor – imported data + the material of the exam being
  edited / reviewed only (objects its questions name, plus objects drawn for it, tagged `exam_ref`); start
  screen – nothing.
- The exam password is kept with its hash (`access_password.plain`) and shown to the instructor only (list / detail
  with the instructor token, "הצגה"). Exams locked before this keep working; their password cannot be shown until it
  is set again.
- Exam entry asks the server first: a wrong password / submitted number leaves the trainee on the entry form with
  the reason, instead of opening the exam and throwing them back.
- "שכפול" also inside the editor: a copy of the exam as it is on screen (unsaved edits included), as a new draft.
- Tutorial order: height before distance, polygon before line; a lesson "הוספת אובייקטים לשכבה" after "שכבות".

**D-077 · Measurement undo; tutorial returns to the lesson; leaving the tutorial asks first.**
- The measurement has its own undo / redo (`measureUndo` / `measureRedo` in the app store, snapshots of
  `MeasureState`): adding a point, "קו חדש", deleting a line and clearing can be undone ("ביטול" / "חזרה" above the
  points, Ctrl+Z / Ctrl+Y while the measuring tool is on – otherwise these keys still undo drawings). Arriving heights
  and results are not steps of their own; a point brought back whose height never arrived is asked again. The history
  is per mode and per area (it is cleared with the measurement).
- In the tutorial, a task that succeeds shows "הושלם!" for a moment (`RETURN_MS`) and then the tool stops and the
  lesson window comes back, with "לשיעור הבא" one click away.
- The home button in the tutorial asks "לצאת מההדרכה?" – leaving deletes the practice drawings and the lesson progress.

**D-078 · Closed-network installation: one Linux server with Docker, kit built outside.** The closed network gets
the same server as the internet deployment (Dockerfile: UI + API + map) plus its own MongoDB, run with Docker Compose
on one Linux server; users only need a browser. Building needs the internet (packages, the map), so
`deployment/closed-network/build-kit.ps1` builds outside and saves both images as .tar files with the install files
and SHA-256 sums (optionally a `mongodump` of the current database – its address is asked for, never stored).
- MongoDB: single-node replica set (transactions), key file created inside its volume, an administrator user
  (backups / restores) and a server user limited to its database; passwords random, in `/opt/terrain-analysis/.env`
  (root only). No port published – only the server container reaches it.
- `install.sh` (first installation = upgrade): checks the sums, loads the images, keeps `.env` across upgrades and
  refuses to create new passwords when a database volume already exists; `--restore` replaces the database after a
  safety backup and a typed YES. `backup.sh`: database archive + uploaded files (help / intro videos).
- Only `/data/media`, `backups`, `imports`, `logs` are volumes: the map stays in the image so a new image brings its
  map; the Dockerfile creates these folders owned by the server user.
- The Windows desktop package (M9) predates MongoDB and is not the closed-network route.
- Not yet run with real Docker (none on the development machine): the scripts were checked with a stand-in `docker`.

**D-079 · Two folders: frontend (React/Vite/TS) and backend (Node/TS/Express/MongoDB).** For the closed-network
deployments the project is split into `TerrainAnalysis-frontend` (the former `apps/web`, with its git history) and
`TerrainAnalysis-backend`, and the Python/FastAPI server is rewritten in TypeScript with the same API, documents and
behaviour (the earlier code and tests stay in `reference/` for comparison).
- Same MongoDB documents and collection names – an existing database (Atlas, a backup, a `mongodump`) is used as is;
  backups keep the same file format.
- Libraries: jsts (GEOS model) with own WKT reader/writer matching shapely's text, proj4 with an explicit offline list of
  CRS codes (ITM uses the datum shift PROJ picks), geographiclib (pyproj's Geod algorithm, also for the local aeqd
  projection – proj4js's aeqd is wrong on the centre latitude), geotiff for the COG rasters, an own XLSX reader that
  reads cells exactly as openpyxl did (exceljs only writes the template / fixture), multer for uploads.
- Checked against the Python implementation: elevation sampling and terrain tiles bit-identical, imagery tiles within
  JPEG noise, geometry / import / grading outputs identical on the comparison sets; 355 backend tests, 77 frontend,
  9 E2E against the Node backend.
- Deliberate changes: backup list / create / restore require instructor mode (they were open); request validation does
  not coerce numeric strings; the synthetic DEMO terrain uses a different pseudo-random sequence (still DEMO only).
- Closed network: three containers (frontend = nginx serving the build and forwarding `/api`, backend, MongoDB);
  the map is rebuilt from its recorded sources with the Python scripts in `tools/datasets` while the backend image is
  built (outside the network). The Windows desktop package (M9) is not carried over.

**D-080 · Closed network on Windows, nothing installed: the two folders are the system.** (supersedes the Docker kit of
D-078 for the closed network.) The server is a Windows machine with nothing installed and no Docker. `npm run
prepare-offline` (development computer, no downloads) builds both folders and bundles `runtime/node/node.exe` and
`runtime/mongodb/mongod.exe` (+ the Visual C++ runtime DLLs it needs, app-local). On the server both folders are copied
side by side and `start.cmd` runs `src/offline.ts`:
- MongoDB on 127.0.0.1 only (never on the network), data in `data/mongodb`, as a one-node replica set (transactions);
  a mongod left running by a crashed session is adopted, an unclean stop recovers from the journal.
- The site (API + `../TerrainAnalysis-frontend/dist`) on 0.0.0.0:8080 – one address for every computer.
- Settings only from `offline-settings.env` (never the development `.env`, so it can never reach an outside database);
  server logs to `data/logs`. Console messages in English (the Windows console shows Hebrew reversed); the guide is
  `INSTALL-he.md`. Backup = stop + copy `data/`.
- Tested from a copy in a path with spaces, PATH without Node/MongoDB: first start, the real map from the LAN address,
  an instructor password kept across a hard kill and restart; all requests local.
- The frontend's nginx Dockerfile is removed; `Dockerfile` / `render.yaml` remain for the internet test site.
- Update (same day): the target network HAS Node.js and MongoDB. By default nothing is bundled any more: `start.cmd`
  runs the server's Node.js (20+, version checked), and the launcher connects to `TA_MONGO_URI` from
  offline-settings.env or, when empty, the MongoDB service on the same computer (127.0.0.1:27017); it only creates its
  own database (`TA_MONGO_DB`, default terrain_analysis). `--bundle-runtime` keeps the self-contained variant above.
  Backups of the database follow the network's MongoDB procedure (mongodump); uploaded files are in `data/media`.

**D-081 · Cache file names are safe on every file system.** The tile and surround caches were named after the dataset
version (`dem-2022-05-09+s2-2026-08-24..2026-09-16+cog1`). `+` and `..` are refused by OneDrive/SharePoint, some zip
tools and FAT/exFAT drives, so copying a working `data` folder to another computer failed. `safeName()`
(`src/services/datasets/safeName.ts`) keeps plain names as they are and turns any other name into letters, digits, `_`
and `-` plus a short hash of the original (two versions never share a folder). Only the names on disk change: the
dataset version, the API and the UI are unchanged. Caches written under the old names are not read any more (they are
rebuilt on demand) and can be deleted (`data/tiles`, `data/terrain/surround-*`).
