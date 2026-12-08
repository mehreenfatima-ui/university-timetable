import asyncio
import io
import types

import pytest
from beanie import PydanticObjectId
from fastapi import FastAPI, Request, UploadFile
from httpx import ASGITransport, AsyncClient

from app.api.routes.allocation_imports import router
from app.core.exceptions import (
    AllocationImportServiceError,
    register_exception_handlers,
)
from app.core.middleware import AllocationUploadSizeLimitMiddleware
from app.models.catalog import Room
from app.models.imports import (
    AllocationIssueSeverity,
    AllocationDraftRevision,
    AllocationDraftRow,
    AllocationRoomAssignmentSource,
    TimetableImport,
)
from app.schemas.allocation_import import (
    AllocationDraftRowCreateRequest,
    AllocationDraftRowFields,
    AllocationDraftRowPatchRequest,
)
from app.services.allocation_import.service import AllocationImportService
from app.services.allocation_import.parser import AllocationFileRole


class FakeCursor:
    def __init__(self, documents):
        self.documents = list(documents)

    def sort(self, fields, *_args, **_kwargs):
        for field, direction in reversed(fields):
            self.documents.sort(
                key=lambda item: (item.get(field) is None, item.get(field)),
                reverse=direction < 0,
            )
        return self

    def skip(self, count):
        self.documents = self.documents[count:]
        return self

    def limit(self, count):
        self.documents = self.documents[:count]
        return self

    async def to_list(self, length=None):
        return self.documents[:length] if length is not None else self.documents


class FakeCollection:
    def __init__(self):
        self.documents = []

    async def find_one(self, query, sort=None, **_kwargs):
        found = [doc for doc in self.documents if self._matches(doc, query)]
        if sort:
            for field, direction in reversed(sort):
                found.sort(
                    key=lambda item: (item.get(field) is None, item.get(field)),
                    reverse=direction < 0,
                )
        return found[0] if found else None

    def find(self, query, **_kwargs):
        return FakeCursor(
            doc for doc in self.documents if self._matches(doc, query)
        )

    async def count_documents(self, query):
        return sum(self._matches(doc, query) for doc in self.documents)

    async def update_one(self, query, update, **_kwargs):
        for document in self.documents:
            if self._matches(document, query):
                document.update(update.get("$set", {}))
                return types.SimpleNamespace(matched_count=1)
        return types.SimpleNamespace(matched_count=0)

    def add(self, document):
        values = document.model_dump(
            mode="python",
            by_alias=True,
            exclude_none=True,
        )
        self.documents.append(values)

    @staticmethod
    def _matches(document, query):
        return all(document.get(key) == value for key, value in query.items())


class FakeTransaction:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class FakeSession:
    async def start_transaction(self):
        return FakeTransaction()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


class FakeClient:
    def start_session(self):
        return FakeSession()


class FakeDatabaseManager:
    client = FakeClient()


@pytest.fixture
def workflow(monkeypatch, tmp_path):
    imports = FakeCollection()
    revisions = FakeCollection()
    rows = FakeCollection()

    monkeypatch.setattr(
        TimetableImport,
        "get_pymongo_collection",
        classmethod(lambda _cls: imports),
    )
    monkeypatch.setattr(
        AllocationDraftRevision,
        "get_pymongo_collection",
        classmethod(lambda _cls: revisions),
    )
    monkeypatch.setattr(
        AllocationDraftRow,
        "get_pymongo_collection",
        classmethod(lambda _cls: rows),
    )

    async def insert_import(document, **_kwargs):
        imports.add(document)
        return document

    async def insert_revision(document, **_kwargs):
        revisions.add(document)
        return document

    async def insert_rows(_cls, documents, **_kwargs):
        for document in documents:
            rows.add(document)

    async def skip_reference_validation(*_args, **_kwargs):
        return None

    monkeypatch.setattr(TimetableImport, "insert", insert_import)
    monkeypatch.setattr(AllocationDraftRevision, "insert", insert_revision)
    monkeypatch.setattr(
        AllocationDraftRow,
        "insert_many",
        classmethod(insert_rows),
    )
    monkeypatch.setattr(
        "app.services.allocation_import.service.validate_document_references",
        skip_reference_validation,
    )

    service = AllocationImportService(
        FakeDatabaseManager(),
        tmp_path,
        max_upload_bytes=100_000,
    )
    return service, imports, revisions, rows


