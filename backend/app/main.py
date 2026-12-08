"""FastAPI application factory and ASGI entry point."""
from app.api.routes.clash_resolution import (
    router as clash_resolution_router,
)

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.routes.allocation_imports import router as allocation_imports_router
from app.api.routes.catalog import router as catalog_router
from app.api.routes.clash_detection import (
    router as clash_detection_router,
)
from app.api.routes.generation import router as generation_router
from app.api.routes.health import router as health_router
from app.api.routes.history import router as history_router
from app.core.config import Settings, get_settings
from app.core.exceptions import (
    DatabaseConnectionError,
    register_exception_handlers,
)
from app.core.logging import configure_logging
from app.core.middleware import AllocationUploadSizeLimitMiddleware
from app.database.connection import DatabaseManager
from app.services.generation.orchestrator import GenerationOrchestrator
from app.services.generation.off_day_adjustment import OffDayAdjustmentService
from app.services.generation.alternative_persistence import (
    GenerationAlternativeService,
)
from app.services.allocation_import.confirmation import (
    AllocationConfirmationService,
)
from app.services.allocation_import.service import AllocationImportService
from app.services.clash_detection.session import (
    ClashDetectionSessionService,
)
from app.services.clash_resolution.service import (
    ClashResolutionService,
)
from app.services.history import TimetableHistoryService

logger = logging.getLogger(__name__)


def _mount_frontend(application: FastAPI, api_prefix: str) -> None:
    """Serve the built React app (frontend/dist) from the same origin as the API.

    Does nothing when the frontend has not been built, so API-only use and the
    test-suite are unaffected.
    """
    from pathlib import Path

    from fastapi.responses import FileResponse
    from fastapi.staticfiles import StaticFiles

    dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    index = dist / "index.html"
    if not index.is_file():
        return
    if (dist / "assets").is_dir():
        application.mount(
            "/assets", StaticFiles(directory=dist / "assets"), name="frontend-assets"
        )

    @application.get("/{full_path:path}", include_in_schema=False)
    async def frontend(full_path: str) -> FileResponse:
        from fastapi import HTTPException

        if full_path.startswith(api_prefix.lstrip("/")):
            raise HTTPException(status_code=404, detail="Not Found")
        candidate = (dist / full_path).resolve()
        if full_path and candidate.is_file() and dist.resolve() in candidate.parents:
            return FileResponse(candidate)
        return FileResponse(index)


def create_app(
    settings: Settings | None = None,
    database_manager: DatabaseManager | None = None,
    generation_orchestrator: GenerationOrchestrator | None = None,
) -> FastAPI:
    """Create the application, allowing settings and database injection in tests."""
    app_settings = settings or get_settings()
    configure_logging(app_settings.log_level)
    db_manager = database_manager or DatabaseManager(app_settings)
    orchestrator = generation_orchestrator

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        try:
            try:
                await db_manager.connect()
            except DatabaseConnectionError as exc:
                logger.warning("MongoDB is unavailable during startup: %s", exc)
            yield
        finally:
            try:
                if orchestrator is not None:
                    await orchestrator.close()
            finally:
                await db_manager.close()

    application = FastAPI(
        title=app_settings.app_name,
        version=app_settings.app_version,
        debug=app_settings.debug,
        lifespan=lifespan,
    )
    application.state.settings = app_settings
    application.state.database_manager = db_manager
    application.state.clash_detection_service = (
    ClashDetectionSessionService(db_manager)
)
    application.state.clash_resolution_service = (
    ClashResolutionService(db_manager)
)
    application.state.timetable_history_service = TimetableHistoryService(db_manager)
    application.state.allocation_import_service = AllocationImportService(
        db_manager,
        app_settings.allocation_upload_storage_directory,
        app_settings.allocation_upload_max_bytes,
    )
    application.state.allocation_confirmation_service = (
        AllocationConfirmationService(db_manager)
    )

    application.add_middleware(
        CORSMiddleware,
        allow_origins=app_settings.cors_origins,
        allow_credentials="*" not in app_settings.cors_origins,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    application.add_middleware(
        AllocationUploadSizeLimitMiddleware,
        upload_path=(
            app_settings.api_v1_prefix.rstrip("/")
            + "/allocation-imports"
        ),
        max_file_bytes=app_settings.allocation_upload_max_bytes,
        max_file_count=2,
    )
    application.include_router(
        health_router, prefix=app_settings.api_v1_prefix.rstrip("/")
    )
    application.include_router(
        catalog_router,
        prefix=app_settings.api_v1_prefix.rstrip("/"),
    )
    application.include_router(
        generation_router,
        prefix=app_settings.api_v1_prefix.rstrip("/"),
    )
    application.include_router(
    clash_detection_router,
    prefix=app_settings.api_v1_prefix.rstrip("/"),
)
    application.include_router(
    clash_resolution_router,
    prefix=app_settings.api_v1_prefix.rstrip("/"),
)
    application.include_router(
        history_router,
        prefix=app_settings.api_v1_prefix.rstrip("/"),
    )
    application.include_router(
        allocation_imports_router,
        prefix=app_settings.api_v1_prefix.rstrip("/"),
    )
    register_exception_handlers(application)
    if orchestrator is None:
        orchestrator = GenerationOrchestrator(db_manager)
    application.state.generation_orchestrator = orchestrator
    application.state.off_day_adjustment_service = OffDayAdjustmentService(
        db_manager,
        orchestrator,
    )
    alt_service = GenerationAlternativeService(db_manager)
    application.state.generation_alt_service = alt_service
    application.state.alt_service = alt_service
    _mount_frontend(application, app_settings.api_v1_prefix.rstrip("/"))
    return application


app = create_app()
