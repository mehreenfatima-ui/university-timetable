import { useEffect, useState } from "react";
import { Badge } from "../../components/ui.jsx";

function EditCell({ value, type = "text", onCommit, width, disabled, min }) {
  const [v, setV] = useState(value ?? "");
  useEffect(() => setV(value ?? ""), [value]);
  const commit = () => {
    const raw = String(v).trim();
    if (raw === String(value ?? "")) return;
    if (type === "number") {
      if (raw === "") return setV(value ?? "");
      const n = Number(raw);
      if (!Number.isFinite(n)) return setV(value ?? "");
      onCommit(n);
    } else onCommit(raw === "" ? null : raw);
  };
  return (
    <input className="cell-input" style={{ width }} type={type === "number" ? "number" : "text"} min={min} value={v} disabled={disabled}
      onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
  );
}

const unmapped = (r) => !r.section_id || !r.course_id || !r.course_offering_id || !r.program_id || (r.teacher_labels?.length && !r.teacher_ids?.length);

export default function ReviewTable({ rows, rooms, busy, onPatch, onDelete }) {
  const roomName = (id) => rooms.find((r) => r.id === id)?.room_code;
  return (
    <div className="table-wrap tall">
      <table className="data editable">
        <thead>
          <tr>
            <th>#</th><th>Semester</th><th>Section</th><th>Teacher name</th><th>Course code</th><th>Course name</th>
            <th>Room allocation</th><th>Class</th><th>Hours</th><th>Meetings / wk</th><th>Min / meeting</th><th>Status</th><th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const errs = (r.validation_issues || []).filter((x) => x.severity === "error");
            const warns = (r.validation_issues || []).filter((x) => x.severity !== "error");
            const p = (changes) => onPatch(r.row_id, changes);
            return (
              <tr key={r.row_id}>
                <td className="num">{i + 1}</td>
                <td><EditCell type="number" min={1} width={64} disabled={busy} value={r.semester_number} onCommit={(v) => p({ semester_number: v })} /></td>
                <td><EditCell width={64} disabled={busy} value={r.section_label} onCommit={(v) => p({ section_label: v })} /></td>
                <td><EditCell width={170} disabled={busy} value={(r.teacher_labels || []).join(", ")}
                  onCommit={(v) => p({ teacher_labels: v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [] })} /></td>
                <td><EditCell width={90} disabled={busy} value={r.course_code} onCommit={(v) => p({ course_code: v })} /></td>
                <td><EditCell width={200} disabled={busy} value={r.course_name} onCommit={(v) => p({ course_name: v })} /></td>
                <td>
                  <div className="stack tight">
                    <EditCell width={120} disabled={busy} value={r.room_label} onCommit={(v) => p({ room_label: v })} />
                    <select className="cell-input" disabled={busy} value={r.specific_room_id || ""}
                      onChange={(e) => e.target.value && p({ specific_room_id: e.target.value })} title="Pin to a catalog room">
                      <option value="">{r.specific_room_id ? roomName(r.specific_room_id) : "— pin catalog room —"}</option>
                      {rooms.map((rm) => <option key={rm.id} value={rm.id}>{rm.room_code} ({rm.room_type})</option>)}
                    </select>
                  </div>
                </td>
                <td>
                  <select className="cell-input" disabled={busy} value={r.component_type || ""} onChange={(e) => p({ component_type: e.target.value })}>
                    <option value="" disabled>—</option>
                    <option value="theory">Theory</option>
                    <option value="lab">Lab</option>
                    <option value="other">Other</option>
                  </select>
                </td>
                <td><EditCell type="number" min={0} width={64} disabled={busy} value={r.component_credit_hours} onCommit={(v) => p({ component_credit_hours: v })} /></td>
                <td><EditCell type="number" min={1} width={64} disabled={busy} value={r.weekly_meetings} onCommit={(v) => p({ weekly_meetings: v })} /></td>
                <td><EditCell type="number" min={1} width={72} disabled={busy} value={r.duration_minutes} onCommit={(v) => p({ duration_minutes: v })} /></td>
                <td>
                  <div className="stack tight">
                    {errs.length > 0 && <Badge tone="red" title={errs.map((x) => x.message).join("\n")}>{errs.length} error{errs.length > 1 ? "s" : ""}</Badge>}
                    {warns.length > 0 && <Badge tone="orange" title={warns.map((x) => x.message).join("\n")}>{warns.length} warning{warns.length > 1 ? "s" : ""}</Badge>}
                    {unmapped(r) ? <Badge tone="grey" title="Not yet linked to catalog records">unmapped</Badge> : <Badge tone="green">mapped</Badge>}
                  </div>
                </td>
                <td><button className="icon-btn" disabled={busy} onClick={() => onDelete(r.row_id)} aria-label="Delete row" title="Delete row">🗑</button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
