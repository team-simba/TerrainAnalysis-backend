# Acceptance status

| Milestone | Criterion | Status | Evidence |
|---|---|---|---|
| M1 | App starts locally; frontend talks to backend | ✅ | `test_health`, E2E "שרת מקומי מחובר" |
| M2 | Excel defines a Simulation Area + objects | ✅ (synthetic fixture) | `tests/integration/test_import_api.py`, E2E import test |
| M2 | Real Excel file | ⛔ blocked | Original XLSX not in workspace |
| M3 | Region displayed from local data without internet | ✅ DEMO only | E2E DEMO test, no external requests |
| M3 | Real terrain for the real area | ⛔ blocked | No licensed DEM/orthophoto installed |
| M4 | Location preserved through 2D/3D and teleport | ✅ | E2E centre-preservation + teleport assertions |
| M4 | Camera navigation restrictions to the area | ❌ not done | |
| M5 | Objects created, edited, stored and restored without precision loss | ✅ | `test_drawing_api.py`, `DrawingEngine.test.ts`, E2E "M5 drawing" |
| M6 | Calculations match independent results | ✅ partial | `tests/geospatial`, `test_measure_and_demo.py`; elevation profile UI not done |
| M7 | A complete exercise can be answered with geographic and non-geographic inputs | ✅ | `test_exercises_api.py`, `session.test.ts`, E2E "M7 exercise" |
| M8 | Submitted answers graded consistently and reproducibly | ✅ | `test_grading_engine.py`, `test_grading_api.py` (verify), E2E "M8 grading" |
| M9 | Runs without development dependencies, local-only | ✅ on dev machine | `verify_package.py` 14/14 (stripped env, DLL + socket checks), `e2e:packaged` 5/5 |
| M9 | Clean, disconnected Windows computer | ⏳ pending | Checklist in docs/OFFLINE.md; unsigned exe blocked by Smart App Control here (signing decision) |
