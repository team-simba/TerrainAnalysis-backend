"""Pydantic request/response contracts (documented in OpenAPI)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

Role = Literal["simulation_boundary", "reference", "student_answer", "measurement", "annotation"]


class ErrorBody(BaseModel):
    code: str
    message: str
    details: Any | None = None


class ErrorResponse(BaseModel):
    error: ErrorBody


class IssueOut(BaseModel):
    code: str
    severity: Literal["error", "warning", "info"]
    message: str


class HealthOut(BaseModel):
    status: Literal["ok"]
    version: str
    database: str
    gdal_version: str
    proj_version: str
    offline: bool = True


class DatasetOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    name: str
    source: str
    version: str
    status: Literal["DEMO", "UNVERIFIED", "VERIFIED"]
    horizontal_crs: str
    vertical_datum: str | None
    coverage_wkt: str | None
    coverage_bbox: list[float] | None = None
    resolution_m: float | None
    accuracy: dict
    license: dict
    acquisition_date: str | None
    has_elevation: bool
    has_imagery: bool
    imagery_kind: Literal["raster", "demo_hillshade", "dem_hillshade", "none"]
    # raster imagery: deepest tile level with real detail (the map does not request deeper tiles)
    imagery_max_level: int | None = None
    checksums: dict


class SimulationAreaOut(BaseModel):
    id: str
    name: str
    original_wkt: str
    original_geometry_type: str
    source_crs: str
    geometry_wkt: str
    geometry_geojson: dict
    bbox: list[float]
    representative_point: list[float]
    area_m2: float
    coverage_buffer_m: float
    coverage_bbox: list[float]
    validation_status: str
    validation_messages: list[IssueOut]
    dataset_id: str | None
    dataset_version: str | None
    is_active: bool
    is_demo: bool
    is_fixed: bool = False
    # where the map opens (lon/lat W, S, E, N) – from the fixed area's seed; None = the whole area
    home_bbox: list[float] | None = None
    created_at: datetime
    updated_at: datetime


class FeatureOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    role: str
    label: str
    geometry_type: str
    original_wkt: str | None
    source_crs: str
    geometry_wkt: str | None
    geometry_geojson: dict | None
    validity: str
    validation_messages: list[IssueOut]
    containment: str
    parent_feature_id: str | None
    simulation_area_id: str | None
    dataset_id: str | None
    import_batch_id: str | None
    source_sheet: str | None
    source_row: int | None
    properties: dict
    revision: int
    created_at: datetime
    updated_at: datetime


class FeatureRestore(BaseModel):
    original_wkt: str | None = None
    source_crs: str | None = None
    import_batch_id: str | None = None
    source_sheet: str | None = None
    source_row: int | None = None
    validation_messages: list[dict] | None = Field(
        default=None, description="For an imported row that was INVALID: restored as-is, without geometry")


class FeatureCreate(BaseModel):
    id: str | None = Field(
        default=None, pattern=r"^[0-9a-f]{32}$",
        description="Optional client-supplied stable id (used to restore a deleted feature on redo/undo)",
    )
    role: Role
    label: str = Field(min_length=1, max_length=512)
    wkt: str = Field(description="WKT in source_crs (x=lon, y=lat for EPSG:4326)")
    source_crs: str = "EPSG:4326"
    simulation_area_id: str | None = None
    parent_feature_id: str | None = None
    properties: dict = Field(default_factory=dict)
    snap_to_parent: bool = Field(
        default=False, description="For a POINT with a LineString parent: snap onto the parent line (line point)")
    snap_tolerance_m: float | None = Field(
        default=None, gt=0, le=1000, description="Max distance from the line for snapping (default: server setting)")
    restore: FeatureRestore | None = Field(
        default=None, description="Undo of a delete: import provenance / original text to put back (requires id)")


class FeaturePatch(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=512)
    wkt: str | None = None
    source_crs: str | None = None
    properties: dict | None = None
    expected_revision: int | None = Field(default=None, description="Optimistic concurrency check")
    snap_tolerance_m: float | None = Field(default=None, gt=0, le=1000, description="Line points: re-snap tolerance")


class ContainmentOut(BaseModel):
    feature_id: str
    label: str
    containment: str
    changed: bool


# --- imports -----------------------------------------------------------------

class UploadOut(BaseModel):
    token: str
    file_name: str
    file_sha256: str
    sheets: list[dict]


class ImportOptions(BaseModel):
    token: str = Field(pattern=r"^[0-9a-f]{32}$")
    sheet: str | None = None
    name_column: str = Field(default="B", pattern=r"^[A-Za-z]{1,3}$")
    geometry_column: str = Field(default="C", pattern=r"^[A-Za-z]{1,3}$")
    header_rows: int | None = Field(default=None, ge=0, le=1000)
    source_crs: str = Field(description="Must be confirmed by the user, e.g. EPSG:4326")
    crs_confirmed: bool = Field(default=False, description="User explicitly confirmed the CRS")
    boundary_name: str | None = None


class ImportCommit(ImportOptions):
    area_name: str | None = None
    coverage_buffer_m: float | None = Field(default=None, ge=0, le=50_000)
    activate: bool = True


class PreviewRowOut(BaseModel):
    sheet: str
    row_number: int
    name: str
    original_wkt: str
    geometry_type: str | None
    vertex_count: int | None
    validity: str
    is_boundary: bool
    containment: str
    issues: list[IssueOut]
    geometry_geojson: dict | None


class PreviewOut(BaseModel):
    sheet: str
    header_rows: int
    source_crs: str
    boundary_name: str
    can_commit: bool
    file_issues: list[IssueOut]
    boundary_issues: list[IssueOut]
    boundary_geojson: dict | None
    boundary_converted_from_linestring: bool
    summary: dict
    rows: list[PreviewRowOut]


class CommitOut(BaseModel):
    import_batch_id: str
    simulation_area: SimulationAreaOut
    feature_count: int
    dataset_assigned: str | None


# --- geo / measurement --------------------------------------------------------

class LonLat(BaseModel):
    lon: float
    lat: float


class TransformIn(BaseModel):
    source_crs: str
    target_crs: str
    coordinates: list[tuple[float, float]] = Field(min_length=1, max_length=100_000)


class TransformOut(BaseModel):
    source_crs: str
    target_crs: str
    coordinates: list[tuple[float, float]]
    method: str = "pyproj_always_xy"


class MeasureBase(BaseModel):
    simulation_area_id: str | None = Field(default=None, description="Defaults to the active area")


class DistanceIn(MeasureBase):
    points: list[LonLat] = Field(min_length=2, max_length=10_000)
    mode: Literal["horizontal", "straight_3d", "surface"] = "horizontal"


class ElevationIn(MeasureBase):
    point: LonLat


class SlopeIn(MeasureBase):
    a: LonLat
    b: LonLat


class MeasurementOut(BaseModel):
    value: float | None
    unit: str
    method: str
    dataset_id: str | None
    dataset_version: str | None
    quality_status: str
    crs_context: dict
    uncertainty: dict | None
    details: dict
    warnings: list[str]
