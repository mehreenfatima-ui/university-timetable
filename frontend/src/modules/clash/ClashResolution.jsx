import { useCallback, useEffect, useMemo, useState } from "react";
import { applyResolution, createSuggestions, listOptions, selectOption } from "../../api/endpoints.js";
import { Badge, ConfirmDialog, EmptyState, ErrorBox, Modal, Spinner } from "../../components/ui.jsx";
import { useToast } from "../../components/Toast.jsx";
import { candidatesFor, loadVersion } from "../../lib/clashMatch.js";
import { dayLabel, humanize, minToTime } from "../../lib/format.js";

// Clash resolution is a separate workflow: generate -> review -> select -> apply.
export default function ClashResolution({ report, names, ttName, onClose, onNavigate }) {
  const toast = useToast();
  const involved = useMemo(() => {
    const ids = new Set(report.conflicts.flatMap((c) => c.entries.map((e) => e.timetable_id)));
    return report.participants.filter((p) => ids.has(p.timetable_id));
  }, [report]);
  const [tid, setTid] = useState(involved[0]?.timetable_id || "");
  const [options, setOptions] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [originals, setOriginals] = useState({}); // source_entry_id -> entry
  const [confirm, setConfirm] = useState(null);
  const [applied, setApplied] = useState(null);

  // map backend entry ids to saved entries (for the "original schedule" side)
  const locate = useCallback(async (opts) => {
    const found = {};
    for (const o of opts) for (const ch of o.changes) {
      if (found[ch.source_entry_id]) continue;
      for (const c of report.conflicts) {
        const link = c.entries.find((e) => e.entry_id === ch.source_entry_id);
        if (!link) continue;
        try {
          const v = await loadVersion(link.timetable_id, link.version_id);
          const sameLink = c.entries.filter((e) => e.timetable_id === link.timetable_id);
          const idx = sameLink.findIndex((e) => e.entry_id === ch.source_entry_id);
          const cands = candidatesFor(v, c);
          found[ch.source_entry_id] = cands[idx] || cands[0] || null;
        } catch { /* leave unresolved */ }
        break;
      }
    }
    setOriginals(found);
  }, [report]);

  const refresh = useCallback(async () => {
    if (!tid) return;
    setBusy("load"); setError("");
    try { const o = await listOptions(report.session_id, tid); setOptions(o); await locate(o); }
    catch (e) { setOptions([]); if (e.status !== 404) setError(e.message); } finally { setBusy(""); }
  }, [report.session_id, tid, locate]);
  useEffect(() => { setOptions(null); setApplied(null); refresh(); }, [tid]); // eslint-disable-line

  async function generate() {
    setBusy("gen"); setError("");
    try {
      const r = await createSuggestions(report.session_id, tid);
      toast(r.suggestions_created ? `${r.suggestions_created} suggestion(s) generated.` : "No policy-valid suggestions could be generated.", r.suggestions_created ? "success" : "error");
      await refresh();
    } catch (e) { setError(e.message); } finally { setBusy(""); }
  }
  async function select(o) {
    setBusy(o.option_id); setError("");
    try { await selectOption(report.session_id, o.option_id, tid); toast(`Option ${o.option_number} selected. Review it, then apply.`); await refresh(); }
    catch (e) { setError(e.message); } finally { setBusy(""); }
  }
  async function apply() {
    setBusy("apply"); setError("");
    try {
      const r = await applyResolution(report.session_id, tid);
      setApplied(r); setConfirm(null);
      toast(`Resolution applied as new version V${r.timetable_version_number}.`);
      await refresh();
    } catch (e) { setError(e.message); setConfirm(null); } finally { setBusy(""); }
  }
  const selected = options?.find((o) => o.status === "selected");
  const sched = (e) => e ? `${dayLabel(e.day_of_week)} ${minToTime(e.start_minute)}–${minToTime(e.end_minute)}${e.room_id ? " · " + names.room(e.room_id) : ""}` : "Original entry not located";

  return (
    <Modal wide title="Clash Resolution" onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <p className="muted">Suggestions are proposals only. Nothing changes until you select an option and apply it; applying creates a new immutable clash-resolved version of the chosen timetable.</p>
      {involved.length === 0 ? <EmptyState title="No timetable is involved in a conflict" /> : (
        <>
          <label className="field">Timetable to resolve
            <select value={tid} onChange={(e) => setTid(e.target.value)}>{involved.map((p) => <option key={p.timetable_id} value={p.timetable_id}>{ttName(p.timetable_id)}</option>)}</select></label>
          <div className="row gap"><button className="btn primary" onClick={generate} disabled={!!busy}>{busy === "gen" ? "Generating…" : "Generate suggestions"}</button>
            <button className="btn" onClick={refresh} disabled={!!busy}>Reload options</button></div>
          <ErrorBox error={error} />
          {(busy === "load" || options === null) && <Spinner />}
          {applied && <div className="alert ok"><div><b>Applied.</b> New version V{applied.timetable_version_number} was created for this timetable. Re-run detection to confirm the clashes are gone, or open Version History.
            <div className="row gap"><button className="btn small" onClick={() => onNavigate("history", applied.timetable_id)}>Open version history</button></div></div></div>}
          {options && options.length === 0 && busy !== "load" && <EmptyState title="No suggestions yet">Click “Generate suggestions” to ask the backend for policy-valid moves.</EmptyState>}
          {options?.map((o) => (
            <div key={o.option_id} className={`option ${o.status === "selected" ? "sel" : ""}`}>
              <div className="row between"><h4>Option {o.option_number}</h4><Badge tone={o.status === "selected" ? "green" : o.status === "applied" ? "blue" : "grey"}>{humanize(o.status)}</Badge></div>
              {o.explanation && <p>{o.explanation}</p>}
              <p className="muted small">Resolves {o.conflict_ids.length} conflict(s) · baseline version applies to the current detection session.</p>
              <DataTableLite>
                <thead><tr><th>Operation</th><th>Original schedule</th><th>Suggested schedule</th></tr></thead>
                <tbody>{o.changes.map((ch) => (
                  <tr key={ch.change_id}><td>{humanize(ch.operation)}</td><td>{sched(originals[ch.source_entry_id])}
                    {originals[ch.source_entry_id] && <div className="muted small">{names.offering(originals[ch.source_entry_id].course_offering_id)}</div>}</td>
                    <td className="changed">{ch.new_day_of_week ? dayLabel(ch.new_day_of_week) : dayLabel(originals[ch.source_entry_id]?.day_of_week)} {minToTime(ch.new_start_minute ?? originals[ch.source_entry_id]?.start_minute)}–{minToTime(ch.new_end_minute ?? originals[ch.source_entry_id]?.end_minute)}
                      {(ch.new_room_id || originals[ch.source_entry_id]?.room_id) ? ` · ${names.room(ch.new_room_id || originals[ch.source_entry_id]?.room_id)}` : ""}</td></tr>))}</tbody>
              </DataTableLite>
              <div className="row gap end">
                {o.status !== "selected" && <button className="btn" disabled={!!busy || !!applied} onClick={() => select(o)}>{busy === o.option_id ? "Selecting…" : "Select this option"}</button>}
                {o.status === "selected" && <button className="btn primary" disabled={!!busy} onClick={() => setConfirm(o)}>Apply selected option</button>}
              </div>
            </div>
          ))}
        </>
      )}
      {confirm && (
        <ConfirmDialog title="Apply this resolution?" confirmLabel="Apply & create new version" busy={busy === "apply"} onCancel={() => setConfirm(null)} onConfirm={apply}>
          <p>Option {confirm.option_number} will be applied to <b>{ttName(tid)}</b>. The backend re-runs clash detection first, then saves a <b>new immutable version</b>; earlier versions stay unchanged.</p>
          <p className="muted small">{confirm.changes.length} change(s) will be made.</p>
        </ConfirmDialog>
      )}
      {selected && null}
    </Modal>
  );
}
const DataTableLite = ({ children }) => <div className="table-wrap"><table className="data">{children}</table></div>;
