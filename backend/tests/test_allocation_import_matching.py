import pytest

from app.services.allocation_import.matching import (
    AllocationMatchMethod,
    AllocationMatchRecord,
    match_allocation_records,
)


def _record(record, course_code=None, subject_name=None):
    return AllocationMatchRecord(
        record=record,
        course_code=course_code,
        subject_name=subject_name,
    )


def test_exact_course_code_match():
    department = _record("department-1", "CS201", "Programming")
    hall = _record("hall-1", "CS201", "Different title")

    result = match_allocation_records([department], [hall])

    match = result.department_matches[0]
    assert match.department_record == "department-1"
    assert match.hall_record == "hall-1"
    assert match.method == AllocationMatchMethod.COURSE_CODE
    assert result.warnings == ()
    assert result.errors == ()


def test_course_code_matching_normalizes_case_and_whitespace():
    result = match_allocation_records(
        [_record("department-1", " cs 201 ")],
        [_record("hall-1", "CS201")],
    )

    assert result.department_matches[0].hall_record == "hall-1"
    assert result.department_matches[0].method == AllocationMatchMethod.COURSE_CODE


@pytest.mark.parametrize(
    ("department_code", "hall_code"),
    ((None, "CS201"), ("CS201", None)),
)
def test_subject_name_fallback_warns_when_either_course_code_is_missing(
    department_code,
    hall_code,
):
    result = match_allocation_records(
        [_record("department-1", department_code, " Data   Structures ")],
        [_record("hall-1", hall_code, "data structures")],
    )

    match = result.department_matches[0]
    assert match.hall_record == "hall-1"
    assert match.method == AllocationMatchMethod.SUBJECT_NAME
    assert len(match.warnings) == 1
    assert match.warnings[0].code == "subject_name_fallback"
    assert result.warnings == match.warnings


def test_different_course_codes_do_not_fall_back_to_identical_subject_names():
    result = match_allocation_records(
        [_record("department-1", "CS201", "Programming")],
        [_record("hall-1", "CS202", "Programming")],
    )

    assert result.department_matches[0].hall_record is None
    assert result.department_matches[0].method is None
    assert result.unmatched_department_records == ("department-1",)
    assert result.unmatched_hall_records == ("hall-1",)
    assert result.errors == ()


def test_missing_course_code_and_subject_name_returns_validation_errors():
    result = match_allocation_records(
        [_record("department-1")],
        [_record("hall-1")],
    )

    assert result.department_matches[0].hall_record is None
    assert result.unmatched_department_records == ("department-1",)
    assert result.unmatched_hall_records == ("hall-1",)
    assert {issue.record_role.value for issue in result.errors} == {
        "department",
        "hall",
    }
    assert all(issue.code == "missing_match_identifier" for issue in result.errors)


def test_duplicate_hall_course_codes_are_reported_as_ambiguous():
    result = match_allocation_records(
        [_record("department-1", "CS201", "Programming")],
        [
            _record("hall-1", "CS201", "Programming"),
            _record("hall-2", " cs 201 ", "Programming"),
        ],
    )

    assert result.department_matches[0].hall_record is None
    assert result.department_matches[0].errors[0].code == (
        "ambiguous_course_code_match"
    )
    assert result.unmatched_department_records == ("department-1",)
    assert result.unmatched_hall_records == ("hall-1", "hall-2")


def test_duplicate_department_course_codes_can_share_one_hall_record():
    result = match_allocation_records(
        [
            _record("department-section-a", "CS201", "Programming"),
            _record("department-section-b", "cs201", "Programming"),
        ],
        [_record("hall-1", "CS201", "Programming")],
    )

    assert [match.hall_record for match in result.department_matches] == [
        "hall-1",
        "hall-1",
    ]
    assert all(
        match.method == AllocationMatchMethod.COURSE_CODE
        for match in result.department_matches
    )
    assert result.unmatched_department_records == ()
    assert result.unmatched_hall_records == ()


def test_ambiguous_subject_name_fallback_does_not_choose_a_hall_record():
    result = match_allocation_records(
        [_record("department-1", subject_name="Algorithms")],
        [
            _record("hall-1", subject_name="Algorithms"),
            _record("hall-2", subject_name=" algorithms "),
        ],
    )

    assert result.department_matches[0].hall_record is None
    assert result.department_matches[0].errors[0].code == (
        "ambiguous_subject_name_match"
    )
    assert result.unmatched_department_records == ("department-1",)
    assert result.unmatched_hall_records == ("hall-1", "hall-2")


def test_unmatched_department_record_is_preserved_as_unassigned():
    result = match_allocation_records(
        [
            _record("department-matched", "CS201"),
            _record("department-unmatched", "CS202"),
        ],
        [_record("hall-1", "CS201")],
    )

    assert [match.department_record for match in result.department_matches] == [
        "department-matched",
        "department-unmatched",
    ]
    assert result.department_matches[1].hall_record is None
    assert result.unmatched_department_records == ("department-unmatched",)


def test_unmatched_hall_record_is_reported_but_not_added_as_department_subject():
    result = match_allocation_records(
        [_record("department-1", "CS201")],
        [
            _record("hall-matched", "CS201"),
            _record("hall-only", "CS999"),
        ],
    )

    assert len(result.department_matches) == 1
    assert result.department_matches[0].department_record == "department-1"
    assert result.unmatched_hall_records == ("hall-only",)
    assert "hall-only" not in {
        match.department_record for match in result.department_matches
    }