def _upload(filename="allocations.csv"):
    content = (
        "Semester,Course Name,Course Code,Teacher,Credits\n"
        "1,Programming,CS101,Dr X,3(2+1)\n"
    )
    return UploadFile(filename=filename, file=io.BytesIO(content.encode()))


def _csv_upload(filename, content):
    return UploadFile(filename=filename, file=io.BytesIO(content.encode()))


def test_upload_preview_and_summary_preserve_safe_metadata(workflow):
    async def run():
        service, _imports, _revisions, _rows = workflow
        department_id = PydanticObjectId()
        term_id = PydanticObjectId()

        result = await service.upload(
            _upload(),
            department_id=department_id,
            academic_term_id=term_id,
        )
        preview = await service.get_preview(result.id, page=1, page_size=20)
        summary = await service.get_summary(result.id)

        assert result.status == "validated"
        assert result.current_revision == 1
        assert result.file_size_bytes > 0
        assert not hasattr(result, "storage_uri")
        assert len(preview.items) == 2
        assert preview.items[0].department_id == department_id
        assert preview.items[0].academic_term_id == term_id
        assert summary.semesters[0].semester_number == 1
        assert summary.semesters[0].row_count == 2

    asyncio.run(run())


def test_department_only_upload_remains_compatible(workflow):
    async def run():
        service, *_ = workflow
        result = await service.upload(
            _upload(),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )

        assert len(preview.items) == 2
        assert result.hall_original_filename is None
        assert result.hall_content_sha256 is None

    asyncio.run(run())


def test_department_and_hall_upload_match_and_resolve_active_room(
    workflow,
    monkeypatch,
):
    async def run():
        service, *_ = workflow
        room_id = PydanticObjectId()

        async def resolve_room(_label):
            return room_id

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\nCS101,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)

        assert len(preview.items) == 1
        assert preview.items[0].course_code == "CS101"
        assert preview.items[0].course_name == "Programming"
        assert preview.items[0].room_label == "SCI-101"
        assert preview.items[0].specific_room_id == room_id
        assert any(
            issue.code == "hall_matched_by_course_code"
            and issue.severity == AllocationIssueSeverity.INFO
            for issue in preview.items[0].validation_issues
        )
        assert result.hall_original_filename == "halls.csv"
        assert result.hall_source_format == "csv"
        assert result.hall_file_size_bytes > 0
        assert result.hall_content_sha256

    asyncio.run(run())


def test_unmatched_department_remains_unassigned_and_hall_only_is_not_imported(
    workflow,
):
    async def run():
        service, imports, *_ = workflow
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Name,Course Code,Hall Number\n"
                "Hall Only Subject,CS999,SCI-999\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        import_record = imports.documents[0]

        assert len(preview.items) == 1
        assert preview.items[0].course_code == "CS101"
        assert preview.items[0].room_label is None
        assert preview.items[0].specific_room_id is None
        assert any(
            issue.code == "hall_unmatched"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in preview.items[0].validation_issues
        )
        assert any(
            "did not match any department subject" in item
            for item in import_record["parser_warnings"]
        )

    asyncio.run(run())


