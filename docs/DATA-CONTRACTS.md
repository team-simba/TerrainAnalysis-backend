# Data contracts

## Excel input
- One worksheet per import (selectable). Default columns: **B = object name**, **C = WKT**. Both configurable.
- Header rows: auto-detected (leading rows whose geometry cell is not WKT, max 10) or set explicitly.
- WKT: POINT, LINESTRING, POLYGON (with holes), MULTIPOINT, MULTILINESTRING, MULTIPOLYGON. Any vertex count
  (technical limit `TA_MAX_VERTICES_PER_GEOMETRY`, default 200 000). Optional `SRID=n;` prefix is checked
  against the confirmed CRS. Z values are ignored with a warning.
- Axis order = the CRS's x,y. For EPSG:4326 this is **lon lat** (as in `POINT(35.12 32.68)`).
- The source CRS is never guessed; the user must confirm it (`crs_confirmed`).

## Boundary (Simulation Area)
Row whose normalized name (NFC, collapsed whitespace) equals `boundary_name`:
- valid Polygon → accepted as is;
- closed, simple LineString with ≥3 distinct vertices and non-zero area → converted to Polygon;
- open line, self-intersection, degenerate ring, other types → **error, import blocked**;
- zero or multiple matching rows → error.

## Containment (topological, vs. the normalized boundary polygon)
| Value | Rule |
|---|---|
| `INSIDE` | `boundary.contains_properly(g)` |
| `TOUCHES_BOUNDARY` | covered by the boundary but touching its edge, **or** touching only from outside |
| `PARTIALLY_OUTSIDE` | intersects interior and extends outside |
| `OUTSIDE` | disjoint |

## Stored entities (SQLite)
- `SimulationArea`: id, name, original_wkt, original_geometry_type, source_crs, geometry_wkt/geojson (EPSG:4326),
  bbox, representative_point, area_m2 (geodesic), coverage_buffer_m, coverage_wkt, validation_status/messages,
  dataset_id, dataset_version, import_batch_id, is_active, timestamps.
- `GeoFeature`: id, role (`simulation_boundary|reference|student_answer|measurement|annotation`), label, geometry_type,
  original_wkt, source_crs, geometry_wkt/geojson (null when invalid), validity, validation_messages, containment,
  parent_feature_id, simulation_area_id, dataset_id, import_batch_id, source_sheet, source_row, properties, revision.
- `ImportBatch`: id, file_name, file_sha256, worksheet, mapping, source_crs, report.
- `Dataset`: id, name, source, version, status (`DEMO|UNVERIFIED|VERIFIED`), horizontal_crs, vertical_datum,
  coverage_wkt, resolution_m, accuracy, license, acquisition_date, elevation_path, imagery_path (relative), checksums.

Line points (M5) are `GeoFeature` POINTs with `parent_feature_id` → LineString and
`properties = {kind: "line_point", sequence, distance_along_m, snap_offset_m, question_id, answer_state}`.
Drawn WKT uses the shortest round-trip decimal form of each float, so coordinates survive storage unchanged.

## Exercises (M7)
- `Exercise`: id, name, description, simulation_area_id, dataset_id, status, current_version.
- `ExerciseVersion` (immutable): exercise_id, version, name, description, dataset_id, dataset_version, reference_feature_ids,
  initial_camera, grading.
- `Question`: id (per version), question_key (stable), position, type, title, prompt, instructions, config, grading, points.
- `Attempt`: exercise_id, exercise_version_id, participant_name, status (`IN_PROGRESS|SUBMITTED`), timestamps.
- `Answer`: attempt_id, question_id, status (`DRAFT|CONFIRMED`), value, feature_ids, revision.

| Type | Config | Answer value |
|---|---|---|
| `open_text` | – | `{text}` |
| `dropdown` | `options[{id,label}]` | `{option_id}` |
| `select_point` / `draw_line` / `draw_polygon` | – | `{feature_id}` (student_answer feature of that attempt+question) |
| `classify_points` | `options`, `point_feature_ids` | `{classifications: {point_id: option_id}}` |
| `classify_line_points` | `options`, `line_feature_id`, `line_point_ids`, `allow_student_line_points`, `max_student_line_points` | same |
| `numeric_measurement` | `unit` (`m|percent|degrees`), `measurement_kind` | `{value, unit, source?}` |

All types may carry `target {lon, lat, label}` (teleport) and `grading` (evaluated in M8; hidden from attempts).
Student answer features: `role = student_answer`, `properties.attempt_id`, `properties.question_key`.

## Grading (M8)
Definitions per type are documented in `backend/app/services/grading/engine.py` (module docstring) and validated on exercise
creation. Result statuses: `CORRECT, PARTIAL, INCORRECT, PENDING_MANUAL, UNANSWERED, NOT_GRADABLE` (+ `REVIEWED` after a manual
review).
- `AttemptGrading`: attempt_id, engine_version, **snapshot** (immutable JSON: questions with config/grading/points/resolved
  references, answers with values and student geometry WKT, dataset id/version), score, max_score, status
  (`COMPLETE|PENDING_REVIEW`), graded_at.
- `AnswerResult`: attempt_id, question_id, **auto** (immutable automatic result), effective status/score/max_score, review.

Not persisted yet: ad-hoc Measurement entities (measurements are returned, not stored, unless copied into an answer).

## Dataset manifest (`data/datasets/<folder>/dataset.json`)
```json
{
  "id": "galil-dtm-2026",
  "name": "...",
  "version": "1",
  "status": "UNVERIFIED",
  "source": "provider, product, licence reference",
  "horizontal_crs": "EPSG:2039",
  "vertical_datum": "e.g. Israel Land Survey orthometric heights",
  "elevation": "dtm.tif",
  "imagery": "ortho.tif",
  "resolution_m": 5,
  "accuracy": {"vertical_rmse_m": 0.5, "validation_report": "reports/validation.pdf"},
  "license": {"name": "...", "offline_storage_allowed": true},
  "acquisition_date": "2025-04-01"
}
```
`VERIFIED` is rejected unless `accuracy.validation_report` is present. A declared `horizontal_crs` must match the raster.

## Measurement result envelope
`value, unit, method, dataset_id, dataset_version, quality_status (DEMO|UNVERIFIED|VERIFIED|NO_DATASET),
crs_context {input_crs, geodesic_ellipsoid, dataset_horizontal_crs, vertical_datum}, uncertainty, details, warnings`.
