// The backend importer keeps parsed labels (program, section, course, teacher,
// room) as text; confirmation requires canonical catalog IDs on every row.
// This helper finds-or-creates those catalog records through the real catalog
// API and returns the per-row ID changes to PATCH. It only runs when the user
// clicks "Map rows to catalog" after reviewing the plan.
import { createCatalog, listCatalog } from "../api/endpoints.js";
import { invalidateCatalog } from "./catalog.jsx";

const up = (s) => String(s || "").trim().toUpperCase();
const key = (...p) => p.map((x) => String(x ?? "").toLowerCase()).join("|");
const compCode = (r) => up(r.component_code || (r.component_type ? r.component_type : "THEORY"));

export async function loadCatalogState(departmentId, termId) {
  const [programs, sections, courses, offerings, faculty, rooms] = await Promise.all([
    listCatalog("programs", { department_id: departmentId }),
    listCatalog("sections", { academic_term_id: termId }),
    listCatalog("courses"),
    listCatalog("course-offerings"),
    listCatalog("faculty"),
    listCatalog("rooms"),
  ]);
  return { programs, sections, courses, offerings, faculty, rooms };
}

export function planMapping(rows, cat, departmentId, termId) {
  const programs = new Map(cat.programs.map((p) => [up(p.code), p]));
  const sections = new Map(cat.sections.map((s) => [key(s.program_id, s.semester_number, s.section_code), s]));
  const courses = new Map(cat.courses.map((c) => [up(c.course_code), c]));
  const faculty = new Map();
  cat.faculty.forEach((f) => {
    faculty.set(up(f.employee_code), f);
    faculty.set(key(f.given_name, f.family_name), f);
    faculty.set(key(`${f.given_name} ${f.family_name}`), f);
  });
  const rooms = new Map(cat.rooms.map((r) => [r.room_identity_key, r]));
  const need = { programs: new Map(), sections: new Map(), courses: new Map(), faculty: new Map(), rooms: new Map() };
  for (const r of rows) {
    const pc = up(r.program_label);
    if (pc && !programs.has(pc)) need.programs.set(pc, r.program_label.trim());
    if (r.course_code && !courses.has(up(r.course_code))) need.courses.set(up(r.course_code), r.course_name || r.course_code);
    for (const t of r.teacher_labels || []) {
      const label = t.trim();
      if (label && !faculty.has(up(label)) && !faculty.has(key(label))) need.faculty.set(key(label), label);
    }
    const rl = (r.room_label || "").trim();
    if (rl && !r.specific_room_id && !rooms.has(rl.toLowerCase())) need.rooms.set(rl.toLowerCase(), { label: rl, lab: r.component_type === "lab", enrollment: r.enrollment });
  }
  return {
    counts: {
      programs: need.programs.size, courses: need.courses.size, faculty: need.faculty.size, rooms: need.rooms.size,
    },
    need, departmentId, termId,
  };
}

function employeeCode(label, used) {
  const base = up(label).replace(/[^A-Z0-9]+/g, "").slice(0, 10) || "FAC";
  let code = base;
  let i = 1;
  while (used.has(code)) code = `${base}${i++}`;
  used.add(code);
  return code;
}

