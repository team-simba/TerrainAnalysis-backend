"""Application configuration.

All settings can be overridden with environment variables prefixed ``TA_`` (e.g. ``TA_DATA_DIR``) or in a ``.env``
file: the project root's ``.env`` (development) / ``config.env`` next to the installed program or in
``%LOCALAPPDATA%/TerrainAnalysis`` (installed). Secrets (``TA_MONGO_URI``) live only there – never in git.
"""

from __future__ import annotations

import os
import sys
from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


def is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def bundle_dir() -> Path:
    """Read-only bundled resources (PyInstaller ``_MEIPASS``) or the source tree."""
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))


def _default_project_root() -> Path:
    # In a frozen (packaged) build the data folder lives next to the executable.
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parents[2]


def _env_files() -> tuple[Path, ...]:
    if is_frozen():
        local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local") / "TerrainAnalysis"
        return (Path(sys.executable).resolve().parent / "config.env", local / "config.env")
    return (Path(__file__).resolve().parents[2] / ".env",)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="TA_", env_file=_env_files(), env_file_encoding="utf-8", extra="ignore")

    project_root: Path = _default_project_root()
    data_dir: Path | None = None

    # MongoDB holds all application data (areas, objects, layers, exams, attempts, grading, settings); map rasters stay
    # files. "mongomock://" = in-memory (tests only – nothing is kept).
    mongo_uri: str = ""
    mongo_db: str = "terrain_analysis"

    # The desktop program binds 127.0.0.1 only; a server deployment (container) sets TA_HOST=0.0.0.0.
    host: str = "127.0.0.1"
    port: int = 8765
    # Browser origins allowed to call the API from another host (e.g. the UI on Vercel), comma separated.
    cors_origins: str = ""

    # Name of the Excel row that defines the simulation boundary (configurable).
    default_boundary_name: str = "תיחום גדול לדוגמא"

    # Metric buffer added around the simulation area for terrain coverage only.
    coverage_buffer_m: float = 2000.0

    # Upper bound on vertices per drawn/imported geometry (technical limit only).
    max_vertices_per_geometry: int = 200_000
    # Line points: max points per line and the max distance a point may be snapped onto its line.
    max_line_points_per_line: int = 1000
    line_point_snap_tolerance_m: float = 25.0
    # A line point further than this from its (edited) parent line is flagged.
    line_point_on_line_tolerance_m: float = 0.01
    max_upload_bytes: int = 50 * 1024 * 1024
    # Intro videos of exams (stored in <data>/media)
    max_video_bytes: int = 2 * 1024 * 1024 * 1024

    # Directory with the built frontend (served by the backend in packaged mode).
    web_dist_dir: Path | None = None

    # Seed folder with the fixed simulation area (area.json + its dataset folder), see services/fixed_area.py.
    # Tests point this at an empty folder.
    seed_dir: Path | None = None

    @property
    def resolved_data_dir(self) -> Path:
        if self.data_dir:
            return Path(self.data_dir).resolve()
        if is_frozen():
            # Installed app: program folder is read-only; user data lives in %LOCALAPPDATA%.
            base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
            return (base / "TerrainAnalysis" / "data").resolve()
        return (self.project_root / "data").resolve()

    @property
    def backups_dir(self) -> Path:
        return self.resolved_data_dir / "backups"

    @property
    def media_dir(self) -> Path:
        return self.resolved_data_dir / "media"

    @property
    def logs_dir(self) -> Path:
        return self.resolved_data_dir / "logs"

    @property
    def imports_dir(self) -> Path:
        return self.resolved_data_dir / "imports"

    @property
    def datasets_dir(self) -> Path:
        return self.resolved_data_dir / "datasets"

    @property
    def resolved_web_dist_dir(self) -> Path:
        if self.web_dist_dir:
            return Path(self.web_dist_dir).resolve()
        if is_frozen():
            return (bundle_dir() / "web").resolve()
        return (self.project_root / "apps" / "web" / "dist").resolve()


    @property
    def resolved_seed_dir(self) -> Path:
        if self.seed_dir:
            return Path(self.seed_dir).resolve()
        if is_frozen():
            return (bundle_dir() / "seed").resolve()
        return (self.project_root / "seed").resolve()


@lru_cache
def get_settings() -> Settings:
    return Settings()
