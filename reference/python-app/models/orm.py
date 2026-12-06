"""SQLAlchemy ORM entities.

Geometry storage convention:
* ``original_wkt``   – exactly as received (never modified)
* ``source_crs``     – CRS the original WKT is expressed in (e.g. ``EPSG:4326``)
* ``geometry_wkt`` / ``geometry_geojson`` – normalized geometry in EPSG:4326
  (lon, lat order), used for display, containment and measurement.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import JSON, Boolean, Float, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def new_id() -> str:
    return uuid.uuid4().hex


def utcnow() -> datetime:
    return datetime.now(UTC)


class Base(DeclarativeBase):
    pass


class Dataset(Base):
    __tablename__ = "datasets"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(255))
    source: Mapped[str] = mapped_column(Text, default="")
    version: Mapped[str] = mapped_column(String(64), default="1")
    # DEMO | UNVERIFIED | VERIFIED
    status: Mapped[str] = mapped_column(String(16))
    horizontal_crs: Mapped[str] = mapped_column(String(64))
    vertical_datum: Mapped[str | None] = mapped_column(String(128), nullable=True)
    coverage_wkt: Mapped[str | None] = mapped_column(Text, nullable=True)
    resolution_m: Mapped[float | None] = mapped_column(Float, nullable=True)
    accuracy: Mapped[dict] = mapped_column(JSON, default=dict)
    license: Mapped[dict] = mapped_column(JSON, default=dict)
    acquisition_date: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # Paths are stored relative to the datasets directory.
    elevation_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    imagery_path: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Display layer derived from the DEM when no orthophoto exists: None | "hillshade"
    derived_imagery: Mapped[str | None] = mapped_column(String(32), nullable=True)
    checksums: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)


class ImportBatch(Base):
    __tablename__ = "import_batches"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    file_name: Mapped[str] = mapped_column(String(512))
    file_sha256: Mapped[str] = mapped_column(String(64), index=True)
    worksheet: Mapped[str] = mapped_column(String(255))
    mapping: Mapped[dict] = mapped_column(JSON, default=dict)
    source_crs: Mapped[str] = mapped_column(String(64))
    report: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)


class SimulationArea(Base):
    __tablename__ = "simulation_areas"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(255))
    original_wkt: Mapped[str] = mapped_column(Text)
    original_geometry_type: Mapped[str] = mapped_column(String(32))
    source_crs: Mapped[str] = mapped_column(String(64))
    geometry_wkt: Mapped[str] = mapped_column(Text)
    geometry_geojson: Mapped[dict] = mapped_column(JSON)
    bbox: Mapped[list] = mapped_column(JSON)  # [minLon, minLat, maxLon, maxLat]
    representative_point: Mapped[list] = mapped_column(JSON)  # [lon, lat]
    area_m2: Mapped[float] = mapped_column(Float)
    coverage_buffer_m: Mapped[float] = mapped_column(Float)
    coverage_wkt: Mapped[str] = mapped_column(Text)
    # VALID | INVALID
    validation_status: Mapped[str] = mapped_column(String(16))
    validation_messages: Mapped[list] = mapped_column(JSON, default=list)
    dataset_id: Mapped[str | None] = mapped_column(ForeignKey("datasets.id"), nullable=True)
    dataset_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    import_batch_id: Mapped[str | None] = mapped_column(
        ForeignKey("import_batches.id"), nullable=True
    )
    is_active: Mapped[bool] = mapped_column(default=False)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)

    dataset: Mapped[Dataset | None] = relationship()


class GeoFeature(Base):
    __tablename__ = "geo_features"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    # simulation_boundary | reference | student_answer | measurement | annotation
    role: Mapped[str] = mapped_column(String(32), index=True)
    label: Mapped[str] = mapped_column(String(512))
    geometry_type: Mapped[str] = mapped_column(String(32))
    original_wkt: Mapped[str | None] = mapped_column(Text, nullable=True)
    source_crs: Mapped[str] = mapped_column(String(64))
    geometry_wkt: Mapped[str | None] = mapped_column(Text, nullable=True)
    geometry_geojson: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # VALID | INVALID (invalid rows are preserved, never silently dropped)
    validity: Mapped[str] = mapped_column(String(16))
    validation_messages: Mapped[list] = mapped_column(JSON, default=list)
    # INSIDE | TOUCHES_BOUNDARY | PARTIALLY_OUTSIDE | OUTSIDE | UNKNOWN
    containment: Mapped[str] = mapped_column(String(32), default="UNKNOWN")
    parent_feature_id: Mapped[str | None] = mapped_column(
        ForeignKey("geo_features.id"), nullable=True
    )
    simulation_area_id: Mapped[str | None] = mapped_column(
        ForeignKey("simulation_areas.id", ondelete="CASCADE"), nullable=True, index=True
    )
    dataset_id: Mapped[str | None] = mapped_column(ForeignKey("datasets.id"), nullable=True)
    import_batch_id: Mapped[str | None] = mapped_column(
        ForeignKey("import_batches.id"), nullable=True
    )
    source_sheet: Mapped[str | None] = mapped_column(String(255), nullable=True)
    source_row: Mapped[int | None] = mapped_column(Integer, nullable=True)
    properties: Mapped[dict] = mapped_column(JSON, default=dict)
    # device that drew it (personal objects only, api/common.is_personal); None = shared
    owner_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)


class Layer(Base):
    """Named group of objects in an area (shown / hidden together). Membership: GeoFeature.properties["layer_id"]."""

    __tablename__ = "layers"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    simulation_area_id: Mapped[str] = mapped_column(
        ForeignKey("simulation_areas.id", ondelete="CASCADE"), index=True
    )
    name: Mapped[str] = mapped_column(String(255))
    position: Mapped[int] = mapped_column(Integer, default=0)
    # How the layer's objects are drawn: {color, fill, opacity, line, width} (api/layers.py LayerStyle)
    style: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # device id (a user's own layers) or "shared" (instructor layers for exam material)
    owner_id: Mapped[str | None] = mapped_column(String(64), nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)


# --- exercises (M7) ----------------------------------------------------------------


class Exercise(Base):
    """Logical exercise. Content lives in immutable ExerciseVersion rows."""

    __tablename__ = "exercises"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    name: Mapped[str] = mapped_column(String(255))
    description: Mapped[str] = mapped_column(Text, default="")
    simulation_area_id: Mapped[str] = mapped_column(ForeignKey("simulation_areas.id"), index=True)
    dataset_id: Mapped[str | None] = mapped_column(ForeignKey("datasets.id"), nullable=True)
    # DRAFT | PUBLISHED | ARCHIVED
    status: Mapped[str] = mapped_column(String(16), default="PUBLISHED")
    current_version: Mapped[int] = mapped_column(Integer, default=1)
    # When trainees see score + correct answers: "immediate" (on submission) | "after_release" (instructor releases)
    results_policy: Mapped[str] = mapped_column(String(16), default="immediate", server_default="immediate")
    results_released_at: Mapped[datetime | None] = mapped_column(nullable=True)
    # Optional video shown to trainees at the start of the exam: {file, name, content_type, size}
    # (file lives in <data>/media; added by the instructor)
    intro_video: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    # Locked exam: trainees need this password to start or resume it (salted hash, admin_auth.hash_secret, plus the
    # password itself under "plain" so the instructor can look it up – shown to the instructor only); None = open
    access_password: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)


class ExerciseVersion(Base):
    """Immutable snapshot of an exercise (questions, reference features, camera, grading config)."""

    __tablename__ = "exercise_versions"
    __table_args__ = (UniqueConstraint("exercise_id", "version", name="uq_exercise_version"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    exercise_id: Mapped[str] = mapped_column(ForeignKey("exercises.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    name: Mapped[str] = mapped_column(String(255))
    description: Mapped[str] = mapped_column(Text, default="")
    dataset_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    dataset_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    reference_feature_ids: Mapped[list] = mapped_column(JSON, default=list)
    initial_camera: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    grading: Mapped[dict] = mapped_column(JSON, default=dict)
    # trainees may use the measuring tool during this version of the exam (None in older versions = allowed)
    allow_measure: Mapped[bool | None] = mapped_column(Boolean, nullable=True, default=True)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)


class Question(Base):
    """A question inside one exercise version. ``question_key`` is stable across versions."""

    __tablename__ = "questions"
    __table_args__ = (UniqueConstraint("exercise_version_id", "question_key", name="uq_question_key"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    exercise_version_id: Mapped[str] = mapped_column(ForeignKey("exercise_versions.id"), index=True)
    question_key: Mapped[str] = mapped_column(String(64))
    position: Mapped[int] = mapped_column(Integer)
    type: Mapped[str] = mapped_column(String(32))
    title: Mapped[str] = mapped_column(String(512))
    prompt: Mapped[str] = mapped_column(Text)
    instructions: Mapped[str] = mapped_column(Text, default="")
    config: Mapped[dict] = mapped_column(JSON, default=dict)
    grading: Mapped[dict] = mapped_column(JSON, default=dict)
    points: Mapped[float] = mapped_column(Float, default=1.0)


class Attempt(Base):
    __tablename__ = "attempts"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    exercise_id: Mapped[str] = mapped_column(ForeignKey("exercises.id"), index=True)
    exercise_version_id: Mapped[str] = mapped_column(ForeignKey("exercise_versions.id"), index=True)
    participant_name: Mapped[str] = mapped_column(String(255))
    participant_number: Mapped[str] = mapped_column(String(64), default="", server_default="")
    # IN_PROGRESS | SUBMITTED
    status: Mapped[str] = mapped_column(String(16), default="IN_PROGRESS")
    started_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)
    submitted_at: Mapped[datetime | None] = mapped_column(nullable=True)


class Answer(Base):
    __tablename__ = "answers"
    __table_args__ = (UniqueConstraint("attempt_id", "question_id", name="uq_answer_question"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    attempt_id: Mapped[str] = mapped_column(ForeignKey("attempts.id", ondelete="CASCADE"), index=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id"))
    # DRAFT | CONFIRMED
    status: Mapped[str] = mapped_column(String(16), default="DRAFT")
    value: Mapped[dict] = mapped_column(JSON, default=dict)
    feature_ids: Mapped[list] = mapped_column(JSON, default=list)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)


# --- grading (M8) -----------------------------------------------------------------


class AttemptGrading(Base):
    """Immutable grading snapshot + totals of a submitted attempt."""

    __tablename__ = "attempt_gradings"

    attempt_id: Mapped[str] = mapped_column(ForeignKey("attempts.id", ondelete="CASCADE"), primary_key=True)
    engine_version: Mapped[str] = mapped_column(String(32))
    snapshot: Mapped[dict] = mapped_column(JSON)
    score: Mapped[float] = mapped_column(Float)
    max_score: Mapped[float] = mapped_column(Float)
    # COMPLETE | PENDING_REVIEW
    status: Mapped[str] = mapped_column(String(16))
    graded_at: Mapped[datetime] = mapped_column(default=utcnow)


class AnswerResult(Base):
    __tablename__ = "answer_results"
    __table_args__ = (UniqueConstraint("attempt_id", "question_id", name="uq_result_question"),)

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=new_id)
    attempt_id: Mapped[str] = mapped_column(ForeignKey("attempts.id", ondelete="CASCADE"), index=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id"))
    # automatic result (never modified after submission)
    auto: Mapped[dict] = mapped_column(JSON)
    # effective result: auto, or overridden by a manual review
    status: Mapped[str] = mapped_column(String(16))
    score: Mapped[float] = mapped_column(Float)
    max_score: Mapped[float] = mapped_column(Float)
    review: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)


class AppSetting(Base):
    """Small key/value store for local application settings (e.g. the admin password hash)."""

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict] = mapped_column(JSON)
    updated_at: Mapped[datetime] = mapped_column(default=utcnow, onupdate=utcnow)
