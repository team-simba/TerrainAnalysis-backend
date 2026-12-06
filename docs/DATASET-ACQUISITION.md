# Dataset acquisition workflow

No real terrain or imagery has been acquired. Downloading is **not assumed to be authorized**.

1. **Footprint** – import the Excel; the active area provides `bbox`, `coverage_wkt` (boundary + metric buffer,
   default 2000 m, configurable per import) and `representative_point` (`GET /simulation-areas/{id}`).
2. **Coverage** – required raster coverage = `coverage_wkt`. A dataset is assigned only if its coverage polygon
   *covers* the area's coverage polygon.
3. **CRS** – record the horizontal CRS (e.g. EPSG:2039 ITM or EPSG:4326) and the vertical datum of the DEM.
4. **Source selection** – choose a DTM/DEM and an orthophoto whose licence explicitly allows offline storage on the
   target machine (e.g. national mapping agency products under an agreement, or open DEMs such as Copernicus GLO-30
   if their licence terms are accepted). Record licence name and reference.
5. **Licensing** – confirm offline storage and redistribution rights before copying data to the target computer.
6. **Acquire** through the authorized channel only (no scraping, no tile-service harvesting).
7. **Integrity** – keep provider checksums; the registry computes SHA-256 for each file on registration.
8. **Prepare** – GeoTIFF/COG for elevation (single band, float or int with NoData set) and for imagery (RGB/RGBA or
   grey). Clip to `coverage_wkt` plus margin. No re-tiling needed for the MVP (backend tiles on demand).
9. **Place** files in `data/datasets/<folder>/` with a `dataset.json` manifest (see DATA-CONTRACTS.md).
10. **Register** – UI: "מאגר" → "סריקת תיקיית המאגרים המקומית" (or `POST /api/v1/datasets/scan`).
11. **Validate alignment** – compare imported reference points with known elevations/positions; record results in a
    validation report. Only then may the manifest status become `VERIFIED`.

## Installed datasets
| id | Product | Coverage | Status | Notes |
|---|---|---|---|---|
| `copernicus-glo30-n32e035` | Copernicus DEM GLO-30 (DSM, EGM2008, ~30 m) | 35–36° E, 32–33° N | UNVERIFIED | Open licence with attribution; derived hillshade display; `deployment/datasets/fetch_copernicus_glo30.py` |
| `copernicus-glo30-helios` | Mosaic of GLO-30 tiles N32E034 + N32E035 (no resampling) + Sentinel-2 TCI 2026-10-23, 10 m | 34.8607–35.1426 E, 32.5040–32.7382 N | UNVERIFIED | Built with `deployment/datasets/build_area_mosaic.py`; assigned to the (photo-transcribed) area |

## What is missing right now
- The original Excel file (the current area was typed from a photo and is unverified).
- A more accurate, licensed **DTM** (bare earth), e.g. Survey of Israel products under an agreement – needed for professional use.
- A high-resolution licensed orthophoto (only Sentinel-2 10 m imagery is installed now).
- Agreed accuracy requirements (horizontal/vertical) and a local validation to define `VERIFIED`.
