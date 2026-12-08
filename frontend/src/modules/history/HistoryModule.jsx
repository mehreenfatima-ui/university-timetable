import { useCallback, useEffect, useMemo, useState } from "react";
import { compareVersions, getProvenance, getVersion, listVersions, restoreVersion } from "../../api/endpoints.js";
import { Badge, Card, ConfirmDialog, DataTable, EmptyState, ErrorBox, Spinner, Stat } from "../../components/ui.jsx";
import { useToast } from "../../components/Toast.jsx";
import { useCatalog } from "../../lib/catalog.jsx";
import { actorLabel, dayLabel, fmtDateTime, humanize, minToTime, shortId } from "../../lib/format.js";
import { listTimetables } from "../../lib/registry.js";
import { saveTimetable } from "../../lib/registry.js";
import { AddTimetable } from "../clash/ClashModule.jsx";

const CT = {
  generated: { label: "Generated", tone: "blue" },
  smart_adjusted: { label: "Smart adjusted", tone: "teal" },
  manual: { label: "Manually edited", tone: "orange" },
  clash_resolved: { label: "Clash resolved", tone: "purple" },
  restored: { label: "Restored", tone: "green" },
  imported: { label: "Imported", tone: "grey" },
};
const ct = (k) => CT[k] || { label: humanize(k), tone: "grey" };
const FIELDS = [["semester_number", "Semester"], ["day_of_week", "Weekday"], ["start_minute", "Start"], ["end_minute", "End"], ["faculty_ids", "Faculty"], ["room_id", "Room"], ["other_resource_ids", "Other resources"], ["component_code", "Component"], ["meeting_index", "Meeting"], ["section_id", "Section"], ["course_offering_id", "Course offering"]];

export default function HistoryModule({ focusTimetable }) {
  const toast = useToast();
  const { data: cat, names } = useCatalog(["departments", "academic-terms", "course-offerings", "courses", "faculty", "rooms", "sections", "programs"]);
  const [registry, setRegistry] = useState(listTimetables());
  useEffect(() => { const h = () => setRegistry(listTimetables()); window.addEventListener("sto-registry", h); return () => window.removeEventListener("sto-registry", h); }, []);
  const [tid, setTid] = useState("");
  const [versions, setVersions] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [selId, setSelId] = useState("");
  const [adding, setAdding] = useState(false);

  useEffect(() => { if (focusTimetable && registry.some((t) => t.timetable_id === focusTimetable)) setTid(focusTimetable); }, [focusTimetable, registry]);
  useEffect(() => { if (!tid && registry.length) setTid(registry[0].timetable_id); }, [registry, tid]);

  const load = useCallback(async (keepSel) => {
    if (!tid) return;
    setLoading(true); setError("");
    try {
      const list = (await listVersions(tid)).sort((a, b) => a.version_number - b.version_number);
      setVersions(list);
      setSelId((cur) => (keepSel && list.some((v) => v.version_id === cur) ? cur : list.length ? list[list.length - 1].version_id : ""));
    } catch (e) { setError(e.message); setVersions(null); } finally { setLoading(false); }
  }, [tid]);
  useEffect(() => { setVersions(null); setSelId(""); load(false); }, [tid]); // eslint-disable-line

  const tt = registry.find((t) => t.timetable_id === tid);
  // The API has no "current version" field; versions are append-only and every
  // publish/restore/resolution moves the pointer to the newest one.
  const current = versions?.length ? versions[versions.length - 1] : null;
  const selected = versions?.find((v) => v.version_id === selId);

  return (
    <div className="module">
      <div className="page-head"><div><h1>Timetable Version History</h1>
        <p className="muted">Track timetable changes, compare saved versions, review modification history, and safely restore previous timetable states.</p></div></div>
      <Card title="Timetable" actions={<button className="btn small" onClick={() => setAdding(true)}>+ Add timetable by ID</button>}>
        {!registry.length ? <EmptyState title="No timetables known to this workspace">The backend has no timetable-list API. Timetables created in Timetable Generation appear here automatically; otherwise add one by ID.</EmptyState> : (
          <div className="grid2">
            <label className="field">Select timetable
              <select value={tid} onChange={(e) => setTid(e.target.value)}>{registry.map((t) => <option key={t.timetable_id} value={t.timetable_id}>{t.name || t.code}</option>)}</select></label>
            <dl className="kv">
              <dt>Department</dt><dd>{tt?.department_id ? names.department(tt.department_id) : "—"}</dd>
              <dt>Academic term</dt><dd>{tt?.academic_term_id ? names.term(tt.academic_term_id) : "—"}</dd>
              <dt>Current version</dt><dd>{current ? `V${current.version_number}` : "—"}</dd>
            </dl>
          </div>)}
      </Card>
      <ErrorBox error={error} onRetry={() => load(true)} />
      {loading && <Spinner label="Loading versions…" />}
      {versions && versions.length === 0 && <EmptyState title="This timetable has no saved versions" />}
      {versions && versions.length > 0 && (
        <>
          <Timeline versions={versions} current={current} selId={selId} onSelect={setSelId} />
          {selected && <VersionDetail key={selected.version_id} tid={tid} version={selected} current={current} names={names} cat={cat}
            onRestore={() => { }} onRestored={async (newId) => { await load(false); setSelId(newId); }} versions={versions} toast={toast} />}
          <Compare tid={tid} versions={versions} names={names} />
          {selected && <Provenance key={"p" + selected.version_id} tid={tid} version={selected} versions={versions} />}
        </>
      )}
      {adding && <AddTimetable cat={cat} onClose={() => setAdding(false)} onAdded={(t) => { saveTimetable(t); setTid(t.timetable_id); setAdding(false); }} />}
    </div>
  );
}

