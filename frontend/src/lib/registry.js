// The backend exposes no "list timetables" route, so the browser remembers the
// timetables this workspace created (Smart Adjustment) or that a user added by
// ID. Only IDs and scope labels are stored; all schedule data is read live from
// the backend.
const KEY = "sto.timetables.v1";
const read = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY) || "[]");
  } catch {
    return [];
  }
};
export const listTimetables = () => read();
export function saveTimetable(t) {
  const all = read().filter((x) => x.timetable_id !== t.timetable_id);
  all.unshift({ added_at: new Date().toISOString(), ...t });
  localStorage.setItem(KEY, JSON.stringify(all));
  window.dispatchEvent(new Event("sto-registry"));
}
export function removeTimetable(id) {
  localStorage.setItem(KEY, JSON.stringify(read().filter((x) => x.timetable_id !== id)));
  window.dispatchEvent(new Event("sto-registry"));
}
