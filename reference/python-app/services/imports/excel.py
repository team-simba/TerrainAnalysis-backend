"""Excel (XLSX) + WKT import: preview (no DB writes) and transactional commit."""

from __future__ import annotations

import hashlib
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.utils import column_index_from_string
from openpyxl.utils.exceptions import InvalidFileException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import orm
from app.services.geometry import core
from app.services.geometry.core import Issue

WKT_PREFIX = re.compile(
    r"^\s*(SRID=\d+;\s*)?(POINT|LINESTRING|POLYGON|MULTIPOINT|MULTILINESTRING|MULTIPOLYGON|GEOMETRYCOLLECTION)\b",
    re.IGNORECASE,
)
TOKEN_RE = re.compile(r"^[0-9a-f]{32}$")
MAX_HEADER_SCAN = 10


class ImportError_(ValueError):
    """Raised for user-facing import errors (message is Hebrew)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def normalize_name(name: str | None) -> str:
    if name is None:
        return ""
    text = unicodedata.normalize("NFC", str(name))
    return " ".join(text.split())


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def stored_upload_path(imports_dir: Path, token: str) -> Path:
    if not TOKEN_RE.match(token):
        raise ImportError_("invalid_token", "מזהה קובץ ייבוא לא תקין")
    path = (imports_dir / f"{token}.xlsx").resolve()
    if path.parent != imports_dir.resolve():
        raise ImportError_("invalid_token", "מזהה קובץ ייבוא לא תקין")
    if not path.exists():
        raise ImportError_("upload_not_found", "קובץ הייבוא לא נמצא. יש להעלות אותו מחדש")
    return path


def _open(path: Path):
    try:
        return load_workbook(path, read_only=True, data_only=True)
    except (InvalidFileException, KeyError, OSError, ValueError) as exc:
        raise ImportError_("unreadable_xlsx", f"לא ניתן לקרוא את קובץ ה-Excel: {exc}") from exc
    except Exception as exc:  # zipfile.BadZipFile and friends
        raise ImportError_("unreadable_xlsx", f"לא ניתן לקרוא את קובץ ה-Excel: {exc}") from exc


def list_sheets(path: Path) -> list[dict]:
    wb = _open(path)
    try:
        out = []
        for ws in wb.worksheets:
            rows = []
            for i, row in enumerate(ws.iter_rows(values_only=True)):
                if i >= 5:
                    break
                rows.append([_cell_preview(v) for v in row[:10]])
            out.append({"name": ws.title, "max_row": ws.max_row, "max_column": ws.max_column, "sample": rows})
        return out
    finally:
        wb.close()


def _cell_preview(value) -> str | None:
    if value is None:
        return None
    s = str(value)
    return s if len(s) <= 120 else s[:117] + "..."


def _col_index(col: str) -> int:
    try:
        return column_index_from_string(col.strip().upper()) - 1
    except ValueError as exc:
        raise ImportError_("invalid_column", f"עמודה לא תקינה: {col}") from exc


@dataclass
class RowResult:
    sheet: str
    row_number: int  # 1-based Excel row number
    name: str
    original_wkt: str
    parsed: core.ParsedGeometry
    is_boundary: bool = False
    containment: str = "UNKNOWN"
    issues: list[Issue] = field(default_factory=list)

    @property
    def validity(self) -> str:
        return "VALID" if self.parsed.is_valid else "INVALID"

    def all_issues(self) -> list[dict]:
        return [i.to_dict() for i in (self.parsed.issues + self.issues)]


@dataclass
class PreviewResult:
    sheet: str
    header_rows: int
    source_crs: str
    boundary_name: str
    rows: list[RowResult]
    boundary: core.BoundaryResult | None
    boundary_row: RowResult | None
    file_issues: list[Issue]
    file_sha256: str

    @property
    def can_commit(self) -> bool:
        return (
            self.boundary is not None
            and self.boundary.is_valid
            and not any(i.severity == "error" for i in self.file_issues)
        )


def detect_header_rows(raw_rows: list[tuple], geom_idx: int) -> int:
    for i, row in enumerate(raw_rows[:MAX_HEADER_SCAN]):
        value = row[geom_idx] if geom_idx < len(row) else None
        if value is not None and WKT_PREFIX.match(str(value)):
            return i
    return 1 if raw_rows else 0


def preview_import(
    path: Path,
    *,
    sheet: str | None,
    name_column: str = "B",
    geometry_column: str = "C",
    header_rows: int | None = None,
    source_crs: str,
    boundary_name: str,
    max_vertices: int = 200_000,
    session: Session | None = None,
) -> PreviewResult:
    try:
        core.resolve_crs(source_crs)
    except core.CrsValidationError as exc:
        raise ImportError_("invalid_crs", str(exc)) from exc

    name_idx = _col_index(name_column)
    geom_idx = _col_index(geometry_column)
    wb = _open(path)
    try:
        if sheet is None:
            ws = wb.worksheets[0]
        elif sheet in wb.sheetnames:
            ws = wb[sheet]
        else:
            raise ImportError_("sheet_not_found", f"גיליון לא נמצא: {sheet}")
        raw_rows = list(ws.iter_rows(values_only=True))
        sheet_name = ws.title
    finally:
        wb.close()

    if header_rows is None:
        header_rows = detect_header_rows(raw_rows, geom_idx)

    sha = file_sha256(path)
    file_issues: list[Issue] = []
    rows: list[RowResult] = []
    for offset, row in enumerate(raw_rows[header_rows:]):
        row_number = header_rows + offset + 1
        name_val = row[name_idx] if name_idx < len(row) else None
        geom_val = row[geom_idx] if geom_idx < len(row) else None
        if (name_val is None or str(name_val).strip() == "") and (
            geom_val is None or str(geom_val).strip() == ""
        ):
            continue  # fully empty row
        wkt_text = "" if geom_val is None else str(geom_val)
        # Strip an optional EWKT SRID prefix but report it; CRS comes from the user.
        srid_match = re.match(r"^\s*SRID=(\d+);", wkt_text, re.IGNORECASE)
        row_issues: list[Issue] = []
        wkt_for_parse = wkt_text
        if srid_match:
            srid = f"EPSG:{srid_match.group(1)}"
            wkt_for_parse = wkt_text[srid_match.end():]
            if core.resolve_crs(srid) != core.resolve_crs(source_crs):
                row_issues.append(
                    Issue("srid_mismatch", "error", f"ה-SRID בתא ({srid}) שונה מה-CRS שנבחר ({source_crs})")
                )
        parsed = core.parse_wkt(wkt_for_parse, source_crs, max_vertices=max_vertices)
        name = normalize_name(name_val)
        if not name:
            row_issues.append(Issue("missing_name", "warning", "לשורה אין שם אובייקט"))
            name = f"שורה {row_number}"
        rows.append(RowResult(sheet_name, row_number, name, wkt_text, parsed, issues=row_issues))

    if not rows:
        file_issues.append(Issue("no_rows", "error", "לא נמצאו שורות נתונים בגיליון"))

    # Duplicate names / geometries inside the file.
    seen_names: dict[str, int] = {}
    seen_geoms: dict[str, int] = {}
    for r in rows:
        if r.name in seen_names:
            r.issues.append(
                Issue("duplicate_name", "warning", f"שם כפול – מופיע גם בשורה {seen_names[r.name]}")
            )
        else:
            seen_names[r.name] = r.row_number
        if r.parsed.normalized is not None:
            key = r.parsed.normalized.wkb_hex
            if key in seen_geoms:
                r.issues.append(
                    Issue("duplicate_geometry", "warning", f"גאומטריה זהה לשורה {seen_geoms[key]}")
                )
            else:
                seen_geoms[key] = r.row_number

    # Duplicate import detection (same file content already imported).
    if session is not None:
        prev = session.scalars(
            select(orm.ImportBatch).where(orm.ImportBatch.file_sha256 == sha)
        ).first()
        if prev is not None:
            file_issues.append(
                Issue(
                    "duplicate_import",
                    "warning",
                    f"קובץ זהה כבר יובא בעבר (אצוות {prev.id[:8]}, {prev.created_at:%Y-%m-%d %H:%M}). "
                    "אישור ייצור אזור סימולציה נוסף",
                )
            )

    # Boundary detection.
    target = normalize_name(boundary_name)
    matches = [r for r in rows if r.name == target]
    boundary: core.BoundaryResult | None = None
    boundary_row: RowResult | None = None
    if not matches:
        file_issues.append(
            Issue("boundary_not_found", "error", f'לא נמצאה שורת תיחום בשם "{target}"')
        )
    elif len(matches) > 1:
        file_issues.append(
            Issue(
                "boundary_ambiguous",
                "error",
                f'נמצאו {len(matches)} שורות בשם "{target}" (שורות '
                + ", ".join(str(m.row_number) for m in matches)
                + ")",
            )
        )
    else:
        boundary_row = matches[0]
        boundary_row.is_boundary = True
        boundary = core.normalize_boundary(boundary_row.parsed)

    # Containment of every other valid row.
    if boundary is not None and boundary.is_valid:
        for r in rows:
            if r.is_boundary or r.parsed.normalized is None or not r.parsed.is_valid:
                continue
            r.containment = core.classify_containment(boundary.polygon, r.parsed.normalized)
            if r.containment != "INSIDE":
                label = {
                    "TOUCHES_BOUNDARY": "נוגע בקו התיחום",
                    "PARTIALLY_OUTSIDE": "חורג חלקית מהתיחום",
                    "OUTSIDE": "נמצא מחוץ לתיחום",
                }[r.containment]
                r.issues.append(Issue(f"containment_{r.containment.lower()}", "warning", label))

    return PreviewResult(
        sheet=sheet_name,
        header_rows=header_rows,
        source_crs=source_crs,
        boundary_name=target,
        rows=rows,
        boundary=boundary,
        boundary_row=boundary_row,
        file_issues=file_issues,
        file_sha256=sha,
    )


def commit_import(
    session: Session,
    preview: PreviewResult,
    *,
    file_name: str,
    mapping: dict,
    coverage_buffer_m: float,
    area_name: str | None = None,
    activate: bool = True,
) -> tuple[orm.ImportBatch, orm.SimulationArea]:
    """Persist a validated preview in a single transaction."""
    if not preview.can_commit:
        raise ImportError_("cannot_commit", "לא ניתן לבצע ייבוא: תיחום אזור הסימולציה אינו תקין")
    assert preview.boundary is not None and preview.boundary.polygon is not None
    assert preview.boundary_row is not None

    poly = preview.boundary.polygon
    coverage = core.metric_buffer(poly, coverage_buffer_m)
    rp = poly.representative_point()

    summary = {
        "total_rows": len(preview.rows),
        "valid": sum(1 for r in preview.rows if r.validity == "VALID"),
        "invalid": sum(1 for r in preview.rows if r.validity == "INVALID"),
        "containment": _containment_counts(preview.rows),
        "file_issues": [i.to_dict() for i in preview.file_issues],
        "boundary_issues": [i.to_dict() for i in preview.boundary.issues],
    }

    try:
        batch = orm.ImportBatch(
            file_name=file_name,
            file_sha256=preview.file_sha256,
            worksheet=preview.sheet,
            mapping=mapping,
            source_crs=preview.source_crs,
            report=summary,
        )
        session.add(batch)
        session.flush()

        if activate:
            for a in session.scalars(select(orm.SimulationArea).where(orm.SimulationArea.is_active)):
                a.is_active = False

        br = preview.boundary_row
        area = orm.SimulationArea(
            name=area_name or br.name,
            original_wkt=br.original_wkt,
            original_geometry_type=br.parsed.geometry_type or "",
            source_crs=preview.source_crs,
            geometry_wkt=poly.wkt,
            geometry_geojson=core.to_geojson(poly),
            bbox=core.bbox(poly),
            representative_point=[rp.x, rp.y],
            area_m2=core.geodesic_area_m2(poly),
            coverage_buffer_m=coverage_buffer_m,
            coverage_wkt=coverage.wkt,
            validation_status="VALID",
            validation_messages=[i.to_dict() for i in preview.boundary.issues],
            import_batch_id=batch.id,
            is_active=activate,
        )
        session.add(area)
        session.flush()

        for r in preview.rows:
            norm = r.parsed.normalized if r.parsed.is_valid else None
            session.add(
                orm.GeoFeature(
                    role="simulation_boundary" if r.is_boundary else "reference",
                    label=r.name,
                    geometry_type=(
                        "Polygon" if r.is_boundary else (r.parsed.geometry_type or "Unknown")
                    ),
                    original_wkt=r.original_wkt,
                    source_crs=preview.source_crs,
                    geometry_wkt=(poly.wkt if r.is_boundary else (norm.wkt if norm is not None else None)),
                    geometry_geojson=(
                        core.to_geojson(poly)
                        if r.is_boundary
                        else (core.to_geojson(norm) if norm is not None else None)
                    ),
                    validity="VALID" if (r.is_boundary or norm is not None) else "INVALID",
                    validation_messages=r.all_issues(),
                    containment="INSIDE" if r.is_boundary else r.containment,
                    simulation_area_id=area.id,
                    import_batch_id=batch.id,
                    source_sheet=r.sheet,
                    source_row=r.row_number,
                    properties={"original_geometry_type": r.parsed.geometry_type},
                )
            )
        session.commit()
    except Exception:
        session.rollback()
        raise
    return batch, area


def _containment_counts(rows: list[RowResult]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for r in rows:
        if r.is_boundary:
            continue
        counts[r.containment] = counts.get(r.containment, 0) + 1
    return counts