def test_subject_name_fallback_warning_is_visible_in_preview(
    workflow,
    monkeypatch,
):
    async def run():
        service, *_ = workflow

        async def resolve_room(_label):
            return PydanticObjectId()

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Subject Name,Course Code,Teacher,Credits\n"
                "Programming,,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Subject Name,Hall Number\nProgramming,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)

        assert any(
            issue.code == "subject_name_fallback"
            and issue.severity == AllocationIssueSeverity.WARNING
            for issue in preview.items[0].validation_issues
        )
        assert preview.items[0].specific_room_id is not None

    asyncio.run(run())


def test_ambiguous_hall_match_is_a_preview_error(workflow):
    async def run():
        service, *_ = workflow
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Name,Course Code,Hall Number\n"
                "Programming,CS101,SCI-101\n"
                "Programming, cs 101 ,SCI-102\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)

        assert preview.items[0].specific_room_id is None
        assert any(
            issue.code == "ambiguous_course_code_match"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in preview.items[0].validation_issues
        )

    asyncio.run(run())


def test_unresolved_hall_room_requires_manual_room_assignment(
    workflow,
    monkeypatch,
):
    async def run():
        service, *_ = workflow

        async def resolve_room(_label):
            return None

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\nCS101,Unknown Hall\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        row = preview.items[0]
        assert row.room_label == "Unknown Hall"
        assert row.specific_room_id is None
        assert any(
            issue.code == "hall_room_unresolved"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in row.validation_issues
        )

        room_id = PydanticObjectId()
        updated = await service.update_row(
            result.id,
            row.row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(specific_room_id=room_id),
            ),
        )
        revised_preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )

        assert updated.current_revision == 2
        assert revised_preview.items[0].specific_room_id == room_id
        assert not any(
            issue.code == "hall_room_unresolved"
            for issue in revised_preview.items[0].validation_issues
        )

    asyncio.run(run())


@pytest.mark.parametrize("legacy_provenance", [False, True])
def test_editing_hall_room_label_clears_stale_canonical_room(
    workflow,
    monkeypatch,
    legacy_provenance,
):
    async def run():
        service, _imports, _revisions, rows = workflow
        hall_room_id = PydanticObjectId()

        async def resolve_room(_label):
            return hall_room_id

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\nCS101,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        if legacy_provenance:
            stored_row = next(
                row
                for row in rows.documents
                if row["row_id"] == preview.items[0].row_id
            )
            stored_row.pop("room_assignment_source", None)

        updated = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    room_label="Edited label",
                ),
            ),
        )
        revised = await service.get_preview(result.id, page=1, page_size=10)
        row = revised.items[0]

        assert updated.current_revision == 2
        assert row.room_label == "Edited label"
        assert row.specific_room_id is None
        assert sum(
            issue.code == "hall_room_unresolved"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in row.validation_issues
        ) == 1

    asyncio.run(run())


def test_editing_hall_room_label_preserves_explicit_manual_room(
    workflow,
    monkeypatch,
):
    async def run():
        service, *_ = workflow
        hall_room_id = PydanticObjectId()

        async def resolve_room(_label):
            return hall_room_id

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\nCS101,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        manual_room_id = PydanticObjectId()
        manual = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    specific_room_id=manual_room_id
                ),
            ),
        )
        await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=manual.current_revision,
                changes=AllocationDraftRowFields(
                    room_label="Edited label",
                ),
            ),
        )
        revised = await service.get_preview(result.id, page=1, page_size=10)

        assert revised.items[0].room_label == "Edited label"
        assert revised.items[0].specific_room_id == manual_room_id
        assert not any(
            issue.code == "hall_room_unresolved"
            for issue in revised.items[0].validation_issues
        )

    asyncio.run(run())