function Timeline({ versions, current, selId, onSelect }) {
  return (
    <Card title="Version timeline">
      <ol className="timeline">
        {versions.map((v) => {
          const info = ct(v.change_type);
          const isCur = v.version_id === current?.version_id;
          return (
            <li key={v.version_id} className={`${v.version_id === selId ? "sel" : ""} ${isCur ? "cur" : ""}`}>
              <button onClick={() => onSelect(v.version_id)}>
                <span className={`node ${info.tone}`}>V{v.version_number}</span>
                <span className="tl-body">
                  <span className="row gap wrap"><Badge tone={info.tone}>{info.label}</Badge>{isCur && <Badge tone="navy">Current</Badge>}</span>
                  <span className="muted small">{fmtDateTime(v.created_at)} · {actorLabel(v.created_by)}</span>
                  <span className="small">{v.entry_count} entries · <span className="mono">{shortId(v.snapshot_hash)}</span></span>
                  {(v.parent_version_id || v.source_version_id) && (
                    <span className="muted small">{v.parent_version_id && `parent V${versions.find((x) => x.version_id === v.parent_version_id)?.version_number ?? "?"}`}
                      {v.source_version_id && ` · source V${versions.find((x) => x.version_id === v.source_version_id)?.version_number ?? v.restored_from_version_number ?? "?"}`}</span>)}
                </span>
              </button>
            </li>);
        })}
      </ol>
    </Card>
  );
}

