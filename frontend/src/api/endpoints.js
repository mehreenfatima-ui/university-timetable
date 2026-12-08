// Wrappers around the backend routes (see backend/README.md).
import { api } from "./client.js";

/* ---------- Catalog ---------- */
export async function listCatalog(slug, query = {}) {
  // Fetch every page (backend max page_size is 100).
  const items = [];
  let page = 1;
  for (;;) {
    const res = await api.get(`/catalog/${slug}`, { page_size: 100, ...query, page });
    items.push(...res.items);
    if (items.length >= res.total || res.items.length === 0 || page >= 50) break;
    page += 1;
  }
  return items;
}
export const createCatalog = (slug, body) => api.post(`/catalog/${slug}`, body);

/* ---------- Allocation import ---------- */
export function uploadAllocation({ departmentFile, hallFile, departmentId, academicTermId }) {
  const form = new FormData();
  form.append("department_file", departmentFile);
  if (hallFile) form.append("hall_file", hallFile);
  form.append("department_id", departmentId);
  form.append("academic_term_id", academicTermId);
  return api.upload("/allocation-imports", form);
}
export const getImport = (id) => api.get(`/allocation-imports/${id}`);
export async function getAllPreviewRows(id) {
  const rows = [];
  let page = 1;
  let revision = 1;
  for (;;) {
    const res = await api.get(`/allocation-imports/${id}/preview`, { page, page_size: 100 });
    revision = res.current_revision;
    rows.push(...res.items);
    if (rows.length >= res.total || res.items.length === 0 || page >= 200) break;
    page += 1;
  }
  return { rows, revision };
}
export const patchRow = (id, rowId, expected_revision, changes) =>
  api.patch(`/allocation-imports/${id}/rows/${rowId}`, { expected_revision, changes });
export const addRow = (id, expected_revision, row) =>
  api.post(`/allocation-imports/${id}/rows`, { expected_revision, row });
export const deleteRow = (id, rowId, expected_revision) =>
  api.del(`/allocation-imports/${id}/rows/${rowId}`, { expected_revision });
export const validateImport = (id, body) => api.post(`/allocation-imports/${id}/validate`, body);
export const confirmImport = (id, body) => api.post(`/allocation-imports/${id}/confirm`, body);

/* ---------- Generation ---------- */
export const generateAlternatives = (body) => api.post("/generation/alternatives", body);
export const persistRun = (body) => api.post("/generation/alternatives/persist", body);
export const selectAlternative = (runId, alternative_id) =>
  api.post(`/generation/runs/${runId}/select`, { alternative_id });
export const getAdjustmentSemesters = (query) => api.get("/generation/off-day-adjustments/semesters", query);
export const adjustOffDays = (body) => api.post("/generation/off-day-adjustments", body);
export const getAdjustedVersion = (versionId) => api.get(`/generation/off-day-adjustments/versions/${versionId}`);

/* ---------- Clash detection / resolution ---------- */
export const createClashSession = (body) => api.post("/clash-detection/sessions", body);
export const getClashReport = (id) => api.get(`/clash-detection/sessions/${id}`);
export const createSuggestions = (sessionId, timetable_id, max_suggestions = 5) =>
  api.post(`/clash-resolution/sessions/${sessionId}/suggestions`, { timetable_id, max_suggestions });
export const listOptions = (sessionId, timetable_id) =>
  api.get(`/clash-resolution/sessions/${sessionId}/options`, { timetable_id });
export const selectOption = (sessionId, optionId, timetable_id) =>
  api.post(`/clash-resolution/sessions/${sessionId}/options/${optionId}/select`, undefined, { timetable_id });
export const applyResolution = (sessionId, timetable_id) =>
  api.post(`/clash-resolution/sessions/${sessionId}/apply`, undefined, { timetable_id });

/* ---------- Version history ---------- */
export const listVersions = (tid) => api.get(`/timetables/${tid}/versions`);
export const getVersion = (tid, vid) => api.get(`/timetables/${tid}/versions/${vid}`);
export const compareVersions = (tid, from, to) => api.get(`/timetables/${tid}/versions/${from}/compare/${to}`);
export const getProvenance = (tid, vid) => api.get(`/timetables/${tid}/versions/${vid}/provenance`);
export const restoreVersion = (tid, vid) => api.post(`/timetables/${tid}/versions/${vid}/restore`);