def test_identity_edit_rematches_hall_room_using_new_subject_identity(
    workflow,
    monkeypatch,
):
    async def run():
        service, _imports, _revisions, rows = workflow
        room_ids = {
            "SCI-101": PydanticObjectId(),
            "SCI-102": PydanticObjectId(),
        }

        async def resolve_room(label):
            return room_ids.get(label)

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\n"
                "CS101,SCI-101\n"
                "CS102,SCI-102\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        stored_row = next(
            row
            for row in rows.documents
            if row["row_id"] == preview.items[0].row_id
        )
        stored_row.pop("room_assignment_source", None)

        updated = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    course_id=PydanticObjectId(),
                    course_code="CS102",
                    course_name="Databases",
                ),
            ),
        )
        revised = await service.get_preview(result.id, page=1, page_size=10)
        latest_stored_row = next(
            row
            for row in rows.documents
            if row["draft_revision_id"]
            != rows.documents[0]["draft_revision_id"]
        )

        assert updated.current_revision == 2
        assert revised.items[0].course_code == "CS102"
        assert revised.items[0].course_name == "Databases"
        assert revised.items[0].room_label == "SCI-102"
        assert revised.items[0].specific_room_id == room_ids["SCI-102"]
        assert revised.items[0].specific_room_id != room_ids["SCI-101"]
        assert latest_stored_row["room_assignment_source"] == (
            AllocationRoomAssignmentSource.HALL
        )
        assert not any(
            issue.code == "hall_rematch_unavailable"
            for issue in revised.items[0].validation_issues
        )

    asyncio.run(run())


def test_legacy_hall_match_rematches_changed_subject_name(
    workflow,
    monkeypatch,
):
    async def run():
        service, _imports, _revisions, rows = workflow
        room_ids = {
            "SCI-101": PydanticObjectId(),
            "SCI-102": PydanticObjectId(),
        }

        async def resolve_room(label):
            return room_ids.get(label)

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Teacher,Credits\n"
                "Old Subject,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Name,Hall Number\n"
                "Old Subject,SCI-101\n"
                "New Subject,SCI-102\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        stored_row = next(
            row
            for row in rows.documents
            if row["row_id"] == preview.items[0].row_id
        )
        stored_row.pop("room_assignment_source", None)

        updated = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    course_name="New Subject",
                ),
            ),
        )
        revised = await service.get_preview(result.id, page=1, page_size=10)

        assert updated.current_revision == 2
        assert revised.items[0].course_name == "New Subject"
        assert revised.items[0].room_label == "SCI-102"
        assert revised.items[0].specific_room_id == room_ids["SCI-102"]
        assert revised.items[0].specific_room_id != room_ids["SCI-101"]
        assert any(
            issue.code == "hall_matched_by_subject_name"
            for issue in revised.items[0].validation_issues
        )
        assert sum(
            issue.code == "subject_name_fallback"
            for issue in revised.items[0].validation_issues
        ) == 1

    asyncio.run(run())


def test_legacy_hall_match_without_updated_match_clears_old_room(
    workflow,
    monkeypatch,
):
    async def run():
        service, _imports, _revisions, rows = workflow
        old_room_id = PydanticObjectId()

        async def resolve_room(label):
            return old_room_id if label == "SCI-101" else None

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\nCS101,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        stored_row = next(
            row
            for row in rows.documents
            if row["row_id"] == preview.items[0].row_id
        )
        stored_row.pop("room_assignment_source", None)

        await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(course_code="CS999"),
            ),
        )
        revised = await service.get_preview(result.id, page=1, page_size=10)

        assert revised.items[0].specific_room_id is None
        assert revised.items[0].room_label is None
        assert any(
            issue.code == "hall_unmatched"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in revised.items[0].validation_issues
        )

    asyncio.run(run())


