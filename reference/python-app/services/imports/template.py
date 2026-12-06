"""Downloadable example workbook showing the expected import format.

When an area is given, the example uses that area's own boundary (so importing it lands exactly on the
same terrain/imagery) plus a few clearly-labelled sample objects generated inside it. Without an area a
generic example is produced. Sample objects are illustrative only and are named "(דוגמה)".

Layout (sheet "אובייקטים", imported with the defaults – B = name, C = WKT, one header row):
A "#" · B name · C WKT · D type · E explanation. Columns A, D and E are reading aids and are ignored by the
importer. Sheet "הסבר" explains the format in a topic / explanation / example table.
"""

from __future__ import annotations

import io

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from shapely.geometry import LineString, Point, Polygon
from shapely.geometry.base import BaseGeometry

DEFAULT_BOUNDARY_NAME = "תיחום גדול לדוגמא"

GENERIC_BOUNDARY = Polygon([(35.05, 32.64), (35.13, 32.64), (35.13, 32.70), (35.05, 32.70)])

SHEET_OBJECTS = "אובייקטים"
SHEET_HELP = "הסבר"
EMPTY_ROWS = 15
HEADERS = ["#", "שם האובייקט", "גאומטריה (WKT)", "סוג", "הסבר"]

_TYPE_LABEL = {"POINT": "נקודה", "LINESTRING": "קו", "POLYGON": "פוליגון (שטח)"}

_ACCENT = "3F6212"
_HEAD_FILL = PatternFill("solid", fgColor="DDE7C7")
_BOUNDARY_FILL = PatternFill("solid", fgColor="FFF4CC")
_SECTION_FILL = PatternFill("solid", fgColor="EEF3E2")
_THIN = Side(style="thin", color="B7C4A1")
_BORDER = Border(left=_THIN, right=_THIN, top=_THIN, bottom=_THIN)
_WRAP_TOP = Alignment(wrap_text=True, vertical="top")
_LTR_TOP = Alignment(wrap_text=True, vertical="top", horizontal="left", readingOrder=1)


def _fmt(x: float, y: float) -> str:
    return f"{x:.6f} {y:.6f}"


def _join(coords) -> str:
    return ", ".join(_fmt(x, y) for x, y in coords)


def _boundary_wkt(poly: Polygon) -> str:
    """Closed LINESTRING of the exterior ring (the format of the original boundary rows)."""
    return f"LINESTRING({_join(poly.exterior.coords)})"


def _rounded(g: BaseGeometry) -> BaseGeometry:
    from shapely import wkt

    return wkt.loads(wkt.dumps(g, rounding_precision=6))


def sample_objects(boundary: Polygon) -> list[tuple[str, str]]:
    """Point / line / polygon examples strictly inside the boundary (after 6-decimal rounding)."""
    c = boundary.representative_point()
    minx, miny, maxx, maxy = boundary.bounds
    s = 0.08 * min(maxx - minx, maxy - miny)
    for _ in range(12):
        pt = Point(c.x, c.y)
        line = LineString([(c.x - s, c.y - 0.5 * s), (c.x - 0.3 * s, c.y - 0.9 * s), (c.x + 0.6 * s, c.y - 0.6 * s)])
        poly = Polygon([(c.x - 0.8 * s, c.y + 0.3 * s), (c.x - 0.2 * s, c.y + 0.2 * s),
                        (c.x - 0.1 * s, c.y + 0.8 * s), (c.x - 0.7 * s, c.y + 0.9 * s)])
        geoms = [_rounded(g) for g in (pt, line, poly)]
        if all(boundary.contains(g) for g in geoms):
            return [
                ("נקודת תצפית (דוגמה)", f"POINT({_fmt(geoms[0].x, geoms[0].y)})"),
                ("ציר תנועה (דוגמה)", f"LINESTRING({_join(geoms[1].coords)})"),
                ("שטח (דוגמה)", f"POLYGON(({_join(geoms[2].exterior.coords)}))"),
            ]
        s /= 2
    return [("נקודת תצפית (דוגמה)", f"POINT({_fmt(c.x, c.y)})")]


def _row_explanation(kind: str, boundary_name: str) -> str:
    if kind == "BOUNDARY":
        return (f'שורת התיחום – מגדירה את גבולות אזור הסימולציה. חובה שורה אחת בשם "{boundary_name}". '
                "קו סגור: הנקודה האחרונה זהה לראשונה.")
    return {
        "POINT": "נקודה: POINT(אורך רוחב) – קואורדינטה אחת.",
        "LINESTRING": "קו / ציר: LINESTRING(אורך רוחב, אורך רוחב, …) – לפחות שתי נקודות, מופרדות בפסיקים.",
        "POLYGON": "שטח סגור: POLYGON((…)) – סוגריים כפולים, והנקודה האחרונה חוזרת על הראשונה.",
    }.get(kind, "")