function VersionDetail({ tid, version, current, names, versions, onRestored, toast }) {
  const [full, setFull] = useState(null);
  const [err, setErr] = useState("");
  const [f, setF] = useState({ q: "", semester: "", faculty: "", room: "", day: "" });
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restoreErr, setRestoreErr] = useState("");
  useEffect(() => { let live = true; getVersion(tid, version.version_id).then((v) => live && setFull(v)).catch((e) => live && setErr(e.message)); return () => { live = false; }; }, [tid, version.version_id]);
  const entries = full?.entries || [];
  const vNo = (id) => { const v = versions.find((x) => x.version_id === id); return v ? `V${v.version_number}` : shortId(id); };
  const rows = entries.map((e) => ({ e, course: names.offering(e.course_offering_id), code: names.offeringCode(e.course_offering_id), faculty: e.faculty_ids.map(names.faculty), room: e.room_id ? names.room(e.room_id) : "" }));
  const opts = (fn) => [...new Set(rows.flatMap(fn).filter(Boolean))].sort();
  const shown = rows.filter((r) => (!f.semester || String(r.e.semester_number) === f.semester) && (!f.faculty || r.faculty.includes(f.faculty)) &&
    (!f.room || r.room === f.room) && (!f.day || r.e.day_of_week === f.day) &&
    (!f.q || `${r.course} ${r.code}`.toLowerCase().includes(f.q.toLowerCase())))
    .sort((a, b) => (a.e.semester_number ?? 0) - (b.e.semester_number ?? 0) || a.course.localeCompare(b.course) || a.e.meeting_index - b.e.meeting_index);
  const eligible = current && version.version_id !== current.version_id;

  async function doRestore() {
    setBusy(true); setRestoreErr("");
    try {
      const r = await restoreVersion(tid, version.version_id);
      toast(`Restored V${r.source_version_number} as new version V${r.restored_version_number}.`);
      setConfirm(false); await onRestored(r.restored_version_id);
    } catch (e) { setRestoreErr(e.message); } finally { setBusy(false); }
  }
  return (
    <Card title={`Version V${version.version_number} details`} actions={eligible ? <button className="btn accent" onClick={() => { setConfirm(true); setRestoreErr(""); }}>Restore This Version</button> : <Badge tone="navy">{version.version_id === current?.version_id ? "Current version cannot be restored" : ""}</Badge>}>
      <dl className="kv wide cols">
        <dt>Version number</dt><dd>V{version.version_number}</dd>
        <dt>Version ID</dt><dd className="mono wrap">{version.version_id}</dd>
        <dt>Change type</dt><dd><Badge tone={ct(version.change_type).tone}>{ct(version.change_type).label}</Badge></dd>
        <dt>Created</dt><dd>{fmtDateTime(version.created_at)}</dd>
        <dt>Creator</dt><dd>{actorLabel(version.created_by)}</dd>
        <dt>Entry count</dt><dd>{version.entry_count}</dd>
        <dt>Snapshot hash</dt><dd className="mono wrap">{version.snapshot_hash}</dd>
        <dt>Parent version</dt><dd>{version.parent_version_id ? vNo(version.parent_version_id) : "—"}</dd>
        <dt>Source version</dt><dd>{version.source_version_id ? vNo(version.source_version_id) : "—"}{version.restored_from_version_number ? ` (restored from V${version.restored_from_version_number})` : ""}</dd>
        <dt>Generation run</dt><dd className="mono wrap">{version.generation_run_id || "—"}</dd>
        <dt>Import</dt><dd className="mono wrap">{version.import_id || "—"}</dd>
        <dt>Resolution plan</dt><dd className="mono wrap">{version.resolution_plan_id || "—"}</dd>
      </dl>
      <h4>Saved timetable entries <span className="muted small">(read-only)</span></h4>
      <ErrorBox error={err} />
      {!full && !err && <Spinner />}
      {full && (
        <>
          <div className="filters">
            <input placeholder="Search course…" value={f.q} onChange={(e) => setF({ ...f, q: e.target.value })} />
            <select value={f.semester} onChange={(e) => setF({ ...f, semester: e.target.value })}><option value="">All semesters</option>{opts((r) => [String(r.e.semester_number ?? "")]).map((s) => <option key={s} value={s}>Semester {s}</option>)}</select>
            <select value={f.faculty} onChange={(e) => setF({ ...f, faculty: e.target.value })}><option value="">All faculty</option>{opts((r) => r.faculty).map((s) => <option key={s}>{s}</option>)}</select>
            <select value={f.room} onChange={(e) => setF({ ...f, room: e.target.value })}><option value="">All rooms</option>{opts((r) => [r.room]).map((s) => <option key={s}>{s}</option>)}</select>
            <select value={f.day} onChange={(e) => setF({ ...f, day: e.target.value })}><option value="">All days</option>{opts((r) => [r.e.day_of_week]).map((s) => <option key={s} value={s}>{dayLabel(s)}</option>)}</select>
            <button className="btn small" onClick={() => setF({ q: "", semester: "", faculty: "", room: "", day: "" })}>Clear</button>
          </div>
          <p className="muted small">Showing {shown.length} of {rows.length} entries.</p>
          {shown.length === 0 ? <EmptyState title="No entries match" /> : (
            <DataTable className="tall"><thead><tr><th>Sem</th><th>Course</th><th>Offering</th><th>Section</th><th>Component</th><th>Meeting</th><th>Day</th><th>Start</th><th>End</th><th>Faculty</th><th>Room</th><th>Other resources</th></tr></thead>
              <tbody>{shown.map(({ e, course, code, faculty, room }) => (
                <tr key={e.entry_key}><td className="num">{e.semester_number ?? "—"}</td><td>{course}<div className="muted small">{code}</div></td><td className="mono small">{shortId(e.course_offering_id)}</td>
                  <td>{names.section(e.section_id)}</td><td><Badge tone={/lab/i.test(e.component_code) ? "orange" : "blue"}>{e.component_code}</Badge></td><td className="num">{e.meeting_index}</td>
                  <td>{dayLabel(e.day_of_week)}</td><td className="num">{minToTime(e.start_minute)}</td><td className="num">{minToTime(e.end_minute)}</td>
                  <td>{faculty.join(", ") || "—"}</td><td>{room || "—"}</td><td className="mono small">{e.other_resource_ids?.length ? e.other_resource_ids.map(shortId).join(", ") : "—"}</td></tr>))}</tbody></DataTable>)}
        </>)}
      {confirm && (
        <ConfirmDialog title="Restore this version?" confirmLabel="Restore as new version" busy={busy} onCancel={() => setConfirm(false)} onConfirm={doRestore}>
          <p>You are restoring <b>V{version.version_number}</b> ({ct(version.change_type).label}, {version.entry_count} entries, {fmtDateTime(version.created_at)}).</p>
          <p>Restoring <b>creates a new version</b> with the same content; no existing version is overwritten or deleted. The backend refuses sources whose snapshot is damaged, that contain clashes, or that are already current.</p>
          <ErrorBox error={restoreErr} />
        </ConfirmDialog>)}
    </Card>
  );
}

