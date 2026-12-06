r"""Reproducibly install the Copernicus DEM GLO-30 tile N32 E035 (development machine, needs internet).

    backend/.venv/Scripts/python.exe deployment/datasets/fetch_copernicus_glo30.py [--data-dir DIR]

Downloads the tile from the official AWS Open Data distribution, verifies size and SHA-256 against the
recorded manifest, and writes data/datasets/copernicus-glo30-n32e035/{tif,dataset.json}. For an offline target
computer copy that folder into %LOCALAPPDATA%\TerrainAnalysis\data\datasets\ and run "סריקת תיקיית המאגרים".
Licence: Copernicus DEM GLO-30 public (attribution in the manifest).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MANIFEST = HERE / "copernicus-glo30-n32e035.dataset.json"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=str(ROOT / "data"))
    args = ap.parse_args()
    m = json.loads(MANIFEST.read_text(encoding="utf-8"))
    dl = m["download"]
    dest = Path(args.data_dir) / "datasets" / m["id"]
    tif = dest / m["elevation"]
    dest.mkdir(parents=True, exist_ok=True)
    if not tif.exists():
        part = tif.with_suffix(".part")
        print(f"downloading {dl['url']} ({dl['size_bytes'] / 1e6:.1f} MB)")
        with urllib.request.urlopen(dl["url"], timeout=120) as r, part.open("wb") as f:  # official distribution URL
            shutil.copyfileobj(r, f, 1 << 20)
        part.replace(tif)
    h = hashlib.sha256()
    with tif.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    if tif.stat().st_size != dl["size_bytes"] or h.hexdigest() != dl["sha256"]:
        print("checksum/size mismatch – file removed", file=sys.stderr)
        tif.unlink()
        return 1
    (dest / "dataset.json").write_text(json.dumps(m, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"ok: {tif} sha256={h.hexdigest()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