def test_unavailable_hall_rematch_clears_stale_room_and_allows_manual_assignment(
    workflow,
    monkeypatch,
):
    async def run():
        service, _imports, _revisions, rows = workflow
        old_room_id = PydanticObjectId()
        manual_room_id = PydanticObjectId()

        async def resolve_room(_label):
            return old_room_id

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\nCS101,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        original_parse = service.parser.parse

        def fail_hall_parse(path, source_format, **kwargs):
            if kwargs.get("role") == AllocationFileRole.HALL:
                raise AllocationImportServiceError(
                    422,
                    "Hall source is unavailable.",
                )
            return original_parse(path, source_format, **kwargs)

        monkeypatch.setattr(service.parser, "parse", fail_hall_parse)
        revised_result = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(course_code="CS999"),
            ),
        )
        stale_preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )
        stale_row = stale_preview.items[0]
        assert revised_result.current_revision == 2
        assert stale_row.specific_room_id is None
        assert stale_row.room_label is None
        assert any(
            issue.code == "hall_rematch_unavailable"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in stale_row.validation_issues
        )

        manual_result = await service.update_row(
            result.id,
            stale_row.row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=stale_preview.current_revision,
                changes=AllocationDraftRowFields(
                    specific_room_id=manual_room_id
                ),
            ),
        )
        manual_preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )
        latest_revision_id = next(
            revision["_id"]
            for revision in _revisions.documents
            if revision["revision"] == manual_result.current_revision
        )
        latest_stored_row = next(
            row
            for row in rows.documents
            if row["draft_revision_id"] == latest_revision_id
        )

        assert manual_result.current_revision == 3
        assert manual_preview.items[0].specific_room_id == manual_room_id
        assert not any(
            issue.code == "hall_rematch_unavailable"
            for issue in manual_preview.items[0].validation_issues
        )
        assert latest_stored_row["room_assignment_source"] == (
            AllocationRoomAssignmentSource.MANUAL
        )

    asyncio.run(run())


def test_manual_room_assignment_survives_subject_identity_rematch(
    workflow,
    monkeypatch,
):
    async def run():
        service, *_ = workflow
        resolved_room_ids = {
            "SCI-101": PydanticObjectId(),
            "SCI-102": PydanticObjectId(),
        }

        async def resolve_room(label):
            return resolved_room_ids.get(label)

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                "Programming,CS101,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Code,Hall Number\n"
                "CS101,SCI-101\n"
                "CS102,SCI-102\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        manual_room_id = PydanticObjectId()
        manual = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    specific_room_id=manual_room_id
                ),
            ),
        )
        revised = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=manual.current_revision,
                changes=AllocationDraftRowFields(
                    course_code="CS102",
                    course_name="Databases",
                ),
            ),
        )
        final_preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )

        assert revised.current_revision == 3
        assert final_preview.items[0].room_label == "SCI-102"
        assert final_preview.items[0].specific_room_id == manual_room_id

    asyncio.run(run())


def test_legacy_manual_room_without_hall_evidence_survives_identity_edit(
    workflow,
):
    async def run():
        service, _imports, _revisions, rows = workflow
        result = await service.upload(
            _upload(),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        manual_room_id = PydanticObjectId()
        manual = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    specific_room_id=manual_room_id
                ),
            ),
        )
        stored_row = next(
            row
            for row in reversed(rows.documents)
            if row["row_id"] == preview.items[0].row_id
        )
        stored_row.pop("room_assignment_source", None)

        revised = await service.update_row(
            result.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=manual.current_revision,
                changes=AllocationDraftRowFields(
                    course_name="Edited Programming",
                ),
            ),
        )
        final_preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )

        assert revised.current_revision == 3
        assert final_preview.items[0].specific_room_id == manual_room_id

    asyncio.run(run())