const show = (field, e, names) => {
  if (!e) return "—";
  const v = e[field];
  if (field === "day_of_week") return dayLabel(v);
  if (field === "start_minute" || field === "end_minute") return minToTime(v);
  if (field === "faculty_ids") return v.map(names.faculty).join(", ") || "—";
  if (field === "room_id") return v ? names.room(v) : "—";
  if (field === "other_resource_ids") return v?.length ? v.map(shortId).join(", ") : "—";
  if (field === "section_id") return names.section(v);
  if (field === "course_offering_id") return names.offering(v);
  return v ?? "—";
};
const label = (field) => FIELDS.find((f) => f[0] === field)?.[1] || humanize(field);

function EntryTable({ items, kind, names }) {
  if (!items.length) return <EmptyState title={`No ${kind} entries`} />;
  return (
    <DataTable className="tall"><thead><tr><th>Sem</th><th>Course</th><th>Section</th><th>Comp.</th><th>Mtg</th><th>Day</th><th>Start</th><th>End</th><th>Faculty</th><th>Room</th><th>Other</th></tr></thead>
      <tbody>{items.map((c) => { const e = c.to_entry || c.from_entry; return (
        <tr key={c.entry_key} className={`row-${kind}`}><td>{e.semester_number ?? "—"}</td><td>{names.offering(e.course_offering_id)}</td><td>{names.section(e.section_id)}</td><td>{e.component_code}</td><td>{e.meeting_index}</td>
          <td>{dayLabel(e.day_of_week)}</td><td>{minToTime(e.start_minute)}</td><td>{minToTime(e.end_minute)}</td><td>{show("faculty_ids", e, names)}</td><td>{show("room_id", e, names)}</td><td>{show("other_resource_ids", e, names)}</td></tr>); })}</tbody></DataTable>
  );
}

