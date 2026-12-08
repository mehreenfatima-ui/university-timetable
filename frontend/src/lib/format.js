export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"];
export const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");
export const dayLabel = (d) => cap(d || "");
export function minToTime(m) {
  if (m === null || m === undefined) return "—";
  const h = Math.floor(m / 60);
  const mm = String(m % 60).padStart(2, "0");
  return `${String(h).padStart(2, "0")}:${mm}`;
}
export function timeToMin(t) {
  const [h, m] = String(t).split(":").map(Number);
  return h * 60 + (m || 0);
}
export const shortId = (id) => (id ? `${String(id).slice(0, 6)}…${String(id).slice(-4)}` : "—");
export function fmtDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}
export const humanize = (s) => (s ? String(s).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) : "—");
export function actorLabel(a) {
  if (!a) return "—";
  return a.actor_id ? `${a.actor_id}${a.actor_type ? ` (${a.actor_type})` : ""}` : "—";
}
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