@pytest.mark.parametrize(
    ("field_name", "identifier_value", "expected_match_code"),
    (
        ("course_code", "CS101", "hall_matched_by_course_code"),
        ("course_name", "Programming", "hall_matched_by_subject_name"),
    ),
)
def test_room_edit_does_not_clear_missing_match_identifier(
    workflow,
    field_name,
    identifier_value,
    expected_match_code,
):
    async def run():
        service, *_ = workflow
        result = await service.upload(
            _csv_upload(
                "department.csv",
                "Course Name,Course Code,Teacher,Credits\n"
                ",,Dr X,3\n",
            ),
            hall_upload=_csv_upload(
                "halls.csv",
                "Course Name,Course Code,Hall Number\n"
                "Programming,CS101,SCI-101\n",
            ),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(result.id, page=1, page_size=10)
        row = preview.items[0]
        assert any(
            issue.code == "missing_match_identifier"
            and issue.severity == AllocationIssueSeverity.ERROR
            for issue in row.validation_issues
        )

        room_edit = await service.update_row(
            result.id,
            row.row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=preview.current_revision,
                changes=AllocationDraftRowFields(
                    specific_room_id=PydanticObjectId()
                ),
            ),
        )
        after_room_edit = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )
        assert any(
            issue.code == "missing_match_identifier"
            for issue in after_room_edit.items[0].validation_issues
        )

        corrected = await service.update_row(
            result.id,
            row.row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=room_edit.current_revision,
                changes=AllocationDraftRowFields(
                    **{field_name: identifier_value}
                ),
            ),
        )
        corrected_preview = await service.get_preview(
            result.id,
            page=1,
            page_size=10,
        )
        assert corrected.current_revision == 3
        assert not any(
            issue.code == "missing_match_identifier"
            for issue in corrected_preview.items[0].validation_issues
        )
        assert any(
            issue.code == expected_match_code
            for issue in corrected_preview.items[0].validation_issues
        )

    asyncio.run(run())


def test_hall_room_resolution_requires_one_active_exact_catalog_match(
    monkeypatch,
):
    room_id = PydanticObjectId()
    seen_queries = []

    class RoomCollection:
        def find(self, query):
            seen_queries.append(query)
            return FakeCursor([{"_id": room_id}])

    monkeypatch.setattr(
        Room,
        "get_pymongo_collection",
        classmethod(lambda _cls: RoomCollection()),
    )

    room = asyncio.run(
        AllocationImportService._resolve_active_room(" sci-101 ")
    )

    assert room == room_id
    assert seen_queries == [
        {
            "is_active": True,
            "$or": [
                {"room_code": "SCI-101"},
                {"room_identity_key": "sci-101"},
            ],
        }
    ]


def test_hall_room_resolution_rejects_missing_or_ambiguous_catalog_matches(
    monkeypatch,
):
    class RoomCollection:
        def __init__(self, records):
            self.records = records

        def find(self, _query):
            return FakeCursor(self.records)

    for records in (
        [],
        [
            {"_id": PydanticObjectId()},
            {"_id": PydanticObjectId()},
        ],
    ):
        monkeypatch.setattr(
            Room,
            "get_pymongo_collection",
            classmethod(
                lambda _cls, _records=records: RoomCollection(_records)
            ),
        )
        room = asyncio.run(
            AllocationImportService._resolve_active_room("SCI-101")
        )
        assert room is None


def test_row_mutations_create_revisions_and_keep_row_identity(workflow):
    async def run():
        service, _imports, revisions, _rows = workflow
        imported = await service.upload(
            _upload(),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        initial = await service.get_preview(imported.id, page=1, page_size=10)
        original_row = initial.items[0]

        updated = await service.update_row(
            imported.id,
            original_row.row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=1,
                changes=AllocationDraftRowFields(
                    course_name="Advanced Programming"
                ),
            ),
        )
        added = await service.add_row(
            imported.id,
            AllocationDraftRowCreateRequest(
                expected_revision=updated.current_revision,
                row=AllocationDraftRowFields(
                    semester_number=2,
                    course_name="Algorithms",
                    course_code="CS202",
                ),
            ),
        )
        deleted = await service.delete_row(
            imported.id,
            added.row_id,
            expected_revision=added.current_revision,
        )
        final_preview = await service.get_preview(
            imported.id, page=1, page_size=10
        )

        assert updated.current_revision == 2
        assert updated.row_id == original_row.row_id
        first_revision = next(
            revision
            for revision in revisions.documents
            if revision["revision"] == 1
        )
        assert first_revision["status"] == "superseded"
        assert added.current_revision == 3
        assert deleted.current_revision == 4
        assert deleted.row_count == 2
        assert final_preview.items[0].row_id == original_row.row_id
        assert final_preview.items[0].course_name == "Advanced Programming"

    asyncio.run(run())


