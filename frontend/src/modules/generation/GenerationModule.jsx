import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  addRow, adjustOffDays, confirmImport, createCatalog, deleteRow, generateAlternatives, getAdjustedVersion,
  getAdjustmentSemesters, getAllPreviewRows, getImport, patchRow, persistRun, selectAlternative, uploadAllocation, validateImport,
} from "../../api/endpoints.js";
import { Badge, Card, ConfirmDialog, EmptyState, ErrorBox, Modal, Spinner, Stat } from "../../components/ui.jsx";
import TimetableGrid, { toneFor } from "../../components/TimetableGrid.jsx";
import { useToast } from "../../components/Toast.jsx";
import { invalidateCatalog, loadCatalog, useCatalog } from "../../lib/catalog.jsx";
import { applyMapping, loadCatalogState, planMapping } from "../../lib/automap.js";
import { WEEKDAYS, cap, shortId } from "../../lib/format.js";
import { saveTimetable } from "../../lib/registry.js";
import ReviewTable from "./ReviewTable.jsx";

const STEPS = ["Upload files", "Review & edit", "Generate", "Off days & smart adjust", "Smart timetable"];
const MAX_OFF = 3;

function Stepper({ step, reached, onGo }) {
  return (
    <ol className="stepper">
      {STEPS.map((s, i) => (
        <li key={s} className={`${i === step ? "current" : ""} ${i <= reached ? "reached" : ""}`}>
          <button disabled={i > reached} onClick={() => onGo(i)}><span className="dot">{i < step ? "✓" : i + 1}</span>{s}</button>
        </li>
      ))}
    </ol>
  );
}

