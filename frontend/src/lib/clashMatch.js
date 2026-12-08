// The clash report links each conflict to timetable entries by database entry id,
// while the history API identifies entries by entry_key. To show course / teacher
// / room details we load the referenced version and locate the entry that is on
// the conflict's weekday, overlaps its window and uses the conflicting resource.
import { getVersion } from "../api/endpoints.js";

const versionCache = new Map();
export function loadVersion(timetableId, versionId) {
  const k = versionId;
  if (!versionCache.has(k)) {
    versionCache.set(k, getVersion(timetableId, versionId).catch((e) => { versionCache.delete(k); throw e; }));
  }
  return versionCache.get(k);
}

function usesResource(entry, conflict) {
  const id = conflict.resource_id;
  switch (conflict.resource_type) {
    case "section": return entry.section_id === id;
    case "faculty": return entry.faculty_ids.includes(id);
    case "room": return entry.room_id === id;
    default: return (entry.other_resource_ids || []).includes(id);
  }
}

export function candidatesFor(version, conflict) {
  return version.entries.filter((e) =>
    e.day_of_week === conflict.day_of_week &&
    e.start_minute < conflict.end_minute && e.end_minute > conflict.start_minute &&
    usesResource(e, conflict));
}

// Returns [{link, entry|null, ambiguous}] aligned with conflict.entries.
export async function resolveConflictEntries(conflict) {
  const taken = new Set();
  const out = [];
  for (const link of conflict.entries) {
    try {
      const version = await loadVersion(link.timetable_id, link.version_id);
      const cands = candidatesFor(version, conflict).filter((e) => !taken.has(e.entry_key));
      const entry = cands[0] || null;
      if (entry) taken.add(entry.entry_key);
      out.push({ link, entry, ambiguous: cands.length > 1, version });
    } catch (error) {
      out.push({ link, entry: null, error: error.message });
    }
  }
  return out;
}