export async function applyMapping(rows, cat, plan, onProgress = () => {}) {
  const { departmentId, termId } = plan;
  const programs = new Map(cat.programs.map((p) => [up(p.code), p]));
  const sections = new Map(cat.sections.map((s) => [key(s.program_id, s.semester_number, s.section_code), s]));
  const courses = new Map(cat.courses.map((c) => [up(c.course_code), c]));
  const usedCodes = new Set(cat.faculty.map((f) => up(f.employee_code)));
  const faculty = new Map();
  cat.faculty.forEach((f) => {
    faculty.set(up(f.employee_code), f);
    faculty.set(key(`${f.given_name} ${f.family_name}`), f);
  });
  const rooms = new Map(cat.rooms.map((r) => [r.room_identity_key, r]));
  const offerings = new Map(cat.offerings.map((o) => [key(o.section_id, o.course_id, o.component_code), o]));

  onProgress("Programs");
  for (const [code, label] of plan.need.programs) {
    const p = await createCatalog("programs", { department_id: departmentId, code, name: label, normal_duration_semesters: 8 });
    programs.set(code, p);
  }
  onProgress("Courses");
  for (const [code, title] of plan.need.courses) courses.set(code, await createCatalog("courses", { course_code: code, title }));
  onProgress("Faculty");
  for (const [k, label] of plan.need.faculty) {
    const parts = label.split(/\s+/);
    const f = await createCatalog("faculty", {
      employee_code: employeeCode(label, usedCodes), given_name: parts[0], family_name: parts.slice(1).join(" ") || "-", department_id: departmentId,
    });
    faculty.set(k, f);
  }
  onProgress("Rooms");
  for (const [k, info] of plan.need.rooms) {
    const room = await createCatalog("rooms", {
      room_identity_key: k, room_code: info.label.toUpperCase(), room_type: info.lab ? "laboratory" : "classroom",
      capacity: Math.max(info.enrollment || 60, 1), default_allocation_policy: "shared", department_id: departmentId,
    });
    await createCatalog("room-allocations", {
      room_id: room.id, academic_term_id: termId, allocation_key: `sto-${room.room_code}`.toLowerCase(),
      scope_key: `department:${departmentId}`, allocation_policy: "shared", weekdays: ["monday", "tuesday", "wednesday", "thursday", "friday"],
      start_minute: 480, end_minute: 960, department_id: departmentId,
    });
    rooms.set(k, room);
  }

  onProgress("Sections & offerings");
  const changes = [];
  for (const r of rows) {
    const program = programs.get(up(r.program_label));
    const course = courses.get(up(r.course_code));
    if (!program || !course || !r.semester_number || !r.section_label) {
      changes.push({ row: r, patch: null, reason: "Missing program, course code, semester or section label." });
      continue;
    }
    const sk = key(program.id, r.semester_number, up(r.section_label));
    let section = sections.get(sk);
    if (!section) {
      section = await createCatalog("sections", {
        program_id: program.id, academic_term_id: termId, semester_number: r.semester_number, section_code: up(r.section_label),
        student_count: r.enrollment ?? null,
      });
      sections.set(sk, section);
    }
    const teacherIds = [];
    for (const t of r.teacher_labels || []) {
      const f = faculty.get(up(t)) || faculty.get(key(t.trim()));
      if (f && !teacherIds.includes(f.id)) teacherIds.push(f.id);
    }
    const cc = compCode(r);
    const ok = key(section.id, course.id, cc);
    let offering = offerings.get(ok);
    if (!offering) {
      if (!r.weekly_meetings || !r.duration_minutes) {
        changes.push({ row: r, patch: null, reason: "Set weekly meetings and duration (minutes) first." });
        continue;
      }
      offering = await createCatalog("course-offerings", {
        section_id: section.id, course_id: course.id, component_code: cc,
        meeting_requirements: [{ component_code: cc, weekly_meetings: r.weekly_meetings, duration_minutes: r.duration_minutes }],
        instructor_ids: teacherIds, expected_enrollment: r.enrollment ?? null,
      });
      offerings.set(ok, offering);
    }
    const patch = {
      program_id: program.id, section_id: section.id, course_id: course.id, course_offering_id: offering.id, teacher_ids: teacherIds,
    };
    const room = r.specific_room_id ? null : rooms.get((r.room_label || "").trim().toLowerCase());
    if (room) patch.specific_room_id = room.id;
    changes.push({ row: r, patch });
  }
  ["programs", "sections", "courses", "course-offerings", "faculty", "rooms", "room-allocations"].forEach(invalidateCatalog);
  return changes;
}
