# API (v1)

Base: `http://127.0.0.1:8765/api/v1`. Full OpenAPI schema: `/openapi.json`, interactive docs: `/docs`
(served locally, no external assets needed for the JSON).

Errors: `{"error": {"code": "...", "message": "<Hebrew>", "details": ...}}` with HTTP 400/404/409/422/500.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Status, GDAL/PROJ versions |
| GET | `/simulation-areas` | List areas |
| GET | `/simulation-areas/{id}` | Area details |
| POST | `/simulation-areas/{id}/activate` | Make an area active (only VALID areas) |
| GET | `/simulation-areas/{id}/features` | Features of an area (including INVALID rows) |
| POST | `/simulation-areas/{id}/validate-features` | Recompute containment |
| GET | `/datasets`, `/datasets/{id}` | Dataset metadata |
| POST | `/datasets/scan` | Register manifests in `data/datasets/` and auto-assign covering datasets |
| GET | `/datasets/{id}/terrain/{z}/{x}/{y}?size=65` | Visualization heightmap tile, Float32 LE, north→south, geographic scheme |
| GET | `/datasets/{id}/imagery/{z}/{x}/{y}.png` | Imagery tile (orthophoto, or DEMO hillshade); 204 outside coverage |
| GET | `/imports/template` | Example XLSX (sheet "אובייקטים" + instructions). `?area_id=` uses that area's boundary and generates sample objects inside it, so the import lands on the same terrain |
| POST | `/imports/upload` | multipart XLSX → `token`, sheets, sample rows |
| POST | `/imports/preview` | `ImportOptions` → validation report (no DB writes) |
| POST | `/imports/commit` | `ImportCommit` → creates ImportBatch + SimulationArea + GeoFeatures in one transaction |
| GET/POST | `/features` | List (filter `simulation_area_id`, `role`, `parent_feature_id`) / create (optional client `id`; `simulation_boundary` only for an area without one; `restore` puts back import provenance on undo; `snap_to_parent` + `snap_tolerance_m` for line points) |
| GET/PATCH/DELETE | `/features/{id}` | Read / edit (optimistic `expected_revision`; line points re-snapped; editing the boundary updates the area) / delete (cascades to line points; any role – deleting the boundary keeps the area, containment → UNKNOWN) |
| POST | `/geo/transform` | Coordinate transform between CRSs |
| POST | `/measure/distance` | `mode`: `horizontal` · `straight_3d` · `surface` |
| POST | `/measure/elevation` | DEM elevation at a point |
| POST | `/measure/slope` | Average slope A→B |
| POST | `/measure/profile` | Elevation profile along a path from the original DEM: samples (`d`, lon, lat, `h`), signed slope % per interval, max/mean |slope| (≤ 4000 samples, step = DEM resolution) |
| POST | `/demo/setup` | Create the synthetic DEMO environment |

| GET/POST | `/exercises` | List (filter `simulation_area_id`) / create (validated definition, version 1) |
| GET | `/exercises/{id}` | Exercise + current (or `?version=n`) version with questions; `include_grading=true` for authoring |
| POST | `/exercises/{id}/versions` | Publish a new immutable version |
| GET/POST | `/attempts` | List (filter `exercise_id`, `status`) / start an attempt on the current version |
| GET | `/attempts/{id}` | Attempt with its exercise version (grading hidden) and answers |
| PUT | `/attempts/{id}/answers/{questionId}` | Save `{value, status: DRAFT\|CONFIRMED, expected_revision}` |

| POST | `/attempts/{id}/submit` | `{allow_unconfirmed}` → snapshot, grade, lock; returns results |
| GET | `/attempts/{id}/results` | Totals + per-question status, score, method, details, reference |
| POST | `/attempts/{id}/results/{questionId}/review` | Manual score for PENDING_MANUAL / NOT_GRADABLE questions |
| POST | `/attempts/{id}/results/verify` | Re-grade the stored snapshot; `{reproducible, different_question_ids, engine versions}` |

`ImportOptions`: `token`, `sheet`, `name_column` (B), `geometry_column` (C), `header_rows` (null = detect),
`source_crs`, `crs_confirmed` (must be `true`), `boundary_name` (default `תיחום גדול לדוגמא`).

## Help box

| Method | Path | Purpose |
|---|---|---|
| GET | `/help` | `{title, text, contact, presentation, video}` (files: `{name, content_type, size}` or null) |
| GET | `/help/files/{presentation\|video}` | Download the presentation (attachment) / stream the video |
| PUT | `/admin/help` | Instructor: `{title, text, contact}` |
| POST / DELETE | `/admin/help/files/{presentation\|video}` | Instructor: upload (PDF/PPTX/PPT/PPSX; MP4/WEBM/OGG) / remove |

Exams: `POST /attempts` takes `password` for a locked exam and returns the open attempt of the same
`participant_number` (`resumed: true`) instead of a new one; `PATCH /admin/exercises/{id}` takes `access_password`
("" unlocks); `ExerciseOut.locked`. `DELETE /layers/{id}?move_to=<layer>` moves the layer's objects (D-072, D-073).

## Device id – header `X-TA-Client`

Every browser sends a random device id (`[A-Za-z0-9-]{8,64}`, kept in `localStorage` `ta.client`; missing = `local`,
malformed = 400). Drawings made in free analysis / the tutorial (`role` annotation or measurement, not imported, not
`question_object` / `admin_sketch`) belong to that device: features lists return only shared objects + the device's
own, and another device's object answers 404 (read, change, delete, line point on it). Layers:
`/simulation-areas/{id}/layers?scope=personal` (default, this device's) or `scope=shared` (the instructor's layers for
exam material – everyone reads, creating / changing needs `X-Admin-Token`); `LayerOut.shared`. (D-069)

## Instructor (admin) – header `X-Admin-Token`

| Method | Path | Purpose |
|---|---|---|
| GET | `/admin/auth/status` | `{configured, authenticated}` |
| POST | `/admin/auth/setup` · `/admin/auth/login` · `/admin/auth/logout` · `/admin/auth/change` | Local instructor password / session token |
| PATCH | `/admin/exercises/{id}` | `status` (DRAFT/PUBLISHED/ARCHIVED), `results_policy`, `results_released` – no new version |
| GET | `/admin/attempts?exercise_id=` | Attempts with name, personal number, score, grading status |
| POST | `/admin/references/rows` | Parse an uploaded workbook (explicit CRS) into validated geometries for reference answers |
| POST | `/admin/areas/{id}/features/import` | Add workbook rows to an existing area as reference objects (invalid rows kept, flagged) |
| POST | `/admin/grading/preview` | Grade a trial geometry against an unsaved definition |
| POST | `/admin/exercises/{id}/trial` | Re-score submitted answers of one question with a candidate definition (read-only) |

Authoring (`POST /exercises`, `POST /exercises/{id}/versions`), `include_grading=true`, manual review and drafts in
`GET /exercises` require the token. `GET /attempts/{id}/results` returns `results_visible: false` (no score/answers)
until the exam's results are released, unless the policy is `immediate`.