export default function GenerationModule({ onNavigate }) {
  const toast = useToast();
  const { data: cat, names, loading: catLoading, error: catError } = useCatalog(["departments", "academic-terms", "rooms", "courses", "course-offerings", "faculty", "sections", "programs"]);
  const [step, setStep] = useState(0);
  const [reached, setReached] = useState(0);
  const go = (n) => { setStep(n); setReached((r) => Math.max(r, n)); };

  /* step 1 */
  const [deptId, setDeptId] = useState("");
  const [termId, setTermId] = useState("");
  const [deptFile, setDeptFile] = useState(null);
  const [hallFile, setHallFile] = useState(null);
  const [resumeId, setResumeId] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState("");
  const [creating, setCreating] = useState(null); // 'department' | 'term'
  const [imp, setImp] = useState(null);

  /* step 2 */
  const [rows, setRows] = useState([]);
  const [revision, setRevision] = useState(1);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsErr, setRowsErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [issues, setIssues] = useState([]);
  const [mapPlan, setMapPlan] = useState(null);
  const [mapBusy, setMapBusy] = useState("");
  const [snapshot, setSnapshot] = useState(null);
  const queue = useRef(Promise.resolve());
  const revRef = useRef(1);

  /* step 3 */
  const [gen, setGen] = useState(null); // {result, run, alt}
  const [genBusy, setGenBusy] = useState(false);
  const [genErr, setGenErr] = useState("");

  /* step 4/5 */
  const [semInfo, setSemInfo] = useState(null);
  const [offDays, setOffDays] = useState({});
  const [adjBusy, setAdjBusy] = useState(false);
  const [adjErr, setAdjErr] = useState("");
  const [final, setFinal] = useState(null);

  const departments = cat.departments || [];
  const terms = cat["academic-terms"] || [];
  const rooms = cat.rooms || [];
  const scope = snapshot ? { department_id: imp.department_id, academic_term_id: imp.academic_term_id, confirmed_snapshot_id: snapshot.id } : null;

  const reload = useCallback(async (id) => {
    setRowsLoading(true); setRowsErr("");
    try {
      const { rows: r, revision: rev } = await getAllPreviewRows(id);
      setRows(r); setRevision(rev); revRef.current = rev;
    } catch (e) { setRowsErr(e.message); } finally { setRowsLoading(false); }
  }, []);

  /* ---------- step 1 actions ---------- */
  async function doUpload() {
    setUploadErr("");
    if (!deptId || !termId) return setUploadErr("Select a department and an academic term first.");
    if (!deptFile) return setUploadErr("Choose the department allocation file.");
    setUploading(true);
    try {
      const rec = await uploadAllocation({ departmentFile: deptFile, hallFile, departmentId: deptId, academicTermId: termId });
      setImp(rec); setSnapshot(null); setGen(null); setFinal(null); setIssues([]);
      toast(`Uploaded. ${rec.row_counts ? Object.values(rec.row_counts).reduce((a, b) => a + b, 0) + " rows parsed." : ""}`);
      await reload(rec.id);
      go(1);
    } catch (e) { setUploadErr(e.message); } finally { setUploading(false); }
  }
  async function resume() {
    setUploadErr("");
    try {
      const rec = await getImport(resumeId.trim());
      setImp(rec); setDeptId(rec.department_id || ""); setTermId(rec.academic_term_id || "");
      await reload(rec.id); go(1);
    } catch (e) { setUploadErr(e.message); }
  }

  /* ---------- step 2 actions (serialised so revisions never collide) ---------- */
  function enqueue(task) {
    setBusy(true);
    const run = queue.current.then(task).catch((e) => { toast(e.message, "error"); });
    queue.current = run.finally(async () => { await reload(imp.id); setBusy(false); });
    return run;
  }
  const onPatch = (rowId, changes) => enqueue(async () => { const r = await patchRow(imp.id, rowId, revRef.current, changes); revRef.current = r.current_revision; setSnapshot(null); });
  const onDelete = (rowId) => enqueue(async () => { const r = await deleteRow(imp.id, rowId, revRef.current); revRef.current = r.current_revision; setSnapshot(null); toast("Row deleted"); });
  const onAdd = () => enqueue(async () => {
    const last = rows[rows.length - 1] || {};
    const r = await addRow(imp.id, revRef.current, {
      department_label: last.department_label ?? undefined, program_label: last.program_label ?? undefined,
      semester_number: last.semester_number ?? undefined, section_label: last.section_label ?? undefined, component_type: "theory",
    });
    revRef.current = r.current_revision; setSnapshot(null);
  });

  async function planMap() {
    setMapBusy("plan");
    try {
      const state = await loadCatalogState(imp.department_id, imp.academic_term_id);
      setMapPlan({ ...planMapping(rows, state, imp.department_id, imp.academic_term_id), state });
    } catch (e) { toast(e.message, "error"); } finally { setMapBusy(""); }
  }
  async function runMap() {
    setMapBusy("apply");
    try {
      const changes = await applyMapping(rows, mapPlan.state, mapPlan, (s) => setMapBusy(`Creating ${s}…`));
      let applied = 0; const skipped = [];
      for (const c of changes) {
        if (!c.patch) { skipped.push(c.reason); continue; }
        const r = await patchRow(imp.id, c.row.row_id, revRef.current, c.patch);
        revRef.current = r.current_revision; applied += 1;
      }
      ["programs", "sections", "courses", "course-offerings", "faculty", "rooms"].forEach(invalidateCatalog);
      await reload(imp.id); setMapPlan(null); setSnapshot(null);
      toast(`Mapped ${applied} row(s)${skipped.length ? `; ${skipped.length} skipped (${[...new Set(skipped)][0]})` : ""}.`, skipped.length ? "error" : "success");
    } catch (e) { toast(e.message, "error"); await reload(imp.id); } finally { setMapBusy(""); }
  }

  const semesters = useMemo(() => [...new Set(rows.map((r) => r.semester_number).filter(Boolean))].sort((a, b) => a - b), [rows]);
  async function finalize() {
    setBusy(true); setIssues([]);
    try {
      const body = {
        expected_revision: revRef.current,
        semester_off_day_preferences: semesters.map((s) => ({ semester_number: s, off_days: 0 })),
        working_weekdays: WEEKDAYS,
      };
      if (!semesters.length) throw new Error("Every row needs a semester number before the table can be finalized.");
      const v = await validateImport(imp.id, body);
      if (!v.valid) { setIssues(v.errors); toast(`${v.errors.length} validation issue(s) must be fixed.`, "error"); return; }
      const snap = await confirmImport(imp.id, body);
      setSnapshot(snap); toast("Table finalized and saved."); go(2);
    } catch (e) { toast(e.message, "error"); if (e.payload?.errors) setIssues(e.payload.errors); } finally { setBusy(false); }
  }

  /* ---------- step 3 ---------- */
  async function generate() {
    setGenBusy(true); setGenErr(""); setGen(null);
    try {
      const result = await generateAlternatives({ scope, options: { alternative_limit: 5, overall_time_budget_seconds: 45, per_attempt_time_limit_seconds: 10 } });
      if (!result.alternatives?.length) {
        throw new Error([result.error_summary || `Generation ended with status “${result.status}”.`, ...(result.error_details || [])].join(" "));
      }
      const run = await persistRun({
        scope, snapshot_hash: result.snapshot_hash, scope_policy_hash: result.snapshot_hash,
        meeting_count: result.execution.meeting_count, candidate_count: result.execution.candidate_count,
        alternatives_generated: result.alternatives.length,
        alternatives: result.alternatives.map((a) => ({
          alternative_id: a.alternative_id, rank: a.rank, total_penalty: a.score?.total_penalty ?? null,
          assignments: a.assignments, breakdown: a.score?.breakdown ?? [],
        })),
      });
      const pick = result.alternatives[Math.floor(Math.random() * result.alternatives.length)];
      await selectAlternative(run.run_id, pick.alternative_id);
      setGen({ result, run, alt: pick });
      toast(`Generated ${result.alternatives.length} alternative(s); showing a random one.`);
    } catch (e) { setGenErr(e.message); } finally { setGenBusy(false); }
  }
  async function reroll() {
    const others = gen.result.alternatives.filter((a) => a.alternative_id !== gen.alt.alternative_id);
    if (!others.length) return toast("Only one alternative was found.", "error");
    const pick = others[Math.floor(Math.random() * others.length)];
    setGenBusy(true);
    try { await selectAlternative(gen.run.run_id, pick.alternative_id); setGen({ ...gen, alt: pick }); }
    catch (e) { toast(e.message, "error"); } finally { setGenBusy(false); }
  }
  const asgItems = (alt) => alt.assignments.map((a, i) => ({
    id: a.meeting_key + i, day: a.weekday, start: a.start_minute, end: a.end_minute,
    title: names.offering(a.offering_id), sub: `${names.section(a.section_id)} · ${names.faculty(a.instructor_id)}`,
    room: names.room(a.room_id), tone: toneFor(a.section_id.charCodeAt(a.section_id.length - 1)),
  }));

  /* ---------- step 4 ---------- */
  async function openAdjust() {
    go(3); setAdjErr("");
    try {
      const s = await getAdjustmentSemesters({ department_id: scope.department_id, academic_term_id: scope.academic_term_id, confirmed_snapshot_id: scope.confirmed_snapshot_id });
      setSemInfo(s);
      setOffDays((cur) => Object.fromEntries(s.semesters.map((n) => [n, cur[n] ?? 0])));
    } catch (e) { setAdjErr(e.message); }
  }
  const cap3 = semInfo ? Math.min(MAX_OFF, semInfo.maximum_off_day_count) : MAX_OFF;
  async function adjust() {
    setAdjBusy(true); setAdjErr("");
    try {
      const a = gen.alt;
      const res = await adjustOffDays({
        scope, generation_run_id: gen.run.run_id, generation_snapshot_hash: gen.result.snapshot_hash,
        allocation_content_sha256: gen.result.allocation_content_sha256 || snapshot.content_sha256,
        alternative_id: a.alternative_id, selected_alternative_assignments: a.assignments,
        semester_preferences: semInfo.semesters.map((n) => ({ semester_number: n, off_day_count: offDays[n] || 0 })),
        time_limit_seconds: 45,
      });
      const version = await getAdjustedVersion(res.adjusted_version_id);
      const dept = names.department(scope.department_id); const term = names.term(scope.academic_term_id);
      saveTimetable({ timetable_id: res.timetable_id, code: res.timetable_code, name: `${dept} · ${term}`, department_id: scope.department_id, academic_term_id: scope.academic_term_id });
      setFinal({ res, version }); toast("Smart timetable created and saved as a new version."); go(4);
    } catch (e) { setAdjErr(e.message); } finally { setAdjBusy(false); }
  }
  const finalItems = final ? final.version.entries.map((e) => ({
    id: e.entry_key, day: e.day_of_week, start: e.start_minute, end: e.end_minute,
    title: names.offering(e.course_offering_id), sub: `${names.section(e.section_id)} · ${e.faculty_ids.map(names.faculty).join(", ")}`,
    room: e.room_id ? names.room(e.room_id) : "", tone: toneFor(e.semester_number),
  })) : [];
  const [gridSem, setGridSem] = useState("all");
  const shownFinal = gridSem === "all" ? finalItems : finalItems.filter((_, i) => String(final.version.entries[i].semester_number) === gridSem);

  function reset() { setStep(0); setReached(0); setImp(null); setRows([]); setSnapshot(null); setGen(null); setFinal(null); setDeptFile(null); setHallFile(null); setIssues([]); }

  if (catLoading) return <Spinner label="Loading catalog…" />;
  return (
    <div className="module">
      <div className="page-head">
        <div><h1>Timetable Generation</h1><p className="muted">Upload allocation files, finalize the table, generate a timetable, then smart-adjust off days (Monday–Friday, 08:00–16:00).</p></div>
        {imp && <button className="btn" onClick={reset}>Start over</button>}
      </div>
      <ErrorBox error={catError} />
      <Stepper step={step} reached={reached} onGo={setStep} />

      {step === 0 && (
        <Card title="1 · Upload allocation files">
          <div className="grid2">
            <label className="field">Department
              <div className="row gap"><select value={deptId} onChange={(e) => setDeptId(e.target.value)}>
                <option value="">Select…</option>{departments.map((d) => <option key={d.id} value={d.id}>{d.code} · {d.name}</option>)}</select>
                <button className="btn small" onClick={() => setCreating("department")}>+ New</button></div>
            </label>
            <label className="field">Academic term
              <div className="row gap"><select value={termId} onChange={(e) => setTermId(e.target.value)}>
                <option value="">Select…</option>{terms.map((t) => <option key={t.id} value={t.id}>{t.code} · {t.name}</option>)}</select>
                <button className="btn small" onClick={() => setCreating("term")}>+ New</button></div>
            </label>
            <FileDrop label="Department allocation file (required)" hint="Teachers, courses, semesters, credit hours — CSV, XLSX or XLS" file={deptFile} onFile={setDeptFile} />
            <FileDrop label="Hall / classroom file (optional)" hint="Adds room allocation to matching courses — CSV, XLSX or XLS" file={hallFile} onFile={setHallFile} />
          </div>
          <ErrorBox error={uploadErr} />
          <div className="row gap wrap"><button className="btn primary" onClick={doUpload} disabled={uploading}>{uploading ? "Uploading…" : "Upload & read files"}</button>
            <span className="muted">or resume an import:</span>
            <input className="inline-input" placeholder="Import ID" value={resumeId} onChange={(e) => setResumeId(e.target.value)} />
            <button className="btn small" onClick={resume} disabled={!resumeId.trim()}>Resume</button></div>
        </Card>
      )}

      {step === 1 && imp && (
        <>
          <div className="stats">
            <Stat label="Rows" value={rows.length} /><Stat label="Semesters" value={semesters.length} />
            <Stat label="Draft revision" value={revision} /><Stat label="Import" value={shortId(imp.id)} />
            <Stat label="Rows with errors" value={rows.filter((r) => (r.validation_issues || []).some((i) => i.severity === "error")).length} tone="orange" />
          </div>
          {imp.parser_warnings?.length > 0 && <div className="alert warn"><div><b>Parser warnings</b><ul>{imp.parser_warnings.slice(0, 8).map((w, i) => <li key={i}>{w}</li>)}</ul></div></div>}
          <Card title="Allocation preview (editable)" actions={<>
            <button className="btn small" onClick={planMap} disabled={busy || !!mapBusy || !rows.length}>{mapBusy === "plan" ? "Checking…" : "Map rows to catalog"}</button>
            <button className="btn small" onClick={onAdd} disabled={busy}>+ Add row</button></>}>
            <p className="muted small">Edit any cell; changes save to the backend when you leave the cell. Hours is the component’s credit hours; Class separates theory and lab components.</p>
            {rowsLoading ? <Spinner /> : rowsErr ? <ErrorBox error={rowsErr} onRetry={() => reload(imp.id)} /> :
              rows.length === 0 ? <EmptyState title="No rows were parsed">Check the file columns and upload again.</EmptyState> :
                <ReviewTable rows={rows} rooms={rooms} busy={busy} onPatch={onPatch} onDelete={onDelete} />}
          </Card>
          {issues.length > 0 && (
            <div className="alert error"><div><b>Validation issues</b>
              <ul>{issues.slice(0, 30).map((i, k) => <li key={k}>{i.message}{i.source_row ? ` (sheet ${i.source_sheet || "-"}, row ${i.source_row})` : ""}{i.field_path ? ` — ${i.field_path}` : ""}</li>)}</ul></div></div>
          )}
          <div className="row gap end"><button className="btn primary" disabled={busy || !rows.length} onClick={finalize}>{busy ? "Working…" : "Finalize & save table"}</button></div>
        </>
      )}

      {step === 2 && snapshot && (
        <Card title="3 · Generate a timetable">
          <div className="stats"><Stat label="Confirmed rows" value={snapshot.row_count} /><Stat label="Snapshot" value={shortId(snapshot.id)} /><Stat label="Semesters" value={snapshot.semester_off_day_preferences.length} /></div>
          <p className="muted">Generates feasible alternatives with the CP-SAT solver, stores them as a generation run and shows one at random.</p>
          <ErrorBox error={genErr} />
          <div className="row gap"><button className="btn primary" onClick={generate} disabled={genBusy}>{genBusy ? "Solving…" : gen ? "Generate again" : "Generate random timetable"}</button>
            {gen && <button className="btn" onClick={reroll} disabled={genBusy}>Show another alternative</button>}
            {gen && <button className="btn accent" onClick={openAdjust}>Continue to smart adjustment →</button>}</div>
          {genBusy && <Spinner label="Running the solver — this can take up to a minute…" />}
          {gen && <>
            <div className="stats"><Stat label="Alternatives" value={gen.result.alternatives.length} /><Stat label="Meetings" value={gen.result.execution.meeting_count} />
              <Stat label="Penalty" value={gen.alt.score?.total_penalty ?? "—"} /><Stat label="Run" value={shortId(gen.run.run_id)} /></div>
            <TimetableGrid items={asgItems(gen.alt)} />
          </>}
        </Card>
      )}

      {step === 3 && gen && (
        <Card title="4 · Off days & smart adjustment">
          <p className="muted">Pick semesters that should get off days. Each semester may have none, or up to {cap3}. The solver chooses which weekdays are off while keeping every meeting.</p>
          {!semInfo && !adjErr && <Spinner />}
          <ErrorBox error={adjErr} />
          {semInfo && (
            <div className="sem-list">
              {semInfo.semesters.map((n) => (
                <div key={n} className={`sem-card ${offDays[n] ? "on" : ""}`}>
                  <label className="check"><input type="checkbox" checked={!!offDays[n]} onChange={(e) => setOffDays({ ...offDays, [n]: e.target.checked ? 1 : 0 })} /> <b>Semester {n}</b></label>
                  <div className="radio-row" aria-label={`Off days for semester ${n}`}>
                    {Array.from({ length: cap3 + 1 }, (_, k) => (
                      <label key={k} className={`pill ${offDays[n] === k ? "sel" : ""}`}><input type="radio" name={`off${n}`} checked={(offDays[n] || 0) === k} onChange={() => setOffDays({ ...offDays, [n]: k })} />{k === 0 ? "None" : `${k} day${k > 1 ? "s" : ""}`}</label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="row gap end"><button className="btn" onClick={() => go(2)}>← Back</button>
            <button className="btn primary" disabled={!semInfo || adjBusy} onClick={adjust}>{adjBusy ? "Adjusting…" : "Save & create smart timetable"}</button></div>
          {adjBusy && <Spinner label="Solving off-day placement…" />}
        </Card>
      )}

      {step === 4 && final && (
        <>
          <div className="alert ok"><div><b>Smart timetable saved.</b> Version {final.res.original_version_number} (generated baseline) and version {final.res.adjusted_version_number} (adjusted) were stored under timetable <span className="mono">{final.res.timetable_code}</span>.</div></div>
          <Card title="Smart timetable" actions={<select value={gridSem} onChange={(e) => setGridSem(e.target.value)}>
            <option value="all">All semesters</option>{[...new Set(final.version.entries.map((e) => String(e.semester_number)))].sort().map((s) => <option key={s} value={s}>Semester {s}</option>)}</select>}>
            <div className="chips">{final.res.semester_off_days.map((s) => <Badge key={s.semester_number} tone={s.off_day_count ? "orange" : "grey"}>Sem {s.semester_number}: {s.off_weekdays.length ? s.off_weekdays.map(cap).join(", ") + " off" : "no off days"}</Badge>)}</div>
            <TimetableGrid items={shownFinal} />
          </Card>
          <div className="row gap end">
            <button className="btn" onClick={() => onNavigate("clash")}>Check for clashes →</button>
            <button className="btn primary" onClick={() => onNavigate("history", final.res.timetable_id)}>Open version history →</button>
          </div>
        </>
      )}

      {creating && <CreateCatalogModal kind={creating} onClose={() => setCreating(null)} onCreated={(rec) => { invalidateCatalog(creating === "department" ? "departments" : "academic-terms"); loadCatalog(creating === "department" ? "departments" : "academic-terms", true).then(() => { creating === "department" ? setDeptId(rec.id) : setTermId(rec.id); setCreating(null); window.dispatchEvent(new Event("sto-catalog")); }); }} />}
      {mapPlan && (
        <ConfirmDialog title="Map rows to catalog records" confirmLabel="Create & map" busy={!!mapBusy && mapBusy !== "plan"} onCancel={() => setMapPlan(null)} onConfirm={runMap}>
          <p>The importer keeps names as text. To confirm the table, each row must point to catalog records. This will create any that are missing, then link every row:</p>
          <ul><li>{mapPlan.counts.programs} program(s)</li><li>{mapPlan.counts.courses} course(s)</li><li>{mapPlan.counts.faculty} faculty member(s)</li>
            <li>{mapPlan.counts.rooms} room(s) (available Mon–Fri 08:00–16:00 to this department)</li><li>plus any missing sections and course offerings</li></ul>
          <p className="muted small">Existing records are reused. {mapBusy && mapBusy !== "plan" ? mapBusy : ""}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

function FileDrop({ label, hint, file, onFile }) {
  const ref = useRef(null);
  return (
    <div className="field">{label}
      <div className={`drop ${file ? "has" : ""}`} onClick={() => ref.current.click()} onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files[0]) onFile(e.dataTransfer.files[0]); }} role="button" tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && ref.current.click()}>
        {file ? <><b>{file.name}</b><span>{(file.size / 1024).toFixed(1)} KB · click to replace</span></> : <><b>Choose from desktop</b><span>{hint}</span></>}
        <input ref={ref} type="file" accept=".csv,.xlsx,.xls" hidden onChange={(e) => e.target.files[0] && onFile(e.target.files[0])} />
      </div>
    </div>
  );
}

function CreateCatalogModal({ kind, onClose, onCreated }) {
  const [f, setF] = useState({ code: "", name: "", start_date: "", end_date: "", timezone: "Asia/Karachi" });
  const [err, setErr] = useState(""); const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function save() {
    setBusy(true); setErr("");
    try {
      const body = kind === "department" ? { code: f.code, name: f.name } : { code: f.code, name: f.name, start_date: f.start_date, end_date: f.end_date, timezone: f.timezone, status: "active" };
      onCreated(await createCatalog(kind === "department" ? "departments" : "academic-terms", body));
    } catch (e) { setErr(e.message); setBusy(false); }
  }
  return (
    <Modal title={kind === "department" ? "New department" : "New academic term"} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !f.code || !f.name} onClick={save}>{busy ? "Saving…" : "Create"}</button></>}>
      <div className="stack">
        <label className="field">Code<input value={f.code} onChange={set("code")} placeholder={kind === "department" ? "CS" : "FA26"} /></label>
        <label className="field">Name<input value={f.name} onChange={set("name")} placeholder={kind === "department" ? "Computer Science" : "Fall 2026"} /></label>
        {kind === "term" && <>
          <div className="grid2"><label className="field">Start date<input type="date" value={f.start_date} onChange={set("start_date")} /></label>
            <label className="field">End date<input type="date" value={f.end_date} onChange={set("end_date")} /></label></div>
          <label className="field">Timezone (IANA)<input value={f.timezone} onChange={set("timezone")} /></label></>}
        <ErrorBox error={err} />
      </div>
    </Modal>
  );
}