def _help_rows(boundary_name: str, from_area: bool) -> list[tuple[str, str, str] | str]:
    """Rows of the help sheet: a plain string is a section title, a tuple is (topic, explanation, example)."""
    return [
        "מה זה הקובץ",
        ("מטרה", 'קובץ דוגמה במבנה שהמערכת יודעת לייבא. מחליפים את שורות הדוגמה בנתונים שלכם ומייבאים '
                 'דרך "ייבוא נתונים" בסרגל העליון.', ""),
        ("התיחום בקובץ", "זהו התיחום של האזור הפתוח במערכת – ייבוא הקובץ נוחת בדיוק על אותו שטח."
                        if from_area else "תיחום לדוגמה בלבד – החליפו אותו בתיחום האזור שלכם.", ""),
        ('שורות "(דוגמה)"', "להמחשה בלבד – מחקו או החליפו אותן.", ""),
        f'גיליון "{SHEET_OBJECTS}" – העמודות',
        ("עמודה A – #", "מספור שורות לנוחות. לא נקרא בייבוא.", "1, 2, 3…"),
        ("עמודה B – שם האובייקט", "שם חופשי, עברית נתמכת. מוצג במפה וברשימת האובייקטים.", "נקודת תצפית צפונית"),
        ("עמודה C – גאומטריה (WKT)", "המיקום והצורה בפורמט WKT (ראו סוגים למטה). זו העמודה היחידה שקובעת מיקום.",
         "POINT(35.12 32.68)"),
        ("עמודות D–E – סוג, הסבר", "עזר לקריאה בלבד – לא נקראות בייבוא, אפשר להשאיר ריקות.", ""),
        ("שורה 1", "שורת כותרת. המערכת מזהה אותה אוטומטית ומדלגת עליה.", ""),
        ("שורות ריקות", "מדולגות. אפשר להוסיף כמה שורות שרוצים.", ""),
        "שורת התיחום (חובה)",
        ("שם", f'שורה אחת שהשם שלה בדיוק "{boundary_name}" (אפשר לבחור שם אחר באשף הייבוא).', boundary_name),
        ("צורה", "POLYGON תקין, או LINESTRING סגור – הנקודה האחרונה זהה לראשונה, והקו לא חותך את עצמו.",
         "LINESTRING(35.05 32.64, 35.13 32.64, 35.13 32.70, 35.05 32.64)"),
        ("קו פתוח", "לא נסגר אוטומטית – הייבוא ייחסם עד שתתקנו את הקובץ.", ""),
        "סוגי גאומטריה (עמודה C)",
        ("נקודה", "POINT(אורך רוחב)", "POINT(35.12 32.68)"),
        ("קו / ציר", "LINESTRING(נקודה, נקודה, …) – לפחות שתי נקודות.",
         "LINESTRING(35.10 32.66, 35.11 32.65, 35.09 32.65)"),
        ("שטח (פוליגון)", "POLYGON((נקודה, נקודה, …, נקודה ראשונה)) – סוגריים כפולים, טבעת סגורה.",
         "POLYGON((35.06 32.68, 35.07 32.68, 35.07 32.69, 35.06 32.68))"),
        ("ריבוי", "MULTIPOINT / MULTILINESTRING / MULTIPOLYGON נתמכים גם הם.",
         "MULTIPOINT((35.1 32.6), (35.2 32.7))"),
        "קואורדינטות",
        ("סדר", "קודם אורך (מזרח, ~35) ואז רוחב (צפון, ~32), מופרדים ברווח. בין נקודות – פסיק.", "35.12 32.68"),
        ("מערכת", "בדוגמה: WGS84 (EPSG:4326) במעלות עשרוניות. המערכת לא מנחשת – בוחרים ומאשרים באשף.", "EPSG:4326"),
        ("רשת ישראל", "אפשר גם ITM (EPSG:2039) במטרים – בוחרים אותה באשף.", "POINT(200000 700000)"),
        "שלבי הייבוא",
        ("1", "שמרו את הקובץ (xlsx).", ""),
        ("2", '"ייבוא נתונים" בסרגל העליון ← בחירת הקובץ.', ""),
        ("3", "בדקו גיליון ועמודות (ברירת מחדל: B = שם, C = גאומטריה), בחרו ואשרו מערכת קואורדינטות.", ""),
        ("4", '"בדיקה ותצוגה מקדימה" – רואים כל שורה: תקינה / לא תקינה / מחוץ לתיחום.', ""),
        ("5", '"אישור וייבוא" – האזור והאובייקטים מוצגים על המפה.', ""),
        "חשוב לדעת",
        ("שורות לא תקינות", "נשמרות ומסומנות כלא תקינות – לא נמחקות ולא מתוקנות אוטומטית.", ""),
        ("מחוץ לתיחום", "אובייקט מחוץ לתיחום (או חוצה אותו) נשמר ומסומן.", ""),
    ]