def test_stale_revision_is_rejected_without_writing(workflow):
    async def run():
        service, _imports, revisions, _rows = workflow
        imported = await service.upload(
            _upload(),
            department_id=PydanticObjectId(),
            academic_term_id=PydanticObjectId(),
        )
        preview = await service.get_preview(imported.id, page=1, page_size=10)
        await service.update_row(
            imported.id,
            preview.items[0].row_id,
            AllocationDraftRowPatchRequest(
                expected_revision=1,
                changes=AllocationDraftRowFields(course_name="Changed"),
            ),
        )
        revision_count = len(revisions.documents)

        with pytest.raises(AllocationImportServiceError) as error:
            await service.delete_row(
                imported.id,
                preview.items[0].row_id,
                expected_revision=1,
            )

        assert error.value.status_code == 409
        assert len(revisions.documents) == revision_count

    asyncio.run(run())


def test_multipart_api_exposes_status_and_paginated_preview(workflow):
    async def run():
        service, *_ = workflow
        app = FastAPI()
        app.include_router(router, prefix="/api/v1")
        app.state.allocation_import_service = service
        register_exception_handlers(app)
        department_id = PydanticObjectId()
        term_id = PydanticObjectId()

        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.post(
                "/api/v1/allocation-imports",
                data={
                    "department_id": str(department_id),
                    "academic_term_id": str(term_id),
                },
                files={
                    "file": (
                        "allocations.csv",
                        b"Course Name,Course Code,Teacher,Credits\nMath,M101,Dr X,3\n",
                        "text/csv",
                    )
                },
            )
            assert response.status_code == 201
            import_id = response.json()["id"]
            assert "storage_uri" not in response.json()
            assert "storage" not in response.text.lower()

            status_response = await client.get(
                f"/api/v1/allocation-imports/{import_id}"
            )
            preview_response = await client.get(
                f"/api/v1/allocation-imports/{import_id}/preview?page=1&page_size=10"
            )
            row_id = preview_response.json()["items"][0]["row_id"]
            patch_response = await client.patch(
                f"/api/v1/allocation-imports/{import_id}/rows/{row_id}",
                json={
                    "expected_revision": 1,
                    "changes": {"course_name": "Updated Math"},
                },
            )
            add_response = await client.post(
                f"/api/v1/allocation-imports/{import_id}/rows",
                json={
                    "expected_revision": 2,
                    "row": {
                        "semester_number": 2,
                        "course_name": "Algorithms",
                        "course_code": "CS202",
                    },
                },
            )
            added_row_id = add_response.json()["row_id"]
            delete_response = await client.delete(
                f"/api/v1/allocation-imports/{import_id}/rows/{added_row_id}",
                params={"expected_revision": 3},
            )
            stale_response = await client.delete(
                f"/api/v1/allocation-imports/{import_id}/rows/{added_row_id}",
                params={"expected_revision": 1},
            )

        assert status_response.status_code == 200
        assert status_response.json()["status"] == "validated"
        assert preview_response.status_code == 200
        assert preview_response.json()["total"] == 1
        assert len(preview_response.json()["items"]) == 1
        assert patch_response.status_code == 200
        assert add_response.status_code == 201
        assert delete_response.status_code == 200
        assert delete_response.json()["current_revision"] == 4
        assert stale_response.status_code == 409

    asyncio.run(run())


