import { useEffect, useMemo, useState } from "react";
import { Badge, Card, DataTable, EmptyState, ErrorBox, Modal, Spinner, Stat } from "../../components/ui.jsx";
import { copyText, dayLabel, fmtDateTime, humanize, minToTime, shortId } from "../../lib/format.js";
import { resolveConflictEntries } from "../../lib/clashMatch.js";
import ClashResolution from "./ClashResolution.jsx";

const TYPES = [
  { key: "faculty", label: "Faculty Conflict", tone: "red" },
  { key: "room", label: "Room Conflict", tone: "orange" },
  { key: "section", label: "Section Conflict", tone: "blue" },
  { key: "resource", label: "Shared Resource Conflict", tone: "purple" },
];
const typeInfo = (k) => TYPES.find((t) => t.key === k) || { key: k, label: humanize(k), tone: "grey" };
const sevTone = (s) => ({ error: "red", critical: "red", high: "red", warning: "orange", medium: "orange", info: "blue", low: "blue" }[String(s).toLowerCase()] || "grey");

export default function ClashReport({ report, names, cat, registry, onBack, onRefresh, onNavigate }) {
  const [filter, setFilter] = useState("all");
  const [detail, setDetail] = useState(null);
  const [showResolve, setShowResolve] = useState(false);
  const counts = useMemo(() => Object.fromEntries(TYPES.map((t) => [t.key, report.conflicts.filter((c) => c.conflict_type === t.key).length])), [report]);
  const shown = filter === "all" ? report.conflicts : report.conflicts.filter((c) => c.conflict_type === filter);
  const termId = report.participants[0]?.academic_term_id;
  const ttName = (id) => registry.find((t) => t.timetable_id === id)?.name || `Timetable ${shortId(id)}`;
  const versionNo = {}; // filled lazily in detail modal
  void versionNo;
  const conflicted = report.conflicts.length > 0;

  return (
    <div className="module">
      <div className="page-head"><div><button className="link" onClick={onBack}>← Back to detection</button><h1>Detection Report</h1></div>
        <div className="row gap"><button className="btn" onClick={onRefresh}>Reload report</button>
          {conflicted && <button className="btn accent" onClick={() => setShowResolve(true)}>Resolve Conflicts</button>}</div></div>

      <Card title="Session information">
        <dl className="kv wide">
          <dt>Session name</dt><dd>{report.name || <span className="muted">Unnamed</span>}</dd>
          <dt>Session ID</dt><dd className="mono">{report.session_id} <button className="link" onClick={() => copyText(report.session_id)}>copy</button></dd>
          <dt>Created</dt><dd>{fmtDateTime(report.created_at)}</dd>
          <dt>Academic term</dt><dd>{termId ? names.term(termId) : "—"}</dd>
          <dt>Status</dt><dd><Badge tone="blue">{humanize(report.status)}</Badge></dd>
        </dl>
      </Card>

      <div className="stats">
        <Stat label="Timetables checked" value={new Set(report.participants.map((p) => p.timetable_id)).size} />
        <Stat label="Versions checked" value={new Set(report.participants.map((p) => p.baseline_version_id)).size} />
        <Stat label="Conflicts detected" value={report.conflicts.length} tone={conflicted ? "red" : "green"} />
        <Stat label="Status" value={conflicted ? "Conflicts found" : "Conflict-free"} tone={conflicted ? "orange" : "green"} />
      </div>
      {!conflicted && <div className="alert ok"><div><b>Conflict-free.</b> No faculty, room, section or shared-resource overlaps were detected across the selected versions.</div></div>}

      <Card title="Conflicts">
        <div className="tabs">
          <button className={filter === "all" ? "on" : ""} onClick={() => setFilter("all")}>All <span>{report.conflicts.length}</span></button>
          {TYPES.map((t) => <button key={t.key} className={filter === t.key ? "on" : ""} onClick={() => setFilter(t.key)}>{t.label} <span>{counts[t.key]}</span></button>)}
        </div>
        <p className="muted small">Detection compares entries on the same weekday using half-open time intervals — a class ending exactly when another starts is not a clash. Student/cohort clashes and scheduling-policy violations are not covered by this detector.</p>
        {shown.length === 0 ? <EmptyState title={conflicted ? "No conflicts of this type" : "Nothing to review"} /> : (
          <DataTable>
            <thead><tr><th>Conflict ID</th><th>Type</th><th>Resource</th><th>Day</th><th>Start</th><th>End</th><th>Severity</th><th>Description</th><th>Details</th></tr></thead>
            <tbody>{shown.map((c) => (
              <tr key={c.conflict_id}>
                <td className="mono">{shortId(c.conflict_id)}</td>
                <td><Badge tone={typeInfo(c.conflict_type).tone}>{typeInfo(c.conflict_type).label}</Badge></td>
                <td>{names.resource(c.resource_type, c.resource_id)}<div className="muted small">{humanize(c.resource_type)}</div></td>
                <td>{c.day_of_week ? dayLabel(c.day_of_week) : "—"}</td><td className="num">{minToTime(c.start_minute)}</td><td className="num">{minToTime(c.end_minute)}</td>
                <td>{c.severity ? <Badge tone={sevTone(c.severity)}>{humanize(c.severity)}</Badge> : "—"}</td>
                <td className="desc">{c.description || "—"}</td>
                <td><button className="btn small" onClick={() => setDetail(c)}>View Details</button></td>
              </tr>))}</tbody>
          </DataTable>)}
      </Card>

      <Card title="Detection Participants">
        <p className="muted small">Participants are fixed when the session is created and cannot be modified.</p>
        <DataTable>
          <thead><tr><th>Timetable</th><th>Baseline version</th><th>Academic term</th><th>Inclusion type</th><th>Modifiability</th></tr></thead>
          <tbody>{report.participants.map((p) => (
            <tr key={p.baseline_version_id}><td>{ttName(p.timetable_id)}<div className="mono muted small">{shortId(p.timetable_id)}</div></td>
              <td className="mono">{shortId(p.baseline_version_id)}</td><td>{names.term(p.academic_term_id)}</td>
              <td><Badge tone="blue">{humanize(p.inclusion_type)}</Badge></td>
              <td><Badge tone={p.modifiable ? "orange" : "grey"}>{p.modifiable ? "Modifiable" : "Not modifiable"}</Badge></td></tr>))}</tbody>
        </DataTable>
      </Card>

      {detail && <ConflictDetail conflict={detail} names={names} ttName={ttName} onClose={() => setDetail(null)} />}
      {showResolve && <ClashResolution report={report} names={names} ttName={ttName} onClose={() => setShowResolve(false)} onNavigate={onNavigate} />}
    </div>
  );
}