def _write_objects_sheet(ws, rows: list[tuple[str, str]], boundary_name: str) -> None:
    ws.title = SHEET_OBJECTS
    ws.sheet_view.rightToLeft = True
    ws.append(HEADERS)
    for cell in ws[1]:
        cell.font = Font(bold=True, color=_ACCENT)
        cell.fill = _HEAD_FILL
        cell.border = _BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    ws.row_dimensions[1].height = 24
    for i, (name, wkt_text) in enumerate(rows, start=1):
        kind = "BOUNDARY" if i == 1 else wkt_text.split("(", 1)[0].strip().upper()
        type_label = "תיחום (חובה)" if kind == "BOUNDARY" else _TYPE_LABEL.get(kind, kind)
        ws.append([i, name, wkt_text, type_label, _row_explanation(kind, boundary_name)])
    for n in range(len(rows) + 1, len(rows) + 1 + EMPTY_ROWS):
        ws.append([n, None, None, None, None])
    for r in ws.iter_rows(min_row=2, max_row=ws.max_row):
        for cell in r:
            cell.border = _BORDER
            cell.alignment = _WRAP_TOP
        r[0].alignment = Alignment(horizontal="center", vertical="top")
        r[0].font = Font(color="808080")
        r[2].alignment = _LTR_TOP
        r[2].font = Font(name="Consolas", size=10)
        r[4].font = Font(color="555555", size=10)
    for cell in ws[2]:
        cell.fill = _BOUNDARY_FILL
    ws["B2"].font = Font(bold=True)
    for col, width in zip("ABCDE", (5, 30, 70, 16, 60), strict=True):
        ws.column_dimensions[col].width = width
    ws.freeze_panes = "B2"
    ws.auto_filter.ref = f"A1:E{ws.max_row}"


def _write_help_sheet(ws, boundary_name: str, from_area: bool) -> None:
    ws.sheet_view.rightToLeft = True
    ws.append(["הוראות לקובץ הייבוא"])
    ws.merge_cells("A1:C1")
    ws["A1"].font = Font(bold=True, size=15, color=_ACCENT)
    ws.row_dimensions[1].height = 28
    ws.append(["נושא", "הסבר", "דוגמה"])
    for cell in ws[2]:
        cell.font = Font(bold=True, color=_ACCENT)
        cell.fill = _HEAD_FILL
        cell.border = _BORDER
        cell.alignment = Alignment(horizontal="center", vertical="center")
    for item in _help_rows(boundary_name, from_area):
        if isinstance(item, str):
            ws.append([item])
            r = ws.max_row
            ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=3)
            ws.cell(r, 1).font = Font(bold=True, size=12)
            ws.cell(r, 1).fill = _SECTION_FILL
            ws.row_dimensions[r].height = 22
            continue
        ws.append(list(item))
        r = ws.max_row
        for c in range(1, 4):
            cell = ws.cell(r, c)
            cell.border = _BORDER
            cell.alignment = _WRAP_TOP
        ws.cell(r, 1).font = Font(bold=True)
        ws.cell(r, 3).alignment = _LTR_TOP
        ws.cell(r, 3).font = Font(name="Consolas", size=10)
    ws.column_dimensions["A"].width = 26
    ws.column_dimensions["B"].width = 80
    ws.column_dimensions["C"].width = 55


def build_template(boundary: BaseGeometry | None = None, boundary_name: str = DEFAULT_BOUNDARY_NAME) -> bytes:
    from_area = isinstance(boundary, Polygon) and not boundary.is_empty
    poly: Polygon = boundary if from_area else GENERIC_BOUNDARY  # type: ignore[assignment]
    rows = [(boundary_name, _boundary_wkt(poly)), *sample_objects(poly)]

    wb = Workbook()
    _write_objects_sheet(wb.active, rows, boundary_name)
    _write_help_sheet(wb.create_sheet(SHEET_HELP), boundary_name, from_area)
    wb.active = 0
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
