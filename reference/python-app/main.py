"""FastAPI application entry point (binds to 127.0.0.1 only)."""

from __future__ import annotations

import json
import logging
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app import __version__
from app.api.admin import router as admin_router
from app.api.common import ApiError
from app.api.exam_video import router as exam_video_router
from app.api.exercises import router as exercises_router
from app.api.features import router as features_router
from app.api.help import router as help_router
from app.api.instructor import router as instructor_router
from app.api.layers import router as layers_router
from app.api.routes import router
from app.config import get_settings
from app.database.migrate import upgrade_database
from app.services.datasets import registry


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload = {
            "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        for key in ("batch", "area", "features", "path", "status", "ms"):
            if hasattr(record, key):
                payload[key] = getattr(record, key)
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False)


def configure_logging() -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.INFO)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings = get_settings()
    for sub in ("database", "imports", "datasets", "elevation", "imagery", "terrain", "backups", "logs", "media"):
        (settings.resolved_data_dir / sub).mkdir(parents=True, exist_ok=True)
    upgrade_database()
    from app.database.session import get_session_factory
    from app.services.fixed_area import ensure_fixed_area

    with get_session_factory()() as session:
        ensure_fixed_area(session)
    yield
    registry.close_all_handles()


def create_app() -> FastAPI:
    app = FastAPI(
        title="Terrain Analysis Simulator API",
        version=__version__,
        description="Local-only API. All geospatial computations are performed offline.",
        lifespan=lifespan,
    )
    # Dev server (Vite) runs on a different localhost port; a UI hosted elsewhere (e.g. Vercel) is listed in
    # TA_CORS_ORIGINS.
    extra = [o.strip().rstrip("/") for o in get_settings().cors_origins.split(",") if o.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^http://(127\.0\.0\.1|localhost)(:\d+)?$",
        allow_origins=extra,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Surround-Bounds"],
    )

    log = logging.getLogger("app.http")

    @app.middleware("http")
    async def access_log(request: Request, call_next):
        start = time.perf_counter()
        response = await call_next(request)
        if not request.url.path.startswith("/api/v1/datasets/") or response.status_code >= 400:
            log.info("%s %s", request.method, request.url.path,
                     extra={"status": response.status_code, "ms": round((time.perf_counter() - start) * 1000, 1)})
        return response

    @app.exception_handler(StarletteHTTPException)
    async def http_error(_request: Request, exc: StarletteHTTPException):
        detail = exc.detail if isinstance(exc.detail, dict) else {"code": "http_error", "message": str(exc.detail)}
        detail.setdefault("details", None)
        return JSONResponse({"error": detail}, status_code=exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError):
        return JSONResponse(
            {"error": {"code": "validation_error", "message": "בקשה לא תקינה",
                       "details": json.loads(json.dumps(exc.errors(), default=str))}},
            status_code=422,
        )

    @app.exception_handler(Exception)
    async def unhandled(_request: Request, exc: Exception):
        # two requests changed the same document at once (MongoDB transaction write conflict): nothing was saved
        # by this one – a clear "try again" instead of an internal error
        labels = getattr(exc, "has_error_label", None)
        if labels and (exc.has_error_label("TransientTransactionError") or exc.has_error_label("UnknownTransactionCommitResult")):
            logging.getLogger("app").warning("write conflict: %s", exc)
            return JSONResponse({"error": {"code": "write_conflict", "message": "השינוי התנגש בשינוי מקביל ולא נשמר – נסו שוב",
                                           "details": None}}, status_code=409)
        logging.getLogger("app").exception("unhandled error")
        return JSONResponse({"error": {"code": "internal_error", "message": "שגיאה פנימית בשרת", "details": None}},
                            status_code=500)

    app.include_router(router)
    app.include_router(features_router)
    app.include_router(exercises_router)
    app.include_router(admin_router)
    app.include_router(instructor_router)
    app.include_router(layers_router)
    app.include_router(exam_video_router)
    app.include_router(help_router)

    # Packaged mode: serve the built frontend from the same local origin.
    dist = get_settings().resolved_web_dist_dir
    if dist.exists():
        @app.get("/{full_path:path}", include_in_schema=False)
        async def spa(full_path: str):
            # Unknown API paths must fail loudly, never come back as the web page (e.g. a download saved as .htm).
            if full_path == "api" or full_path.startswith("api/"):
                raise ApiError(404, "not_found", f"נתיב API לא קיים: /{full_path}")
            candidate = (dist / full_path).resolve()
            if full_path and dist in candidate.parents and candidate.is_file():
                # Vite assets carry a content hash in their name: cache forever. Everything else revalidates, so an
                # updated app is always picked up on the next load.
                hashed = full_path.startswith("assets/")
                return FileResponse(candidate, headers={
                    "Cache-Control": "public, max-age=31536000, immutable" if hashed else "no-cache"})
            return FileResponse(dist / "index.html", headers={"Cache-Control": "no-cache"})

    return app


app = create_app()


def run() -> None:
    import uvicorn

    configure_logging()
    s = get_settings()
    uvicorn.run(app, host=s.host, port=s.port, log_config=None)


if __name__ == "__main__":
    run()