def test_multipart_api_accepts_department_file_and_optional_hall_file(
    workflow,
    monkeypatch,
):
    async def run():
        service, *_ = workflow

        async def resolve_room(_label):
            return PydanticObjectId()

        monkeypatch.setattr(service, "_resolve_active_room", resolve_room)
        app = FastAPI()
        app.include_router(router, prefix="/api/v1")
        app.state.allocation_import_service = service
        register_exception_handlers(app)
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.post(
                "/api/v1/allocation-imports",
                data={
                    "department_id": str(PydanticObjectId()),
                    "academic_term_id": str(PydanticObjectId()),
                },
                files={
                    "department_file": (
                        "department.csv",
                        b"Course Name,Course Code,Teacher,Credits\n"
                        b"Programming,CS101,Dr X,3\n",
                        "text/csv",
                    ),
                    "hall_file": (
                        "halls.csv",
                        b"Course Code,Hall Number\nCS101,SCI-101\n",
                        "text/csv",
                    ),
                },
            )
            assert response.status_code == 201
            import_id = response.json()["id"]
            preview = await client.get(
                f"/api/v1/allocation-imports/{import_id}/preview"
            )

        assert preview.status_code == 200
        assert len(preview.json()["items"]) == 1
        assert preview.json()["items"][0]["room_label"] == "SCI-101"
        assert response.json()["original_filename"] == "department.csv"
        assert response.json()["hall_original_filename"] == "halls.csv"
        assert response.json()["hall_content_sha256"]

    asyncio.run(run())


def test_multipart_api_rejects_missing_department_file(workflow):
    async def run():
        service, *_ = workflow
        app = FastAPI()
        app.include_router(router, prefix="/api/v1")
        app.state.allocation_import_service = service
        register_exception_handlers(app)
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.post(
                "/api/v1/allocation-imports",
                data={
                    "department_id": str(PydanticObjectId()),
                    "academic_term_id": str(PydanticObjectId()),
                },
            )

        assert response.status_code == 422
        assert "department allocation file is required" in response.json()["detail"]

    asyncio.run(run())


def test_upload_request_body_limit_is_checked_before_form_parsing():
    async def run():
        app = FastAPI()
        app.add_middleware(
            AllocationUploadSizeLimitMiddleware,
            upload_path="/api/v1/allocation-imports",
            max_file_bytes=1,
            multipart_overhead_bytes=0,
        )

        @app.post("/api/v1/allocation-imports")
        async def receive_upload(request: Request):
            return {"size": len(await request.body())}

        register_exception_handlers(app)
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.post(
                "/api/v1/allocation-imports",
                content=b"larger than the configured maximum",
            )
        assert response.status_code == 413

    asyncio.run(run())


def test_upload_request_body_limit_allows_two_file_budget():
    async def run():
        app = FastAPI()
        app.add_middleware(
            AllocationUploadSizeLimitMiddleware,
            upload_path="/api/v1/allocation-imports",
            max_file_bytes=1,
            max_file_count=2,
            multipart_overhead_bytes=0,
        )

        @app.post("/api/v1/allocation-imports")
        async def receive_upload(request: Request):
            return {"size": len(await request.body())}

        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
        ) as client:
            response = await client.post(
                "/api/v1/allocation-imports",
                content=b"12",
            )

        assert response.status_code == 200
        assert response.json()["size"] == 2

    asyncio.run(run())


def test_database_failure_removes_stored_source_file(workflow, monkeypatch):
    async def run():
        service, *_ = workflow

        async def fail_insert(_document, **_kwargs):
            from pymongo.errors import PyMongoError

            raise PyMongoError("synthetic database failure")

        monkeypatch.setattr(TimetableImport, "insert", fail_insert)
        with pytest.raises(AllocationImportServiceError) as error:
            await service.upload(
                _upload(),
                department_id=PydanticObjectId(),
                academic_term_id=PydanticObjectId(),
            )

        assert error.value.status_code == 503
        assert list(service.storage.directory.iterdir()) == []

    asyncio.run(run())