function ConflictDetail({ conflict: c, names, ttName, onClose }) {
  const [resolved, setResolved] = useState(null);
  useEffect(() => { let live = true; resolveConflictEntries(c).then((r) => live && setResolved(r)); return () => { live = false; }; }, [c]);
  const side = (r, label) => {
    const e = r?.entry;
    return (
      <div className="side">
        <h4>{label}</h4>
        {!r ? <Spinner /> : (
          <dl className="kv">
            <dt>Timetable</dt><dd>{ttName(r.link.timetable_id)}</dd>
            <dt>Version</dt><dd>V{r.version?.version_number ?? "?"}</dd>
            <dt>Course</dt><dd>{e ? names.offering(e.course_offering_id) : "—"}</dd>
            <dt>Teacher</dt><dd>{e ? (e.faculty_ids.map(names.faculty).join(", ") || "—") : "—"}</dd>
            <dt>Room</dt><dd>{e ? (e.room_id ? names.room(e.room_id) : "—") : "—"}</dd>
            <dt>Section</dt><dd>{e ? names.section(e.section_id) : "—"}</dd>
            <dt>Scheduled</dt><dd>{e ? `${minToTime(e.start_minute)}–${minToTime(e.end_minute)}` : "—"}</dd>
            <dt>Entry reference</dt><dd className="mono wrap">{r.link.entry_id}</dd>
            <dt>Version reference</dt><dd className="mono wrap">{r.link.version_id}</dd>
          </dl>)}
        {r && !e && <p className="muted small">{r.error ? `Could not load the version: ${r.error}` : "The matching entry could not be located in the saved version."}</p>}
        {r?.ambiguous && <p className="muted small">More than one entry fits this conflict window; the first was shown.</p>}
      </div>
    );
  };
  return (
    <Modal wide title="Conflict details" onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <dl className="kv wide">
        <dt>Conflict type</dt><dd><Badge tone={typeInfo(c.conflict_type).tone}>{typeInfo(c.conflict_type).label}</Badge></dd>
        <dt>Shared resource</dt><dd>{names.resource(c.resource_type, c.resource_id)} <span className="muted">({humanize(c.resource_type)})</span></dd>
        <dt>Weekday</dt><dd>{c.day_of_week ? dayLabel(c.day_of_week) : "—"}</dd>
        <dt>Overlapping time</dt><dd>{minToTime(c.start_minute)} – {minToTime(c.end_minute)}</dd>
        <dt>Severity</dt><dd>{c.severity ? <Badge tone={sevTone(c.severity)}>{humanize(c.severity)}</Badge> : "—"}</dd>
        <dt>Description</dt><dd>{c.description || "—"}</dd>
        <dt>Conflict ID</dt><dd className="mono wrap">{c.conflict_id}</dd>
      </dl>
      <div className="grid2 sides">
        {side(resolved?.[0] ?? (resolved ? null : undefined), "First conflicting entry")}
        {side(resolved?.[1] ?? (resolved ? null : undefined), "Second conflicting entry")}
      </div>
      <p className="muted small">Course, teacher and room are read from the saved version and matched to the conflict by weekday, time window and resource.</p>
    </Modal>
  );
}
