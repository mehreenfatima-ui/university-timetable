"""Course and subject matching between department and Hall allocation records."""

import re
from dataclasses import dataclass
from enum import StrEnum
from typing import Generic, TypeVar


DepartmentRecordT = TypeVar("DepartmentRecordT")
HallRecordT = TypeVar("HallRecordT")
RecordT = TypeVar("RecordT")


class AllocationMatchMethod(StrEnum):
    COURSE_CODE = "COURSE_CODE"
    SUBJECT_NAME = "SUBJECT_NAME"


class AllocationRecordRole(StrEnum):
    DEPARTMENT = "department"
    HALL = "hall"


@dataclass(frozen=True)
class AllocationMatchRecord(Generic[RecordT]):
    record: RecordT
    course_code: str | None
    subject_name: str | None


@dataclass(frozen=True)
class AllocationMatchIssue:
    code: str
    message: str
    record_role: AllocationRecordRole
    record: object


@dataclass(frozen=True)
class DepartmentHallMatch(Generic[DepartmentRecordT, HallRecordT]):
    department_record: DepartmentRecordT
    hall_record: HallRecordT | None
    method: AllocationMatchMethod | None
    warnings: tuple[AllocationMatchIssue, ...] = ()
    errors: tuple[AllocationMatchIssue, ...] = ()


@dataclass(frozen=True)
class AllocationMatchResult(Generic[DepartmentRecordT, HallRecordT]):
    department_matches: tuple[
        DepartmentHallMatch[DepartmentRecordT, HallRecordT], ...
    ]
    unmatched_department_records: tuple[DepartmentRecordT, ...]
    unmatched_hall_records: tuple[HallRecordT, ...]
    warnings: tuple[AllocationMatchIssue, ...]
    errors: tuple[AllocationMatchIssue, ...]


def match_allocation_records(
    department_records: tuple[AllocationMatchRecord[DepartmentRecordT], ...]
    | list[AllocationMatchRecord[DepartmentRecordT]],
    hall_records: tuple[AllocationMatchRecord[HallRecordT], ...]
    | list[AllocationMatchRecord[HallRecordT]],
) -> AllocationMatchResult[DepartmentRecordT, HallRecordT]:
    """Match Hall records to every department row without dropping either side."""
    hall_by_code: dict[str, list[int]] = {}
    hall_by_name: dict[str, list[int]] = {}
    errors: list[AllocationMatchIssue] = []

    for index, hall_record in enumerate(hall_records):
        course_code = _normalize_course_code(hall_record.course_code)
        subject_name = _normalize_subject_name(hall_record.subject_name)
        if course_code is None and subject_name is None:
            errors.append(
                AllocationMatchIssue(
                    code="missing_match_identifier",
                    message=(
                        "Hall record must contain a Course Code or Subject Name "
                        "to be matched."
                    ),
                    record_role=AllocationRecordRole.HALL,
                    record=hall_record.record,
                )
            )
            continue
        if course_code is not None:
            hall_by_code.setdefault(course_code, []).append(index)
        if subject_name is not None:
            hall_by_name.setdefault(subject_name, []).append(index)

    department_matches: list[
        DepartmentHallMatch[DepartmentRecordT, HallRecordT]
    ] = []
    unmatched_department_records: list[DepartmentRecordT] = []
    matched_hall_indexes: set[int] = set()
    warnings: list[AllocationMatchIssue] = []

    for department_record in department_records:
        course_code = _normalize_course_code(department_record.course_code)
        subject_name = _normalize_subject_name(department_record.subject_name)
        if course_code is None and subject_name is None:
            issue = AllocationMatchIssue(
                code="missing_match_identifier",
                message=(
                    "Department record must contain a Course Code or Subject "
                    "Name to be matched."
                ),
                record_role=AllocationRecordRole.DEPARTMENT,
                record=department_record.record,
            )
            errors.append(issue)
            department_matches.append(
                DepartmentHallMatch(
                    department_record=department_record.record,
                    hall_record=None,
                    method=None,
                    errors=(issue,),
                )
            )
            unmatched_department_records.append(department_record.record)
            continue

        code_matches = hall_by_code.get(course_code, []) if course_code else []
        if code_matches:
            if len(code_matches) == 1:
                hall_index = code_matches[0]
                matched_hall_indexes.add(hall_index)
                department_matches.append(
                    DepartmentHallMatch(
                        department_record=department_record.record,
                        hall_record=hall_records[hall_index].record,
                        method=AllocationMatchMethod.COURSE_CODE,
                    )
                )
            else:
                issue = AllocationMatchIssue(
                    code="ambiguous_course_code_match",
                    message=(
                        "More than one Hall record has this normalized Course "
                        "Code; no Hall record was assigned."
                    ),
                    record_role=AllocationRecordRole.DEPARTMENT,
                    record=department_record.record,
                )
                errors.append(issue)
                department_matches.append(
                    DepartmentHallMatch(
                        department_record=department_record.record,
                        hall_record=None,
                        method=None,
                        errors=(issue,),
                    )
                )
                unmatched_department_records.append(department_record.record)
            continue

        fallback_matches = [
            index
            for index in hall_by_name.get(subject_name, [])
            if course_code is None
            or _normalize_course_code(hall_records[index].course_code) is None
        ] if subject_name is not None else []
        if len(fallback_matches) == 1:
            hall_index = fallback_matches[0]
            matched_hall_indexes.add(hall_index)
            issue = AllocationMatchIssue(
                code="subject_name_fallback",
                message=(
                    "Matched by normalized Subject Name because Course Code "
                    "was missing from one of the records."
                ),
                record_role=AllocationRecordRole.DEPARTMENT,
                record=department_record.record,
            )
            warnings.append(issue)
            department_matches.append(
                DepartmentHallMatch(
                    department_record=department_record.record,
                    hall_record=hall_records[hall_index].record,
                    method=AllocationMatchMethod.SUBJECT_NAME,
                    warnings=(issue,),
                )
            )
        elif len(fallback_matches) > 1:
            issue = AllocationMatchIssue(
                code="ambiguous_subject_name_match",
                message=(
                    "More than one Hall record is eligible for this normalized "
                    "Subject Name; no Hall record was assigned."
                ),
                record_role=AllocationRecordRole.DEPARTMENT,
                record=department_record.record,
            )
            errors.append(issue)
            department_matches.append(
                DepartmentHallMatch(
                    department_record=department_record.record,
                    hall_record=None,
                    method=None,
                    errors=(issue,),
                )
            )
            unmatched_department_records.append(department_record.record)
        else:
            department_matches.append(
                DepartmentHallMatch(
                    department_record=department_record.record,
                    hall_record=None,
                    method=None,
                )
            )
            unmatched_department_records.append(department_record.record)

    unmatched_hall_records = tuple(
        hall_record.record
        for index, hall_record in enumerate(hall_records)
        if index not in matched_hall_indexes
    )
    return AllocationMatchResult(
        department_matches=tuple(department_matches),
        unmatched_department_records=tuple(unmatched_department_records),
        unmatched_hall_records=unmatched_hall_records,
        warnings=tuple(warnings),
        errors=tuple(errors),
    )


def _normalize_course_code(value: str | None) -> str | None:
    if value is None:
        return None
    normalized = re.sub(r"\s+", "", value).casefold()
    return normalized or None


def _normalize_subject_name(value: str | None) -> str | None:
    if value is None:
        return None
    normalized = re.sub(r"\s+", " ", value).strip().casefold()
    return normalized or None
