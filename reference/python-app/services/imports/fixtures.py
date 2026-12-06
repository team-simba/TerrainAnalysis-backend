"""SYNTHETIC fixture workbook for automated tests and the DEMO environment.

Coordinates are deliberately placed near 0°E 0°N (open ocean, "Null Island")
so that the fixture can never be mistaken for a real simulation area.
"""

from __future__ import annotations

import math
from pathlib import Path

from openpyxl import Workbook

DEMO_FIXTURE_CRS = "EPSG:4326"
BOUNDARY_NAME = "תיחום גדול לדוגמא"

# closed LINESTRING (first == last), counter-clockwise, ~6.6 km × 5.5 km
BOUNDARY_COORDS = [
    (0.010, 0.010), (0.040, 0.008), (0.070, 0.012), (0.072, 0.035),
    (0.068, 0.060), (0.040, 0.062), (0.012, 0.058), (0.008, 0.032), (0.010, 0.010),
]


def _ls(coords) -> str:
    return ", ".join(f"{x:.6f} {y:.6f}" for x, y in coords)


def _circle(cx: float, cy: float, r: float, n: int) -> list[tuple[float, float]]:
    pts = [(cx + r * math.cos(2 * math.pi * i / n), cy + r * math.sin(2 * math.pi * i / n)) for i in range(n)]
    return pts + [pts[0]]


def fixture_rows() -> list[tuple[str | None, str | None]]:
    long_poly = _circle(0.045, 0.040, 0.006, 720)
    return [
        (BOUNDARY_NAME, f"LINESTRING({_ls(BOUNDARY_COORDS)})"),
        ("נקודת תצפית צפונית", "POINT(0.030000 0.050000)"),
        ("נקודת תצפית דרומית", "POINT(0.050000 0.020000)"),
        ("מעיין", "POINT(0.025000 0.030000)"),
        ("ציר תנועה ראשי", "LINESTRING(0.015000 0.015000, 0.025000 0.025000, 0.040000 0.030000, 0.060000 0.045000)"),
        ("ערוץ נחל", "LINESTRING(0.020000 0.055000, 0.030000 0.040000, 0.035000 0.025000, 0.045000 0.015000)"),
        ("חורשה", "POLYGON((0.020000 0.020000, 0.030000 0.020000, 0.030000 0.028000, 0.020000 0.028000, 0.020000 0.020000))"),
        ("פוליגון ארוך (720 קודקודים)", f"POLYGON(({_ls(long_poly)}))"),
        ("שטח עם חור",
         "POLYGON((0.050000 0.025000, 0.065000 0.025000, 0.065000 0.035000, 0.050000 0.035000, 0.050000 0.025000),"
         "(0.055000 0.028000, 0.060000 0.028000, 0.060000 0.032000, 0.055000 0.032000, 0.055000 0.028000))"),
        ("נקודה מחוץ לתיחום", "POINT(0.200000 0.200000)"),
        ("קו חוצה תיחום", "LINESTRING(0.060000 0.050000, 0.090000 0.050000)"),
        ("נקודה על קו התיחום", "POINT(0.010000 0.010000)"),
        ("WKT שגוי", "POLYGON((0.020000 0.020000, 0.030000"),
        ("פוליגון חותך את עצמו", "POLYGON((0.030 0.030, 0.040 0.040, 0.040 0.030, 0.030 0.040, 0.030 0.030))"),
        ("גאומטריה חסרה", None),
    ]


def build_fixture_workbook(path: Path, rows: list[tuple[str | None, str | None]] | None = None,
                           sheet_title: str = "אובייקטים") -> Path:
    wb = Workbook()
    ws = wb.active
    ws.title = sheet_title
    ws.append(["#", "שם אובייקט", "גאומטריה (WKT)"])
    for i, (name, wkt) in enumerate(rows if rows is not None else fixture_rows(), start=1):
        ws.append([i, name, wkt])
    info = wb.create_sheet("README")
    info.append(["SYNTHETIC TEST FIXTURE – NOT REAL GEOGRAPHIC DATA"])
    info.append(["קובץ בדיקה סינתטי – אינו מייצג שטח אמיתי"])
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)
    return path
