# Offline operation and Windows packaging

## Guarantees in code
- Backend binds `127.0.0.1` only; CORS only allows `http://127.0.0.1|localhost:*`.
- Cesium: `Ion.defaultAccessToken = ""`, `baseLayer: false`, no geocoder / base-layer picker / ion terrain.
  Cesium Workers/Assets/Widgets are bundled and loaded from `/cesium/`.
- Terrain and imagery come only from `/api/v1/datasets/...` (same origin).
- No web fonts (system Segoe UI / Arial), no analytics, no update checks.
- Production HTML carries a CSP: `default-src 'self'; connect-src 'self'; img-src 'self' data: blob:` …
  (`'unsafe-eval'` is needed by protobufjs inside Cesium; it grants no network access).
- The launcher sets `PROJ_NETWORK=OFF` and disables GDAL's curl access; PROJ/GDAL data files are bundled.

## Closed-network server (current route)
Since the move to MongoDB (D-063) the closed network runs the server image with its own MongoDB on one Linux server:
since D-080 the two project folders run on a Windows server with nothing installed (`start.cmd`, bundled Node.js +
MongoDB) – see `INSTALL-he.md` and D-080. The Docker kit (D-078) and the Windows desktop package below are superseded.

## Packaging (M9)
| Item | Location |
|---|---|
| PyInstaller spec (onedir, windowed + diagnostics exe) | `deployment/launcher/terrain_analysis.spec` |
| Launcher (server thread, Edge app window, Hebrew control window, single instance, `--backup`) | `backend/app/launcher.py` |
| Build script | `deployment/build.py` |
| Offline installer (no admin): ZIP + `install.ps1` / `uninstall.ps1` | `deployment/installer/` |
| Optional `setup.exe` (built automatically if Inno Setup 6 is installed) | `deployment/installer/terrain_analysis.iss` |
| Isolated verification | `deployment/verify_package.py` |

Build (development machine):

```bash
backend/.venv/Scripts/python.exe deployment/build.py
```

```bash
backend/.venv/Scripts/python.exe deployment/verify_package.py
```

Outputs in `deployment/dist/`: `TerrainAnalysis-<version>-win64/` (portable), `TerrainAnalysis-<version>-win64.zip`
(installer package), `SHA256SUMS.txt`.

Runtime layout on the target computer:
- Program: `%LOCALAPPDATA%\Programs\TerrainAnalysis\TerrainAnalysis.exe` (+ `_internal\`: Python runtime, GDAL, PROJ data,
  Alembic migrations, built UI).
- Data: `%LOCALAPPDATA%\TerrainAnalysis\data\` – `database\`, `datasets\`, `imports\`, `backups\`, `logs\`,
  `browser-profile\` (isolated Edge profile). Upgrades replace the program folder only; migrations run at start-up.
- `TerrainAnalysis-diagnostics.exe` is the same program with a console (support / automated checks).

## Verification performed on the development machine
`deployment/verify_package.py` copies the build to a fresh folder and starts it with PATH limited to the Windows
system folders, no Python/Node variables, a fresh data folder and HTTP(S) proxies pointing at a dead port, then checks:
health, UI + CSP, Cesium assets, DEMO DEM generation and tiles, DEM elevation, ITM transform (bundled PROJ db), XLSX
import, exercise submission with reproducible grading, backup, **no DLL loaded from the development environment**,
**listening on 127.0.0.1 only**, and runs the full Playwright E2E suite against the packaged exe (which aborts any
non-local request). Results are recorded in `docs/PROGRESS.md`.

## Acceptance checklist – clean, disconnected Windows computer (still to be performed)
This cannot be proven on the development machine. On a Windows 10/11 x64 computer **without** Python, Node.js or GDAL,
with networking disabled (network adapter off / airplane mode):
1. Copy the ZIP and `SHA256SUMS.txt`; verify: `Get-FileHash .\TerrainAnalysis-*-win64.zip` matches.
2. Extract, run `install.ps1` (Right-click → Run with PowerShell). No admin prompt should appear.
3. Start "מנתח שטח" from the Start menu: the Hebrew control window and the UI window open; top bar shows "שרת מקומי מחובר".
4. Load the DEMO environment; check the map, 2D/3D switch, teleport, drawing, measurement.
5. Import the real Excel file with the confirmed CRS; check the boundary and containment warnings.
6. Answer and submit the DEMO exercise; open results; run "אימות שחזור הבדיקה".
7. Create a backup (control window) and restore it (UI → מאגר → גיבוי ושחזור).
8. Close via "יציאה"; start again – data is still there. Uninstall with `uninstall.ps1`; data folder is kept.
9. Inspect `data\logs\terrain-analysis.log` for errors.

## Known packaging limitations
- Not code-signed: SmartScreen may warn on first start ("More info → Run anyway").
- Requires Microsoft Edge for the dedicated app window; otherwise the default browser is used (still local-only).
- Package size ≈ 250 MB unpacked (GDAL/PROJ/Python runtime).
- No `setup.exe` was produced on this machine because Inno Setup is not installed; the ZIP + `install.ps1` is the installer.
