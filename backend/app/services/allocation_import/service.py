"""Application workflows for allocation uploads and editable draft revisions."""

import logging
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from beanie import PydanticObjectId
from beanie.exceptions import CollectionWasNotInitialized
from fastapi import UploadFile
from pydantic import ValidationError
from pymongo.errors import DuplicateKeyError, OperationFailure, PyMongoError

from app.core.exceptions import (
    AllocationImportServiceError,
    DatabaseConnectionError,
)
from app.models.imports import (
    AllocationDraftRevision,
    AllocationDraftRevisionStatus,
    AllocationDraftRow,
    AllocationIssueSeverity,
    AllocationRoomAssignmentSource,
    AllocationRoomRequirements,
    AllocationValidationIssue,
    ImportStatus,
    TimetableImport,
    compute_allocation_draft_content_sha256,
)
from app.models.catalog import Room
from app.schemas.allocation_import import (
    AllocationDraftMutationResponse,
    AllocationDraftPreviewResponse,
    AllocationDraftRowCreateRequest,
    AllocationDraftRowFields,
    AllocationDraftRowPatchRequest,
    AllocationDraftRowResponse,
    AllocationImportResponse,
    AllocationImportSummaryResponse,
    AllocationSemesterSummary,
)
from app.services.allocation_import.parser import (
    PARSER_VERSION,
    AllocationFileRole,
    AllocationWorkbookParser,
    ParsedHallAllocationRow,
    ParsedAllocationRow,
)
from app.services.allocation_import.matching import (
    AllocationMatchIssue,
    AllocationMatchRecord,
    AllocationRecordRole,
    match_allocation_records,
)
from app.services.allocation_import.storage import (
    AllocationFileStorage,
    StoredAllocationFile,
)
from app.services.references import (
    InvalidDocumentRelationshipError,
    MissingDocumentReferenceError,
    validate_document_references,
)

logger = logging.getLogger(__name__)
_MAX_PREVIEW_OFFSET = 100_000
_SUBJECT_IDENTITY_FIELDS = {
    "course_id",
    "course_offering_id",
    "course_code",
    "course_name",
}
_HALL_MATCH_ISSUE_CODES = {
    "subject_name_fallback",
    "ambiguous_course_code_match",
    "ambiguous_subject_name_match",
    "missing_match_identifier",
    "hall_unmatched",
    "hall_room_unresolved",
    "hall_rematch_unavailable",
}


@dataclass(frozen=True)
class _HallRowRefresh:
    room_label: str | None
    specific_room_id: PydanticObjectId | None
    room_assignment_source: AllocationRoomAssignmentSource | None
    validation_issues: tuple[AllocationValidationIssue, ...]