function Compare({ tid, versions, names }) {
  const [from, setFrom] = useState(""); const [to, setTo] = useState("");
  const [res, setRes] = useState(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState("");
  useEffect(() => { setRes(null); setFrom(versions[0]?.version_id || ""); setTo(versions[versions.length - 1]?.version_id || ""); }, [tid, versions.length]); // eslint-disable-line
  async function run() {
    setBusy(true); setErr("");
    try { setRes(await compareVersions(tid, from, to)); } catch (e) { setErr(e.message); setRes(null); } finally { setBusy(false); }
  }
  const policyTotal = res ? res.policy_added.length + res.policy_removed.length + res.policy_modified.length : 0;
  const opt = (v) => <option key={v.version_id} value={v.version_id}>V{v.version_number} · {ct(v.change_type).label}</option>;
  return (
    <Card title="Compare Versions">
      <div className="row gap wrap end-align">
        <label className="field">From version<select value={from} onChange={(e) => setFrom(e.target.value)}>{versions.map(opt)}</select></label>
        <label className="field">To version<select value={to} onChange={(e) => setTo(e.target.value)}>{versions.map(opt)}</select></label>
        <button className="btn primary" disabled={!from || !to || busy} onClick={run}>{busy ? "Comparing…" : "Compare"}</button>
      </div>
      <ErrorBox error={err} />
      {from && from === to && <p className="muted small">Both sides are the same version — no differences expected.</p>}
      {res && (
        <>
          <div className="stats"><Stat label="Added entries" value={res.added.length} tone="green" /><Stat label="Removed entries" value={res.removed.length} tone="red" />
            <Stat label="Modified entries" value={res.modified.length} tone="orange" /><Stat label="Changed policy snapshots" value={policyTotal} /></div>
          <h4 className="hd green">Added entries</h4><EntryTable items={res.added} kind="added" names={names} />
          <h4 className="hd red">Removed entries</h4><EntryTable items={res.removed} kind="removed" names={names} />
          <h4 className="hd orange">Modified entries</h4>
          {res.modified.length === 0 ? <EmptyState title="No modified entries" /> : res.modified.map((c) => {
            const e = c.to_entry || c.from_entry; const changed = new Set(c.changed_fields);
            return (
              <div className="mod" key={c.entry_key}>
                <div className="row gap wrap"><b>{names.offering(e.course_offering_id)}</b><span>Section {names.section(e.section_id)}</span><Badge tone="blue">{e.component_code}</Badge><span>Semester {e.semester_number ?? "—"}</span><span>Meeting {e.meeting_index}</span></div>
                <DataTable><thead><tr><th>Field</th><th>Previous</th><th>New</th></tr></thead>
                  <tbody>{["day_of_week", "start_minute", "end_minute", "faculty_ids", "room_id", "other_resource_ids"].map((fl) => (
                    <tr key={fl} className={changed.has(fl) ? "changed-row" : ""}><td>{label(fl)}{changed.has(fl) && <Badge tone="orange">changed</Badge>}</td><td>{show(fl, c.from_entry, names)}</td><td>{show(fl, c.to_entry, names)}</td></tr>))}
                    {c.changed_fields.filter((x) => !["day_of_week", "start_minute", "end_minute", "faculty_ids", "room_id", "other_resource_ids"].includes(x)).map((fl) => (
                      <tr key={fl} className="changed-row"><td>{label(fl)}<Badge tone="orange">changed</Badge></td><td>{show(fl, c.from_entry, names)}</td><td>{show(fl, c.to_entry, names)}</td></tr>))}</tbody></DataTable>
              </div>); })}
          <h4>Policy snapshots</h4>
          {policyTotal === 0 ? <p className="muted small">No policy snapshot changes.</p> : (
            <div className="grid3">{[["Added", res.policy_added, "green"], ["Removed", res.policy_removed, "red"], ["Modified", res.policy_modified, "orange"]].map(([t, list, tone]) => (
              <div key={t} className="policy"><Badge tone={tone}>{t} · {list.length}</Badge>
                {list.map((p, i) => <details key={i}><summary>{p.input_key || p.key || p.input_type || `Item ${i + 1}`}</summary><pre>{JSON.stringify(p, null, 2)}</pre></details>)}</div>))}</div>)}
        </>)}
    </Card>
  );
}

function Provenance({ tid, version, versions }) {
  const [p, setP] = useState(null); const [err, setErr] = useState("");
  useEffect(() => { let live = true; getProvenance(tid, version.version_id).then((r) => live && setP(r)).catch((e) => live && setErr(e.message)); return () => { live = false; }; }, [tid, version.version_id]);
  const byId = useMemo(() => Object.fromEntries(versions.map((v) => [v.version_id, v])), [versions]);
  // lineage: walk parent links from the selected version back to the root
  const chain = useMemo(() => { const out = []; let cur = version; const seen = new Set(); while (cur && !seen.has(cur.version_id)) { out.unshift(cur); seen.add(cur.version_id); cur = cur.parent_version_id ? byId[cur.parent_version_id] : null; } return out; }, [version, byId]);
  const vl = (id) => (id ? (byId[id] ? `V${byId[id].version_number}` : shortId(id)) : "—");
  const refs = p && [["Current version", `V${p.version_number}`], ["Parent version", vl(p.parent_version_id)], ["Source version", p.source_version_id ? vl(p.source_version_id) : p.restored_from_version_number ? `V${p.restored_from_version_number}` : "—"],
    ["Generation run", p.generation_run_id], ["Import reference", p.import_id], ["Resolution plan", p.resolution_plan_id], ["Edit session", p.edit_session_id], ["Validation run", p.validation_run_id]];
  return (
    <Card title="Version Provenance">
      <ErrorBox error={err} />
      {!p && !err && <Spinner />}
      {p && (<>
        <div className="grid2">
          <dl className="kv wide">{refs.map(([k, v]) => <><dt key={k}>{k}</dt><dd key={k + "v"} className="mono wrap">{v || "—"}</dd></>)}</dl>
          <div><h4>Lineage</h4>
            <ol className="lineage">{chain.map((v, i) => (
              <li key={v.version_id}><div className={`ln ${ct(v.change_type).tone} ${v.version_id === version.version_id ? "me" : ""}`}><b>V{v.version_number}</b> {ct(v.change_type).label}</div>
                {v.source_version_id && v.source_version_id !== v.parent_version_id && <div className="muted small">↳ copied from {vl(v.source_version_id)}</div>}
                {i < chain.length - 1 && <div className="arrow">↓</div>}</li>))}</ol></div>
        </div>
        <h4>Related audit events</h4>
        {p.audit_events.length === 0 ? <EmptyState title="No audit events recorded" /> : (
          <DataTable><thead><tr><th>Event type</th><th>Timestamp</th><th>User</th><th>Related versions</th><th>Description</th></tr></thead>
            <tbody>{p.audit_events.map((ev, i) => (
              <tr key={i}><td><Badge tone="blue">{humanize(ev.event_type)}</Badge></td><td>{fmtDateTime(ev.occurred_at)}</td><td className="muted small">not returned by API</td>
                <td className="small">{ev.previous_version_id && <>from {vl(ev.previous_version_id)} </>}{ev.new_version_id && <>→ {vl(ev.new_version_id)} </>}{ev.source_version_id && <>(source {vl(ev.source_version_id)})</>}</td>
                <td>{ev.summary || "—"}</td></tr>))}</tbody></DataTable>)}
      </>)}
    </Card>
  );
}
