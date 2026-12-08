import { useEffect, useState } from "react";
import { listCatalog } from "../api/endpoints.js";

// Lightweight shared cache of catalog collections used to turn IDs into names.
const cache = {};
const inflight = {};
export function loadCatalog(slug, force = false) {
  if (!force && cache[slug]) return Promise.resolve(cache[slug]);
  if (!force && inflight[slug]) return inflight[slug];
  inflight[slug] = listCatalog(slug)
    .then((items) => {
      cache[slug] = items;
      return items;
    })
    .finally(() => delete inflight[slug]);
  return inflight[slug];
}
export const invalidateCatalog = (slug) => delete cache[slug];

const SLUGS = ["departments", "academic-terms", "programs", "sections", "courses", "course-offerings", "faculty", "rooms"];

export function useCatalog(slugs = SLUGS) {
  const [data, setData] = useState({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const key = slugs.join(",");
  useEffect(() => {
    const h = () => setTick((t) => t + 1);
    window.addEventListener("sto-catalog", h);
    return () => window.removeEventListener("sto-catalog", h);
  }, []);
  useEffect(() => {
    let live = true;
    setLoading(true);
    Promise.all(slugs.map((s) => loadCatalog(s).then((items) => [s, items])))
      .then((pairs) => live && setData(Object.fromEntries(pairs)))
      .catch((e) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  const by = (slug) => Object.fromEntries((data[slug] || []).map((x) => [x.id, x]));
  const maps = {
    departments: by("departments"),
    terms: by("academic-terms"),
    programs: by("programs"),
    sections: by("sections"),
    courses: by("courses"),
    offerings: by("course-offerings"),
    faculty: by("faculty"),
    rooms: by("rooms"),
  };
  const names = {
    department: (id) => maps.departments[id]?.name || id,
    term: (id) => maps.terms[id]?.name || id,
    course: (id) => (maps.courses[id] ? `${maps.courses[id].course_code} · ${maps.courses[id].title}` : id),
    courseTitle: (id) => maps.courses[id]?.title || id,
    faculty: (id) => (maps.faculty[id] ? `${maps.faculty[id].given_name} ${maps.faculty[id].family_name}` : id),
    room: (id) => maps.rooms[id]?.room_code || id,
    section: (id) => {
      const s = maps.sections[id];
      if (!s) return id;
      const p = maps.programs[s.program_id]?.code;
      return `${p ? p + " " : ""}${s.section_code}`;
    },
    offering: (id) => {
      const o = maps.offerings[id];
      return o ? names.courseTitle(o.course_id) : id;
    },
    offeringCourseId: (id) => maps.offerings[id]?.course_id,
    offeringCode: (id) => {
      const o = maps.offerings[id];
      return o ? maps.courses[o.course_id]?.course_code || "" : "";
    },
    resource: (type, id) => {
      if (type === "faculty") return names.faculty(id);
      if (type === "room") return names.room(id);
      if (type === "section") return names.section(id);
      return id;
    },
  };
  return { data, maps, names, loading, error };
}