class AllocationImportService:
    def __init__(
        self,
        database_manager: Any,
        storage_directory: Path,
        max_upload_bytes: int,
        *,
        parser: AllocationWorkbookParser | None = None,
        storage: AllocationFileStorage | None = None,
    ) -> None:
        self.database_manager = database_manager
        self.parser = parser or AllocationWorkbookParser()
        self.storage = storage or AllocationFileStorage(
            storage_directory, max_upload_bytes
        )

    async def upload(
        self,
        upload: UploadFile,
        *,
        department_id: PydanticObjectId,
        academic_term_id: PydanticObjectId,
        hall_upload: UploadFile | None = None,
    ) -> AllocationImportResponse:
        stored: StoredAllocationFile | None = None
        stored_hall: StoredAllocationFile | None = None
        persisted = False
        try:
            stored = await self.storage.store(upload)
            parsed = self.parser.parse(
                self.storage.resolve(stored.storage_key),
                stored.format,
                department_id=department_id,
                academic_term_id=academic_term_id,
                content_sha256=stored.sha256,
                role=AllocationFileRole.DEPARTMENT,
            )
            hall_parsed = None
            if hall_upload is not None:
                stored_hall = await self.storage.store(hall_upload)
                hall_parsed = self.parser.parse(
                    self.storage.resolve(stored_hall.storage_key),
                    stored_hall.format,
                    department_id=department_id,
                    academic_term_id=academic_term_id,
                    content_sha256=stored_hall.sha256,
                    role=AllocationFileRole.HALL,
                )
                parsed_rows, match_warnings = await self._apply_hall_matches(
                    parsed.rows,
                    hall_parsed.hall_rows,
                )
            else:
                parsed_rows = list(parsed.rows)
                match_warnings = []

            parser_warnings = list(parsed.parser_warnings)
            if hall_parsed is not None:
                parser_warnings.extend(
                    f"Hall file: {warning}"
                    for warning in hall_parsed.parser_warnings
                )
                parser_warnings.extend(match_warnings)
            import_id = PydanticObjectId()
            import_document = TimetableImport(
                id=import_id,
                status=ImportStatus.VALIDATED,
                source_format=stored.format,
                content_sha256=stored.sha256,
                original_filename=stored.original_filename,
                storage_uri=stored.storage_key,
                file_size_bytes=stored.size_bytes,
                hall_source_format=stored_hall.format if stored_hall else None,
                hall_content_sha256=stored_hall.sha256 if stored_hall else None,
                hall_original_filename=(
                    stored_hall.original_filename if stored_hall else None
                ),
                hall_storage_uri=(
                    stored_hall.storage_key if stored_hall else None
                ),
                hall_file_size_bytes=(
                    stored_hall.size_bytes if stored_hall else None
                ),
                department_id=department_id,
                academic_term_id=academic_term_id,
                parser_version=PARSER_VERSION,
                row_counts={
                    "rows": len(parsed_rows),
                    "sheets": parsed.sheet_count
                    + (hall_parsed.sheet_count if hall_parsed else 0),
                    "hall_rows": len(hall_parsed.hall_rows) if hall_parsed else 0,
                    "warnings": sum(
                        len(row.validation_issues) for row in parsed_rows
                    )
                    + len(parser_warnings),
                },
                parser_warnings=tuple(parser_warnings[:50]),
            )
            revision_id = PydanticObjectId()
            draft_rows = [
                self._build_draft_row(
                    parsed_row,
                    import_id=import_id,
                    revision_id=revision_id,
                )
                for parsed_row in parsed_rows
            ]
            revision = self._build_revision(
                import_id=import_id,
                revision_id=revision_id,
                revision_number=1,
                rows=draft_rows,
            )
            await self._persist_upload(
                import_document,
                revision,
                draft_rows,
            )
            persisted = True
            return self._import_response(
                import_document,
                current_revision=revision.revision,
            )
        except DuplicateKeyError as exc:
            raise AllocationImportServiceError(
                409,
                "The allocation import conflicted with an existing record.",
            ) from exc
        except (MissingDocumentReferenceError, InvalidDocumentRelationshipError) as exc:
            raise AllocationImportServiceError(
                422,
                "The selected department or academic term is invalid.",
            ) from exc
        except (
            DatabaseConnectionError,
            PyMongoError,
            CollectionWasNotInitialized,
            NotImplementedError,
        ) as exc:
            logger.error(
                "Allocation import persistence failed (%s)",
                type(exc).__name__,
            )
            raise AllocationImportServiceError(
                503,
                "The allocation import could not be saved.",
            ) from exc
        except ValidationError as exc:
            raise AllocationImportServiceError(
                422,
                "Parsed allocation data failed validation.",
            ) from exc
        finally:
            if stored is not None and not persisted:
                self.storage.delete(stored.storage_key)
            if stored_hall is not None and not persisted:
                self.storage.delete(stored_hall.storage_key)

    async def get_import(
        self, import_id: PydanticObjectId
    ) -> AllocationImportResponse:
        import_document = await self._get_import(import_id)
        revision = await self._latest_revision(import_id)
        return self._import_response(
            import_document,
            current_revision=revision.revision if revision else None,
        )

    async def get_preview(
        self,
        import_id: PydanticObjectId,
        *,
        page: int,
        page_size: int,
    ) -> AllocationDraftPreviewResponse:
        if (page - 1) * page_size > _MAX_PREVIEW_OFFSET:
            raise AllocationImportServiceError(
                422,
                "Requested preview page exceeds the maximum offset.",
            )
        revision = await self._require_latest_revision(import_id)
        collection = AllocationDraftRow.get_pymongo_collection()
        query = {
            "import_id": import_id,
            "draft_revision_id": revision.id,
        }
        try:
            actual_count = await collection.count_documents(query)
            if actual_count != revision.row_count:
                raise AllocationImportServiceError(
                    503,
                    "The current draft revision is incomplete.",
                )
            cursor = (
                collection.find(query)
                .sort([("source_row", 1), ("row_id", 1)])
                .skip((page - 1) * page_size)
                .limit(page_size)
            )
            documents = await cursor.to_list(length=page_size)
            rows = [AllocationDraftRow(**item) for item in documents]
        except AllocationImportServiceError:
            raise
        except (PyMongoError, CollectionWasNotInitialized) as exc:
            logger.error("Allocation preview read failed (%s)", type(exc).__name__)
            raise AllocationImportServiceError(
                503,
                "The allocation preview could not be loaded.",
            ) from exc
        return AllocationDraftPreviewResponse(
            import_id=import_id,
            current_revision=revision.revision,
            items=[AllocationDraftRowResponse.model_validate(row) for row in rows],
            total=actual_count,
            page=page,
            page_size=page_size,
        )

    async def get_summary(
        self, import_id: PydanticObjectId
    ) -> AllocationImportSummaryResponse:
        revision = await self._require_latest_revision(import_id)
        rows = await self._load_rows(import_id, revision.id)
        if len(rows) != revision.row_count:
            raise AllocationImportServiceError(
                503,
                "The current draft revision is incomplete.",
            )
        counts: dict[int, Counter[str]] = defaultdict(Counter)
        without_semester = 0
        warning_count = 0
        for row in rows:
            if row.semester_number is None:
                without_semester += 1
            else:
                component = (
                    row.component_type.value
                    if row.component_type is not None
                    else "unspecified"
                )
                counts[row.semester_number][component] += 1
            warning_count += sum(
                issue.severity in (
                    AllocationIssueSeverity.WARNING,
                    AllocationIssueSeverity.ERROR,
                )
                for issue in row.validation_issues
            )
        import_document = await self._get_import(import_id)
        warning_count += len(import_document.parser_warnings)
        return AllocationImportSummaryResponse(
            import_id=import_id,
            current_revision=revision.revision,
            row_count=len(rows),
            warning_count=warning_count,
            semesters=[
                AllocationSemesterSummary(
                    semester_number=semester,
                    row_count=sum(component_counts.values()),
                    component_counts=dict(component_counts),
                )
                for semester, component_counts in sorted(counts.items())
            ],
            rows_without_semester=without_semester,
        )

    async def add_row(
        self,
        import_id: PydanticObjectId,
        request: AllocationDraftRowCreateRequest,
    ) -> AllocationDraftMutationResponse:
        fields = self._normalize_editable_values(
            request.row.model_dump(exclude_unset=True)
        )

        def mutate(
            current_rows: list[AllocationDraftRow],
            import_document: TimetableImport,
            revision_id: PydanticObjectId,
        ) -> tuple[list[AllocationDraftRow], UUID]:
            row = AllocationDraftRow(
                import_id=import_id,
                draft_revision_id=revision_id,
                department_id=import_document.department_id,
                academic_term_id=import_document.academic_term_id,
                row_id=uuid4(),
                source_record_id=uuid4(),
                **fields,
            )
            row.validation_issues = self._remaining_issues(row, fields)
            current_rows.append(row)
            return current_rows, row.row_id

        return await self._mutate_revision(
            import_id,
            request.expected_revision,
            mutate,
            new_or_changed_row=lambda rows, row_id: next(
                row for row in rows if row.row_id == row_id
            ),
        )

    async def update_row(
        self,
        import_id: PydanticObjectId,
        row_id: UUID,
        request: AllocationDraftRowPatchRequest,
    ) -> AllocationDraftMutationResponse:
        changes = request.changes.model_dump(exclude_unset=True)
        changes = self._normalize_editable_values(changes)
        hall_refresh: _HallRowRefresh | None = None
        invalidate_hall_room_label_edit = False

        if _SUBJECT_IDENTITY_FIELDS.intersection(changes) or "room_label" in changes:
            import_document = await self._get_import(import_id)
            current_revision = await self._latest_revision(import_id)
            if (
                current_revision is not None
                and current_revision.revision == request.expected_revision
            ):
                current_rows = await self._load_rows(
                    import_id,
                    current_revision.id,
                )
                existing_row = next(
                    (row for row in current_rows if row.row_id == row_id),
                    None,
                )
                identity_changed = existing_row is not None and any(
                    getattr(existing_row, field_name) != value
                    for field_name, value in changes.items()
                    if field_name in _SUBJECT_IDENTITY_FIELDS
                )
                if identity_changed:
                    try:
                        legacy_manual_assignment = False
                        if (
                            existing_row.room_assignment_source is None
                            and existing_row.specific_room_id is not None
                        ):
                            legacy_manual_assignment = (
                                await self._has_legacy_manual_room_evidence(
                                    import_id,
                                    existing_row,
                                )
                            )
                        hall_refresh = await self._refresh_hall_match(
                            import_document,
                            existing_row,
                            changes,
                            legacy_manual_assignment=legacy_manual_assignment,
                        )
                    except (
                        DatabaseConnectionError,
                        PyMongoError,
                        CollectionWasNotInitialized,
                    ) as exc:
                        logger.error(
                            "Hall matching refresh failed (%s)",
                            type(exc).__name__,
                        )
                        raise AllocationImportServiceError(
                            503,
                            "The Hall room assignment could not be refreshed.",
                        ) from exc
                elif (
                    "room_label" in changes
                    and existing_row is not None
                    and existing_row.specific_room_id is not None
                ):
                    if (
                        existing_row.room_assignment_source
                        == AllocationRoomAssignmentSource.HALL
                    ):
                        invalidate_hall_room_label_edit = True
                    elif (
                        existing_row.room_assignment_source is None
                        and any(
                            self._is_hall_match_issue(issue)
                            or issue.code.startswith("hall_matched_by_")
                            for issue in existing_row.validation_issues
                        )
                    ):
                        try:
                            invalidate_hall_room_label_edit = not (
                                await self._has_legacy_manual_room_evidence(
                                    import_id,
                                    existing_row,
                                )
                            )
                        except (
                            DatabaseConnectionError,
                            PyMongoError,
                            CollectionWasNotInitialized,
                        ) as exc:
                            logger.error(
                                "Hall room provenance check failed (%s)",
                                type(exc).__name__,
                            )
                            raise AllocationImportServiceError(
                                503,
                                "The Hall room assignment could not be verified.",
                            ) from exc

        def mutate(
            current_rows: list[AllocationDraftRow],
            _: TimetableImport,
            revision_id: PydanticObjectId,
        ) -> tuple[list[AllocationDraftRow], UUID]:
            existing = next(
                (row for row in current_rows if row.row_id == row_id),
                None,
            )
            if existing is None:
                raise AllocationImportServiceError(
                    404,
                    "Draft row not found in the current revision.",
                )
            revised = existing.copy_to_revision(
                draft_revision_id=revision_id,
                updates=changes,
            )
            revised.validation_issues = self._remaining_issues(
                revised, changes
            )
            if hall_refresh is not None:
                revised.room_label = hall_refresh.room_label
                revised.specific_room_id = hall_refresh.specific_room_id
                revised.room_assignment_source = (
                    hall_refresh.room_assignment_source
                )
                preserved_issues = tuple(
                    issue
                    for issue in revised.validation_issues
                    if not self._is_hall_match_issue(issue)
                )
                revised.validation_issues = (
                    *preserved_issues,
                    *hall_refresh.validation_issues,
                )
            elif (
                invalidate_hall_room_label_edit
                and "specific_room_id" not in changes
            ):
                revised.specific_room_id = None
                revised.room_assignment_source = None
                revised.validation_issues = tuple(
                    issue
                    for issue in revised.validation_issues
                    if issue.code != "hall_room_unresolved"
                ) + (
                    AllocationValidationIssue(
                        code="hall_room_unresolved",
                        severity=AllocationIssueSeverity.ERROR,
                        message=(
                            "The Hall label was edited. Assign a canonical room "
                            "manually before confirmation."
                        ),
                        field_path="specific_room_id",
                    ),
                )
            elif "specific_room_id" in changes:
                revised.room_assignment_source = (
                    AllocationRoomAssignmentSource.MANUAL
                    if revised.specific_room_id is not None
                    else None
                )
            current_rows = [
                revised if row.row_id == row_id else row
                for row in current_rows
            ]
            return current_rows, row_id

        return await self._mutate_revision(
            import_id,
            request.expected_revision,
            mutate,
            new_or_changed_row=lambda rows, target: next(
                row for row in rows if row.row_id == target
            ),
        )

    async def delete_row(
        self,
        import_id: PydanticObjectId,
        row_id: UUID,
        *,
        expected_revision: int,
    ) -> AllocationDraftMutationResponse:
        def mutate(
            current_rows: list[AllocationDraftRow],
            _: TimetableImport,
            __: PydanticObjectId,
        ) -> tuple[list[AllocationDraftRow], None]:
            remaining = [row for row in current_rows if row.row_id != row_id]
            if len(remaining) == len(current_rows):
                raise AllocationImportServiceError(
                    404,
                    "Draft row not found in the current revision.",
                )
            return remaining, None

        return await self._mutate_revision(
            import_id,
            expected_revision,
            mutate,
            new_or_changed_row=None,
        )

    async def update_general_rooms(
        self,
        import_id: PydanticObjectId,
        *,
        room_ids: tuple[PydanticObjectId, ...],
        expected_revision: int,
    ) -> AllocationDraftMutationResponse:
        if len(room_ids) != len(set(room_ids)):
            raise AllocationImportServiceError(
                422,
                "General room choices must not contain duplicate room IDs.",
            )

        def mutate(
            current_rows: list[AllocationDraftRow],
            _: TimetableImport,
            revision_id: PydanticObjectId,
        ) -> tuple[list[AllocationDraftRow], UUID]:
            if not current_rows:
                raise AllocationImportServiceError(
                    409,
                    "General room choices require at least one draft row.",
                )
            updated_rows = [
                row.copy_to_revision(
                    draft_revision_id=revision_id,
                    updates={"general_room_ids": room_ids},
                )
                for row in current_rows
            ]
            return updated_rows, updated_rows[0].row_id

        async def validate_rooms(
            _rows: list[AllocationDraftRow],
            _import_document: TimetableImport,
            session: Any,
        ) -> None:
            await self._validate_active_rooms(room_ids, session=session)

        return await self._mutate_revision(
            import_id,
            expected_revision,
            mutate,
            new_or_changed_row=lambda rows, _row_id: rows[0],
            pre_persist=validate_rooms,
        )

    async def _mutate_revision(
        self,
        import_id: PydanticObjectId,
        expected_revision: int,
        mutator: Any,
        *,
        new_or_changed_row: Any,
        pre_persist: Any | None = None,
    ) -> AllocationDraftMutationResponse:
        try:
            async with self.database_manager.client.start_session() as session:
                async with await session.start_transaction():
                    import_document = await self._get_import(
                        import_id, session=session
                    )
                    previous = await self._latest_revision(
                        import_id, session=session
                    )
                    if previous is None:
                        raise AllocationImportServiceError(
                            404,
                            "No draft revision exists for this import.",
                        )
                    if previous.revision != expected_revision:
                        raise AllocationImportServiceError(
                            409,
                            "The draft has changed. Reload the latest revision and retry.",
                        )
                    if previous.status not in (
                        AllocationDraftRevisionStatus.DRAFT,
                        AllocationDraftRevisionStatus.VALIDATED,
                    ):
                        raise AllocationImportServiceError(
                            409,
                            "Only the current editable draft revision can be changed.",
                        )
                    current_rows = await self._load_rows(
                        import_id,
                        previous.id,
                        session=session,
                    )
                    if len(current_rows) != previous.row_count:
                        raise AllocationImportServiceError(
                            503,
                            "The current draft revision is incomplete.",
                        )

                    revision_id = PydanticObjectId()
                    revised_rows, changed_row_id = mutator(
                        current_rows,
                        import_document,
                        revision_id,
                    )
                    revised_rows = [
                        row
                        if row.draft_revision_id == revision_id
                        else row.copy_to_revision(
                            draft_revision_id=revision_id
                        )
                        for row in revised_rows
                    ]
                    if pre_persist is not None:
                        await pre_persist(
                            revised_rows,
                            import_document,
                            session,
                        )
                    previous_result = await (
                        AllocationDraftRevision.get_pymongo_collection()
                    ).update_one(
                        {
                            "_id": previous.id,
                            "revision": previous.revision,
                            "status": previous.status,
                        },
                        {
                            "$set": {
                                "status": AllocationDraftRevisionStatus.SUPERSEDED
                            }
                        },
                        session=session,
                    )
                    if previous_result.matched_count != 1:
                        raise AllocationImportServiceError(
                            409,
                            "The draft changed concurrently. Reload and retry.",
                        )
                    revision = self._build_revision(
                        import_id=import_id,
                        revision_id=revision_id,
                        revision_number=previous.revision + 1,
                        rows=revised_rows,
                    )
                    await validate_document_references(
                        revision, session=session
                    )
                    await revision.insert(session=session)
                    if new_or_changed_row is not None:
                        changed_row = new_or_changed_row(
                            revised_rows, changed_row_id
                        )
                        await validate_document_references(
                            changed_row, session=session
                        )
                    if revised_rows:
                        await AllocationDraftRow.insert_many(
                            revised_rows,
                            session=session,
                        )
                    return AllocationDraftMutationResponse(
                        import_id=import_id,
                        current_revision=revision.revision,
                        row_count=revision.row_count,
                        row_id=changed_row_id,
                    )
        except AllocationImportServiceError:
            raise
        except DuplicateKeyError as exc:
            raise AllocationImportServiceError(
                409,
                "The draft changed concurrently. Reload the latest revision and retry.",
            ) from exc
        except OperationFailure as exc:
            if exc.code == 112:
                raise AllocationImportServiceError(
                    409,
                    "The draft changed concurrently. Reload the latest revision and retry.",
                ) from exc
            raise AllocationImportServiceError(
                503,
                "The allocation draft could not be updated.",
            ) from exc
        except (MissingDocumentReferenceError, InvalidDocumentRelationshipError) as exc:
            raise AllocationImportServiceError(
                422,
                "One or more selected catalog references are invalid.",
            ) from exc
        except ValidationError as exc:
            raise AllocationImportServiceError(
                422,
                "The edited allocation row failed validation.",
            ) from exc
        except (
            DatabaseConnectionError,
            PyMongoError,
            CollectionWasNotInitialized,
            NotImplementedError,
        ) as exc:
            logger.error(
                "Allocation draft mutation failed (%s)",
                type(exc).__name__,
            )
            raise AllocationImportServiceError(
                503,
                "The allocation draft could not be updated.",
            ) from exc

    async def _persist_upload(
        self,
        import_document: TimetableImport,
        revision: AllocationDraftRevision,
        rows: list[AllocationDraftRow],
    ) -> None:
        async with self.database_manager.client.start_session() as session:
            async with await session.start_transaction():
                await validate_document_references(
                    import_document, session=session
                )
                await import_document.insert(session=session)
                await validate_document_references(revision, session=session)
                await revision.insert(session=session)
                if rows:
                    await validate_document_references(rows[0], session=session)
                    await AllocationDraftRow.insert_many(
                        rows,
                        session=session,
                    )

    async def _get_import(
        self,
        import_id: PydanticObjectId,
        *,
        session: Any | None = None,
    ) -> TimetableImport:
        try:
            document = await TimetableImport.get_pymongo_collection().find_one(
                {"_id": import_id},
                session=session,
            )
        except (
            DatabaseConnectionError,
            PyMongoError,
            CollectionWasNotInitialized,
        ) as exc:
            logger.error(
                "Allocation import read failed (%s)",
                type(exc).__name__,
            )
            raise AllocationImportServiceError(
                503,
                "The allocation import could not be loaded.",
            ) from exc
        if document is None:
            raise AllocationImportServiceError(404, "Allocation import not found.")
        return TimetableImport(**document)

    async def _latest_revision(
        self,
        import_id: PydanticObjectId,
        *,
        session: Any | None = None,
    ) -> AllocationDraftRevision | None:
        try:
            document = await AllocationDraftRevision.get_pymongo_collection().find_one(
                {"import_id": import_id},
                sort=[("revision", -1)],
                session=session,
            )
        except (
            DatabaseConnectionError,
            PyMongoError,
            CollectionWasNotInitialized,
        ) as exc:
            logger.error(
                "Allocation revision read failed (%s)",
                type(exc).__name__,
            )
            raise AllocationImportServiceError(
                503,
                "The allocation revision could not be loaded.",
            ) from exc
        return AllocationDraftRevision(**document) if document else None

    async def _require_latest_revision(
        self, import_id: PydanticObjectId
    ) -> AllocationDraftRevision:
        await self._get_import(import_id)
        revision = await self._latest_revision(import_id)
        if revision is None:
            raise AllocationImportServiceError(
                404,
                "No draft revision exists for this import.",
            )
        return revision

    async def _load_rows(
        self,
        import_id: PydanticObjectId,
        revision_id: PydanticObjectId,
        *,
        session: Any | None = None,
    ) -> list[AllocationDraftRow]:
        try:
            cursor = (
                AllocationDraftRow.get_pymongo_collection()
                .find(
                    {
                        "import_id": import_id,
                        "draft_revision_id": revision_id,
                    },
                    session=session,
                )
                .sort([("source_row", 1), ("row_id", 1)])
            )
            documents = await cursor.to_list(length=None)
        except (
            DatabaseConnectionError,
            PyMongoError,
            CollectionWasNotInitialized,
        ) as exc:
            logger.error(
                "Allocation draft row read failed (%s)",
                type(exc).__name__,
            )
            raise AllocationImportServiceError(
                503,
                "The allocation draft rows could not be loaded.",
            ) from exc
        return [AllocationDraftRow(**document) for document in documents]

    @staticmethod
    async def _validate_active_rooms(
        room_ids: tuple[PydanticObjectId, ...],
        *,
        session: Any,
    ) -> None:
        if not room_ids:
            return
        cursor = Room.get_pymongo_collection().find(
            {"_id": {"$in": list(room_ids)}},
            {"_id": 1, "is_active": 1},
            session=session,
        )
        rooms = await cursor.to_list(length=len(room_ids))
        found = {room["_id"]: room for room in rooms}
        missing = [identifier for identifier in room_ids if identifier not in found]
        inactive = [
            identifier
            for identifier in room_ids
            if identifier in found and not found[identifier].get("is_active", False)
        ]
        if missing or inactive:
            raise AllocationImportServiceError(
                422,
                "Selected general rooms must exist and be active.",
            )

    async def _apply_hall_matches(
        self,
        department_rows: tuple[ParsedAllocationRow, ...],
        hall_rows: tuple[ParsedHallAllocationRow, ...],
    ) -> tuple[list[ParsedAllocationRow], list[str]]:
        match_result = match_allocation_records(
            [
                AllocationMatchRecord(
                    record=row,
                    course_code=row.normalized_values.get("course_code"),
                    subject_name=row.normalized_values.get("course_name"),
                )
                for row in department_rows
            ],
            [
                AllocationMatchRecord(
                    record=row,
                    course_code=row.course_code,
                    subject_name=row.subject_name,
                )
                for row in hall_rows
            ],
        )
        matches_by_row_id = {
            match.department_record.row_id: match
            for match in match_result.department_matches
        }
        resolved_rooms: dict[str, PydanticObjectId | None] = {}
        matched_rows: list[ParsedAllocationRow] = []

        for parsed_row in department_rows:
            match = matches_by_row_id[parsed_row.row_id]
            normalized_values = dict(parsed_row.normalized_values)
            issues = list(parsed_row.validation_issues)

            for match_issue in match.warnings:
                issues.append(
                    self._match_validation_issue(
                        match_issue,
                        AllocationIssueSeverity.WARNING,
                    )
                )
            for match_issue in match.errors:
                issues.append(
                    self._match_validation_issue(
                        match_issue,
                        AllocationIssueSeverity.ERROR,
                    )
                )

            if match.hall_record is None:
                normalized_values["room_label"] = None
                normalized_values["specific_room_id"] = None
                if not match.errors:
                    issues.append(
                        AllocationValidationIssue(
                            code="hall_unmatched",
                            severity=AllocationIssueSeverity.ERROR,
                            message=(
                                "No Hall record matched this department subject. "
                                "Assign a room manually before confirmation."
                            ),
                            field_path="specific_room_id",
                        )
                    )
            else:
                hall_row = match.hall_record
                normalized_values["room_label"] = hall_row.room_label
                normalized_values["specific_room_id"] = None
                if match.method is not None:
                    issues.append(
                        AllocationValidationIssue(
                            code=f"hall_matched_by_{match.method.value.lower()}",
                            severity=AllocationIssueSeverity.INFO,
                            message=(
                                "Matched to a Hall record by "
                                f"{match.method.value.replace('_', ' ').title()}."
                            ),
                            field_path=None,
                        )
                    )
                room_id = None
                if hall_row.room_label:
                    room_key = hall_row.room_label.strip().casefold()
                    if room_key not in resolved_rooms:
                        resolved_rooms[room_key] = await self._resolve_active_room(
                            hall_row.room_label
                        )
                    room_id = resolved_rooms[room_key]
                if room_id is not None:
                    normalized_values["specific_room_id"] = room_id
                else:
                    issues.append(
                        AllocationValidationIssue(
                            code="hall_room_unresolved",
                            severity=AllocationIssueSeverity.ERROR,
                            message=(
                                "The matched Hall label does not resolve to exactly "
                                "one active Room. Assign a room manually before "
                                "confirmation."
                            ),
                            field_path="specific_room_id",
                        )
                    )

            matched_rows.append(
                replace(
                    parsed_row,
                    normalized_values=normalized_values,
                    validation_issues=tuple(issues),
                )
            )

        parser_warnings = [
            (
                f"Hall record at '{row.source_sheet}' row {row.source_row} "
                "did not match any department subject."
            )
            for row in match_result.unmatched_hall_records
        ]
        for issue in match_result.errors:
            if issue.record_role == AllocationRecordRole.HALL and isinstance(
                issue.record,
                ParsedHallAllocationRow,
            ):
                parser_warnings.append(
                    f"Hall record at '{issue.record.source_sheet}' row "
                    f"{issue.record.source_row}: {issue.message}"
                )
        return matched_rows, parser_warnings

    async def _refresh_hall_match(
        self,
        import_document: TimetableImport,
        existing_row: AllocationDraftRow,
        changes: dict[str, object],
        *,
        legacy_manual_assignment: bool = False,
    ) -> _HallRowRefresh | None:
        old_match_metadata = any(
            self._is_hall_match_issue(issue)
            or issue.code.startswith("hall_matched_by_")
            for issue in existing_row.validation_issues
        )
        current_source = existing_row.room_assignment_source
        if current_source is None:
            if legacy_manual_assignment:
                current_source = AllocationRoomAssignmentSource.MANUAL
            elif (
                existing_row.specific_room_id is not None
                or old_match_metadata
            ):
                current_source = AllocationRoomAssignmentSource.HALL

        explicit_room_edit = "specific_room_id" in changes
        room_id_change = changes.get("specific_room_id")
        room_id_was_manually_set = isinstance(
            room_id_change,
            PydanticObjectId,
        )
        manual_room_id = (
            room_id_change
            if explicit_room_edit and room_id_was_manually_set
            else None
            if explicit_room_edit
            else existing_row.specific_room_id
            if current_source == AllocationRoomAssignmentSource.MANUAL
            else None
        )
        if explicit_room_edit:
            current_source = (
                AllocationRoomAssignmentSource.MANUAL
                if room_id_was_manually_set
                else None
            )

        if not import_document.hall_storage_uri:
            if (
                not old_match_metadata
                and current_source != AllocationRoomAssignmentSource.HALL
            ):
                return None
            return self._unavailable_hall_refresh(
                existing_row,
                changes,
                manual_room_id=manual_room_id,
                current_source=current_source,
            )

        if (
            import_document.hall_source_format is None
            or import_document.hall_content_sha256 is None
            or import_document.department_id is None
            or import_document.academic_term_id is None
        ):
            return self._unavailable_hall_refresh(
                existing_row,
                changes,
                manual_room_id=manual_room_id,
                current_source=current_source,
            )

        try:
            parsed_hall = self.parser.parse(
                self.storage.resolve(import_document.hall_storage_uri),
                import_document.hall_source_format,
                department_id=import_document.department_id,
                academic_term_id=import_document.academic_term_id,
                content_sha256=import_document.hall_content_sha256,
                role=AllocationFileRole.HALL,
            )
        except AllocationImportServiceError as exc:
            logger.warning(
                "Hall matching refresh was unavailable (%s)",
                type(exc).__name__,
            )
            return self._unavailable_hall_refresh(
                existing_row,
                changes,
                manual_room_id=manual_room_id,
                current_source=current_source,
            )

        match_result = match_allocation_records(
            [
                AllocationMatchRecord(
                    record=existing_row.row_id,
                    course_code=self._updated_text_value(
                        changes,
                        "course_code",
                        existing_row.course_code,
                    ),
                    subject_name=self._updated_text_value(
                        changes,
                        "course_name",
                        existing_row.course_name,
                    ),
                )
            ],
            [
                AllocationMatchRecord(
                    record=row,
                    course_code=row.course_code,
                    subject_name=row.subject_name,
                )
                for row in parsed_hall.hall_rows
            ],
        )
        match = match_result.department_matches[0]
        issues = [
            self._match_validation_issue(
                issue,
                AllocationIssueSeverity.WARNING,
            )
            for issue in match.warnings
        ]
        issues.extend(
            self._match_validation_issue(
                issue,
                AllocationIssueSeverity.ERROR,
            )
            for issue in match.errors
        )

        if match.hall_record is None:
            room_label = None
            room_id = manual_room_id
            source = (
                AllocationRoomAssignmentSource.MANUAL
                if manual_room_id is not None
                else None
            )
            if not match.errors and manual_room_id is None:
                issues.append(
                    AllocationValidationIssue(
                        code="hall_unmatched",
                        severity=AllocationIssueSeverity.ERROR,
                        message=(
                            "No Hall record matched this department subject. "
                            "Assign a room manually before confirmation."
                        ),
                        field_path="specific_room_id",
                    )
                )
        else:
            hall_row = match.hall_record
            updated_room_label = changes.get("room_label")
            room_label = (
                updated_room_label
                if isinstance(updated_room_label, str)
                else hall_row.room_label
            )
            if match.method is not None:
                issues.append(
                    AllocationValidationIssue(
                        code=f"hall_matched_by_{match.method.value.lower()}",
                        severity=AllocationIssueSeverity.INFO,
                        message=(
                            "Matched to a Hall record by "
                            f"{match.method.value.replace('_', ' ').title()}."
                        ),
                    )
                )
            if manual_room_id is not None:
                room_id = manual_room_id
                source = AllocationRoomAssignmentSource.MANUAL
            elif "room_label" in changes and not explicit_room_edit:
                room_id = None
                source = None
            elif explicit_room_edit:
                room_id = None
                source = None
            else:
                room_id = (
                    await self._resolve_active_room(hall_row.room_label)
                    if hall_row.room_label
                    else None
                )
                source = (
                    AllocationRoomAssignmentSource.HALL
                    if room_id is not None
                    else None
                )
            if (
                room_id is None
                and not explicit_room_edit
                and manual_room_id is None
            ):
                issues.append(
                    AllocationValidationIssue(
                        code="hall_room_unresolved",
                        severity=AllocationIssueSeverity.ERROR,
                        message=(
                            "The matched Hall label does not resolve to exactly "
                            "one active Room. Assign a room manually before "
                            "confirmation."
                        ),
                        field_path="specific_room_id",
                    )
                )

        return _HallRowRefresh(
            room_label=room_label,
            specific_room_id=room_id,
            room_assignment_source=source,
            validation_issues=tuple(issues),
        )

    async def _has_legacy_manual_room_evidence(
        self,
        import_id: PydanticObjectId,
        current_row: AllocationDraftRow,
    ) -> bool:
        revisions = await (
            AllocationDraftRevision.get_pymongo_collection()
            .find({"import_id": import_id})
            .sort([("revision", -1)])
            .to_list(length=None)
        )
        current_revision_index = next(
            (
                index
                for index, revision in enumerate(revisions)
                if revision.get("_id") == current_row.draft_revision_id
            ),
            None,
        )
        if current_revision_index is None:
            return False

        for revision in revisions[current_revision_index + 1 :]:
            previous_document = await (
                AllocationDraftRow.get_pymongo_collection().find_one(
                    {
                        "import_id": import_id,
                        "draft_revision_id": revision["_id"],
                        "row_id": current_row.row_id,
                    }
                )
            )
            if previous_document is None:
                continue
            previous_row = AllocationDraftRow(**previous_document)
            if any(
                getattr(previous_row, field_name)
                != getattr(current_row, field_name)
                for field_name in _SUBJECT_IDENTITY_FIELDS
            ):
                return False
            if previous_row.specific_room_id != current_row.specific_room_id:
                return True
        return False

    @staticmethod
    def _unavailable_hall_refresh(
        existing_row: AllocationDraftRow,
        changes: dict[str, object],
        *,
        manual_room_id: PydanticObjectId | None,
        current_source: AllocationRoomAssignmentSource | None,
    ) -> _HallRowRefresh:
        room_id = (
            manual_room_id
            if manual_room_id is not None
            else (
                existing_row.specific_room_id
                if current_source == AllocationRoomAssignmentSource.MANUAL
                else None
            )
        )
        if isinstance(changes.get("room_label"), str):
            room_label = changes["room_label"]
        elif current_source == AllocationRoomAssignmentSource.HALL or any(
            issue.code.startswith("hall_matched_by_")
            for issue in existing_row.validation_issues
        ):
            room_label = None
        else:
            room_label = existing_row.room_label
        manual_room_preserved = room_id is not None
        refresh_issues = [
            AllocationValidationIssue(
                code="hall_rematch_unavailable",
                severity=(
                    AllocationIssueSeverity.WARNING
                    if manual_room_preserved
                    else AllocationIssueSeverity.ERROR
                ),
                message=(
                    "The Hall records could not be re-read after the subject "
                    "identity changed. Review the manual room assignment."
                    if manual_room_preserved
                    else "The Hall records could not be re-read after the "
                    "subject identity changed. Assign a room manually."
                ),
                field_path=(
                    None
                    if manual_room_preserved
                    else "specific_room_id"
                ),
            )
        ]
        course_code = AllocationImportService._updated_text_value(
            changes,
            "course_code",
            existing_row.course_code,
        )
        course_name = AllocationImportService._updated_text_value(
            changes,
            "course_name",
            existing_row.course_name,
        )
        if not (course_code and course_code.strip()) and not (
            course_name and course_name.strip()
        ):
            refresh_issues.append(
                AllocationValidationIssue(
                    code="missing_match_identifier",
                    severity=AllocationIssueSeverity.ERROR,
                    message=(
                        "Department record must contain a Course Code or "
                        "Subject Name to be matched."
                    ),
                    field_path="course_code",
                )
            )
        return _HallRowRefresh(
            room_label=room_label,
            specific_room_id=room_id,
            room_assignment_source=(
                AllocationRoomAssignmentSource.MANUAL
                if manual_room_preserved
                else None
            ),
            validation_issues=tuple(refresh_issues),
        )

    @staticmethod
    def _is_hall_match_issue(
        issue: AllocationValidationIssue,
    ) -> bool:
        return (
            issue.code in _HALL_MATCH_ISSUE_CODES
            or issue.code.startswith("hall_matched_by_")
        )

    @staticmethod
    def _updated_text_value(
        changes: dict[str, object],
        field_name: str,
        existing_value: str | None,
    ) -> str | None:
        if field_name not in changes:
            return existing_value
        value = changes[field_name]
        return value if isinstance(value, str) else None

    @staticmethod
    def _match_validation_issue(
        issue: AllocationMatchIssue,
        severity: AllocationIssueSeverity,
    ) -> AllocationValidationIssue:
        field_path = (
            "course_name"
            if issue.code in {
                "subject_name_fallback",
                "ambiguous_subject_name_match",
            }
            else "course_code"
        )
        return AllocationValidationIssue(
            code=issue.code,
            severity=severity,
            message=issue.message,
            field_path=field_path,
        )

    @staticmethod
    async def _resolve_active_room(
        room_label: str,
    ) -> PydanticObjectId | None:
        normalized_label = room_label.strip()
        cursor = Room.get_pymongo_collection().find(
            {
                "is_active": True,
                "$or": [
                    {"room_code": normalized_label.upper()},
                    {"room_identity_key": normalized_label.casefold()},
                ],
            }
        )
        records = await cursor.to_list(length=2)
        if len(records) != 1:
            return None
        return PydanticObjectId(records[0]["_id"])

    @staticmethod
    def _build_draft_row(
        parsed: ParsedAllocationRow,
        *,
        import_id: PydanticObjectId,
        revision_id: PydanticObjectId,
    ) -> AllocationDraftRow:
        return AllocationDraftRow(
            import_id=import_id,
            draft_revision_id=revision_id,
            row_id=parsed.row_id,
            source_record_id=parsed.source_record_id,
            source_sheet=parsed.source_sheet,
            source_row=parsed.source_row,
            raw_extracted_values=parsed.raw_extracted_values,
            validation_issues=parsed.validation_issues,
            room_assignment_source=(
                AllocationRoomAssignmentSource.HALL
                if parsed.normalized_values.get("specific_room_id")
                is not None
                and any(
                    issue.code.startswith("hall_matched_by_")
                    for issue in parsed.validation_issues
                )
                else None
            ),
            **parsed.normalized_values,
        )

    @staticmethod
    def _build_revision(
        *,
        import_id: PydanticObjectId,
        revision_id: PydanticObjectId,
        revision_number: int,
        rows: list[AllocationDraftRow],
    ) -> AllocationDraftRevision:
        content_sha256 = compute_allocation_draft_content_sha256(rows)
        return AllocationDraftRevision(
            id=revision_id,
            import_id=import_id,
            revision=revision_number,
            status=AllocationDraftRevisionStatus.DRAFT,
            row_count=len(rows),
            content_sha256=content_sha256,
        )

    @staticmethod
    def _remaining_issues(
        row: AllocationDraftRow,
        changes: dict[str, object],
    ) -> tuple[AllocationValidationIssue, ...]:
        changed_fields = set(changes)
        if "fixed_start_minute" in changed_fields:
            changed_fields.add("start_time")
        if "fixed_end_minute" in changed_fields:
            changed_fields.add("end_time")
        issues = [
            issue
            for issue in row.validation_issues
            if AllocationImportService._should_retain_issue(
                issue,
                row,
                changed_fields,
                changes,
            )
        ]
        if not row.course_name and not row.course_code and not row.teacher_labels:
            issues.append(
                AllocationValidationIssue(
                    code="incomplete_allocation_row",
                    severity=AllocationIssueSeverity.WARNING,
                    message=(
                        "This row has no course or teacher value to identify "
                        "the allocation."
                    ),
                )
            )
        elif not row.course_name or not row.course_code or not row.teacher_labels:
            missing = [
                label
                for label, value in (
                    ("course name", row.course_name),
                    ("course code", row.course_code),
                    ("teacher", row.teacher_labels),
                )
                if not value
            ]
            issues.append(
                AllocationValidationIssue(
                    code="incomplete_allocation_row",
                    severity=AllocationIssueSeverity.WARNING,
                    message="Missing " + ", ".join(missing) + ".",
                )
            )
        return tuple(issues)

    @staticmethod
    def _should_retain_issue(
        issue: AllocationValidationIssue,
        row: AllocationDraftRow,
        changed_fields: set[str],
        changes: dict[str, object],
    ) -> bool:
        if issue.code == "incomplete_allocation_row":
            return False
        if issue.code == "missing_match_identifier":
            return not (
                (row.course_code is not None and row.course_code.strip())
                or (row.course_name is not None and row.course_name.strip())
            )
        if issue.code in {
            "ambiguous_course_code_match",
            "ambiguous_subject_name_match",
        } and "specific_room_id" in changed_fields:
            return True
        if issue.code in {
            "hall_unmatched",
            "hall_room_unresolved",
            "hall_rematch_unavailable",
        }:
            if (
                "specific_room_id" in changed_fields
                and changes["specific_room_id"] is not None
            ):
                return False
            return True
        return issue.field_path not in changed_fields

    @staticmethod
    def _normalize_editable_values(
        values: dict[str, object],
    ) -> dict[str, object]:
        for field_name in (
            "teacher_ids",
            "teacher_labels",
            "general_room_ids",
            "entity_mappings",
        ):
            if field_name in values and values[field_name] is None:
                values[field_name] = ()
        if "room_requirements" in values and values["room_requirements"] is None:
            values["room_requirements"] = AllocationRoomRequirements()
        return values

    @staticmethod
    def _import_response(
        document: TimetableImport,
        *,
        current_revision: int | None,
    ) -> AllocationImportResponse:
        return AllocationImportResponse(
            id=document.id,
            status=document.status,
            source_format=document.source_format,
            content_sha256=document.content_sha256,
            original_filename=document.original_filename,
            file_size_bytes=document.file_size_bytes,
            hall_source_format=document.hall_source_format,
            hall_content_sha256=document.hall_content_sha256,
            hall_original_filename=document.hall_original_filename,
            hall_file_size_bytes=document.hall_file_size_bytes,
            department_id=document.department_id,
            academic_term_id=document.academic_term_id,
            parser_version=document.parser_version,
            row_counts=document.row_counts,
            parser_warnings=document.parser_warnings,
            created_at=document.created_at,
            current_revision=current_revision,
        )
