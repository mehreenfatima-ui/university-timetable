import { useCallback, useEffect, useMemo, useState } from "react";
import { createClashSession, getClashReport, listVersions } from "../../api/endpoints.js";
import { Badge, Card, ConfirmDialog, EmptyState, ErrorBox, Modal, Spinner } from "../../components/ui.jsx";
import { useToast } from "../../components/Toast.jsx";
import { useCatalog } from "../../lib/catalog.jsx";
import { fmtDateTime, humanize, shortId } from "../../lib/format.js";
import { listTimetables, removeTimetable, saveTimetable } from "../../lib/registry.js";
import ClashReport from "./ClashReport.jsx";

const SESS_KEY = "sto.clash.sessions.v1";
const readSessions = () => { try { return JSON.parse(localStorage.getItem(SESS_KEY) || "[]"); } catch { return []; } };

function useRegistry() {
  const [items, setItems] = useState(listTimetables());
  useEffect(() => {
    const h = () => setItems(listTimetables());
    window.addEventListener("sto-registry", h);
    return () => window.removeEventListener("sto-registry", h);
  }, []);
  return items;
}

export default function ClashModule({ onNavigate }) {
  const toast = useToast();
  const { data: cat, names } = useCatalog(["departments", "academic-terms", "course-offerings", "courses", "faculty", "rooms", "sections", "programs"]);
  const registry = useRegistry();
  const [sessionName, setSessionName] = useState("");
  const [termId, setTermId] = useState("");
  const [versions, setVersions] = useState({}); // timetableId -> {list|error|loading}
  const [picked, setPicked] = useState({}); // timetableId -> versionId
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [sessions, setSessions] = useState(readSessions());
  const [adding, setAdding] = useState(false);

  const termIds = useMemo(() => [...new Set(registry.map((t) => t.academic_term_id).filter(Boolean))], [registry]);
  useEffect(() => { if (!termId && termIds.length) setTermId(termIds[0]); }, [termIds, termId]);
  const visible = registry.filter((t) => t.academic_term_id === termId);

  const loadVers = useCallback(async (tid) => {
    setVersions((v) => ({ ...v, [tid]: { loading: true } }));
    try {
      const list = (await listVersions(tid)).sort((a, b) => a.version_number - b.version_number);
      setVersions((v) => ({ ...v, [tid]: { list } }));
    } catch (e) { setVersions((v) => ({ ...v, [tid]: { error: e.message } })); }
  }, []);
  useEffect(() => { visible.forEach((t) => { if (!versions[t.timetable_id]) loadVers(t.timetable_id); }); }, [visible.map((t) => t.timetable_id).join(",")]); // eslint-disable-line

  // drop selections that no longer belong to the selected term
  useEffect(() => { setPicked((p) => Object.fromEntries(Object.entries(p).filter(([tid]) => visible.some((t) => t.timetable_id === tid)))); }, [termId]); // eslint-disable-line

  const latest = (tid) => { const l = versions[tid]?.list; return l && l.length ? l[l.length - 1] : null; };
  const toggle = (tid, on) => setPicked((p) => { const n = { ...p }; if (on) { const l = latest(tid); if (l) n[tid] = l.version_id; } else delete n[tid]; return n; });
  const pickedList = Object.entries(picked).map(([tid, vid]) => {
    const t = registry.find((x) => x.timetable_id === tid);
    const v = versions[tid]?.list?.find((x) => x.version_id === vid);
    return { tid, vid, t, v };
  });

  function validate() {
    if (!pickedList.length) return "Select at least one timetable version.";
    if (new Set(pickedList.map((p) => p.vid)).size !== pickedList.length) return "Duplicate versions are not allowed.";
    if (new Set(pickedList.map((p) => p.t?.academic_term_id)).size > 1) return "All selected timetables must belong to the same academic term.";
    if (pickedList.length < 2) return "Select at least two timetables to detect cross-timetable clashes.";
    return "";
  }

  async function run() {
    const v = validate();
    if (v) return setError(v);
    setError(""); setRunning(true);
    try {
      const body = { version_ids: pickedList.map((p) => p.vid) };
      if (sessionName.trim()) body.name = sessionName.trim();
      const created = await createClashSession(body);
      const rep = await getClashReport(created.session_id);
      rememberSession(rep);
      setReport(rep);
      toast(rep.conflicts.length ? `Detection complete: ${rep.conflicts.length} conflict(s) found.` : "Detection complete: no conflicts found.");
    } catch (e) { setError(e.message); } finally { setRunning(false); }
  }
  function rememberSession(rep) {
    const rec = { session_id: rep.session_id, name: rep.name, created_at: rep.created_at, status: rep.status,
      term_id: rep.participants[0]?.academic_term_id, participants: rep.participants.length, conflicts: rep.conflicts.length };
    const next = [rec, ...readSessions().filter((s) => s.session_id !== rec.session_id)].slice(0, 50);
    localStorage.setItem(SESS_KEY, JSON.stringify(next)); setSessions(next);
  }
  async function openSession(id) {
    setLoadingReport(true); setError("");
    try { const rep = await getClashReport(id); rememberSession(rep); setReport(rep); }
    catch (e) { setError(e.message); } finally { setLoadingReport(false); }
  }

  if (report) return <ClashReport report={report} names={names} cat={cat} registry={registry} onBack={() => setReport(null)} onRefresh={() => openSession(report.session_id)} onNavigate={onNavigate} />;

  return (
    <div className="module">
      <div className="page-head"><div><h1>Timetable Clash Detection</h1>
        <p className="muted">Detect scheduling conflicts across saved timetable versions and review conflicting assignments.</p></div></div>
      <Card title="Create New Detection Session" actions={<button className="btn small" onClick={() => setAdding(true)}>+ Add timetable by ID</button>}>
        <div className="grid2">
          <label className="field">Session name (optional)
            <input value={sessionName} maxLength={200} onChange={(e) => setSessionName(e.target.value)} placeholder="Cross-Department Review" /></label>
          <label className="field">Academic term
            <select value={termId} onChange={(e) => setTermId(e.target.value)} disabled={!termIds.length}>
              {!termIds.length && <option value="">No timetables yet</option>}
              {termIds.map((id) => <option key={id} value={id}>{names.term(id)}</option>)}</select></label>
        </div>
        <h4>Select timetable versions</h4>
        <p className="muted small">Pick one saved version from each timetable. Only timetables in the selected term are listed. Detection is read-only.</p>
        {!registry.length ? (
          <EmptyState title="No timetables known to this workspace">The backend has no timetable-list API. Create one in Timetable Generation (it is added automatically), or use “Add timetable by ID”.</EmptyState>
        ) : !visible.length ? <EmptyState title="No timetables in this term" /> : (
          <div className="tt-cards">
            {visible.map((t) => {
              const st = versions[t.timetable_id] || {};
              const on = !!picked[t.timetable_id];
              const last = latest(t.timetable_id);
              return (
                <div key={t.timetable_id} className={`tt-card ${on ? "on" : ""}`}>
                  <label className="check"><input type="checkbox" checked={on} disabled={!last} onChange={(e) => toggle(t.timetable_id, e.target.checked)} /><b>{t.name || t.code}</b></label>
                  <dl className="kv">
                    <dt>Department</dt><dd>{t.department_id ? names.department(t.department_id) : "—"}</dd>
                    <dt>Term</dt><dd>{names.term(t.academic_term_id)}</dd>
                    <dt>Current version</dt><dd>{last ? `V${last.version_number}` : "—"}</dd>
                  </dl>
                  {st.loading && <Spinner label="Loading versions…" />}
                  {st.error && <ErrorBox error={st.error} onRetry={() => loadVers(t.timetable_id)} />}
                  {st.list && (
                    <label className="field small">Saved versions ({st.list.length})
                      <select disabled={!on} value={picked[t.timetable_id] || ""} onChange={(e) => setPicked({ ...picked, [t.timetable_id]: e.target.value })}>
                        {!on && <option value="">Tick to choose a version</option>}
                        {st.list.map((v) => <option key={v.version_id} value={v.version_id}>V{v.version_number} · {humanize(v.change_type)} · {v.entry_count} entries</option>)}
                      </select></label>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <h4>Selected versions</h4>
        {pickedList.length === 0 ? <p className="muted small">Nothing selected yet.</p> : (
          <ul className="selected-list">
            {pickedList.map(({ tid, t, v }) => (
              <li key={tid}><span><b>{t?.name || t?.code}</b> · Version {v ? `V${v.version_number}` : "?"} · {names.term(t?.academic_term_id)}</span>
                <button className="btn small" onClick={() => toggle(tid, false)}>Remove</button></li>
            ))}
          </ul>
        )}
        <ErrorBox error={error} />
        <div className="row gap"><button className="btn primary" disabled={running} onClick={run}>{running ? "Detecting…" : "Run Clash Detection"}</button></div>
        {running && <Spinner label="Backend is checking faculty, room, section and shared-resource overlaps…" />}
      </Card>

      <Card title="Previous Detection Sessions">
        <p className="muted small">The backend has no session-list endpoint, so this list remembers sessions created in this browser; reports are always reloaded live from the backend.</p>
        {loadingReport && <Spinner />}
        {sessions.length === 0 ? <EmptyState title="No sessions yet" /> : (
          <div className="table-wrap"><table className="data">
            <thead><tr><th>Name</th><th>Created</th><th>Term</th><th>Participants</th><th>Conflicts</th><th>Status</th><th /></tr></thead>
            <tbody>{sessions.map((s) => (
              <tr key={s.session_id}><td>{s.name || <span className="muted">Unnamed · {shortId(s.session_id)}</span>}</td><td>{fmtDateTime(s.created_at)}</td>
                <td>{s.term_id ? names.term(s.term_id) : "—"}</td><td className="num">{s.participants}</td>
                <td className="num"><Badge tone={s.conflicts ? "red" : "green"}>{s.conflicts}</Badge></td><td>{humanize(s.status)}</td>
                <td><button className="btn small" onClick={() => openSession(s.session_id)}>View Report</button></td></tr>))}</tbody>
          </table></div>)}
      </Card>
      {adding && <AddTimetable cat={cat} onClose={() => setAdding(false)} onAdded={(t) => { saveTimetable(t); setTermId(t.academic_term_id); setAdding(false); toast("Timetable added."); }} />}
    </div>
  );
}

export function AddTimetable({ cat, onClose, onAdded }) {
  const [id, setId] = useState(""); const [name, setName] = useState(""); const [dept, setDept] = useState(""); const [term, setTerm] = useState("");
  const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  async function add() {
    setBusy(true); setErr("");
    try {
      const vs = await listVersions(id.trim());
      if (!vs.length) throw new Error("This timetable has no saved versions.");
      onAdded({ timetable_id: id.trim(), code: name.trim() || shortId(id.trim()), name: name.trim() || `Timetable ${shortId(id.trim())}`, department_id: dept || null, academic_term_id: term });
    } catch (e) { setErr(e.message); setBusy(false); }
  }
  return (
    <Modal title="Add timetable by ID" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy || !id.trim() || !term} onClick={add}>{busy ? "Checking…" : "Add"}</button></>}>
      <div className="stack">
        <label className="field">Timetable ID<input value={id} onChange={(e) => setId(e.target.value)} className="mono" /></label>
        <label className="field">Display name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. CS Fall 2026" /></label>
        <label className="field">Academic term (not returned by the API — choose the correct one)
          <select value={term} onChange={(e) => setTerm(e.target.value)}><option value="">Select…</option>{(cat["academic-terms"] || []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
        <label className="field">Department (optional)
          <select value={dept} onChange={(e) => setDept(e.target.value)}><option value="">—</option>{(cat.departments || []).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}
