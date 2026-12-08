# Smart Timetable Optimizer — Frontend (React + Vite)

Sign-in page → one shared header with three modules: **Timetable Generation**, **Clash Detection**, **Version History**.
All data comes from the FastAPI backend in `../backend` (`/api/v1`). Nothing is hard-coded.

## Quickest way (frontend + backend together)
1. Database: catalog writes need MongoDB **transactions**. Either create a free MongoDB Atlas cluster, or run `docker compose up -d` in the project root and use
   `DATABASE_URL=mongodb://localhost:27017/?replicaSet=rs0&directConnection=true`.
2. Copy `backend/.env.example` to `backend/.env` and set `DATABASE_URL`.
3. Run `.\start.ps1` (Windows; or `start.bat` / `./start.sh`). It builds the React app on first run and serves app + API on **http://127.0.0.1:8000**.

A warning banner appears under the header if the backend cannot reach MongoDB. A plain "server error" while creating a department/term almost always means the database is unreachable or is a standalone MongoDB without transaction support.

## Run (development, two terminals)

```powershell
# 1. backend (needs MongoDB with transactions, e.g. Atlas or a replica set)
cd backend
.\venv\Scripts\Activate.ps1
python -m uvicorn app.main:app --reload          # http://127.0.0.1:8000

# 2. frontend
cd ..\frontend
npm install
npm run dev                                      # http://localhost:5173
```

Vite proxies `/api` to `http://127.0.0.1:8000`, so no CORS setup is needed. For another backend URL set
`VITE_BACKEND_URL` (dev proxy) or `VITE_API_BASE_URL` (production build) — see `.env.example`.

## Module 1 — Timetable Generation (5 steps)
1. **Upload** the department allocation file and the hall/classroom file (CSV/XLSX/XLS, picked from the desktop). Choose department and term (create new ones inline).
2. **Review & edit** the parsed table (semester, teacher, course, room, Theory/Lab class, hours, meetings, duration). Each edit is saved to the backend draft. *Map rows to catalog* creates/links the catalog records the backend needs, then **Finalize & save** validates and confirms the snapshot.
3. **Generate** a random timetable (CP-SAT alternatives are persisted; one is picked at random, "Show another alternative" re-rolls).
4. **Off days**: tick semesters and choose none / 1 / 2 / 3 off days (Mon–Fri, 08:00–16:00). The solver picks the actual days.
5. **Smart timetable**: weekly grid of the saved adjusted version, plus shortcuts to Clash Detection / Version History.

## Module 2 — Clash Detection
Create session (name, term, one saved version per timetable) → report (session info, summary, four conflict categories, table, detail modal, participants) → **Resolve Conflicts** (generate suggestions → review original vs suggested → select → confirm → apply as a new version). Previous sessions are listed with *View Report*.

## Module 3 — Version History
Timetable picker, version timeline, read-only version details with filters, **Compare Versions** (added/removed/modified + policy snapshots), **Provenance** with lineage and audit events, and **Restore This Version** with confirmation. Backend error messages are shown verbatim.

## Things you must know (backend gaps found while integrating)
| Gap | What the frontend does instead |
| --- | --- |
| **No authentication in the backend** | Sign-in is a browser-local gate (accounts in `localStorage`, salted SHA-256). It protects the UI only, not the API. If the backend later issues bearer tokens, put one in the session's `token` and it is sent automatically; 401 responses sign the user out. |
| **No "list timetables" endpoint** (and no timetable GET) | Timetables created by Smart Adjustment are remembered in the browser; others can be added by ID. Academic term for an ID-added timetable must be chosen by the user. |
| **No "list clash sessions" endpoint** | "Previous Detection Sessions" shows sessions created in this browser; reports are reloaded live. |
| **No "current version" field** | The newest version number is treated as current (versions are append-only and the pointer moves on every publish/restore/resolution). |
| Clash entries reference DB entry ids, history entries expose `entry_key` | Course/teacher/room in conflict details and resolution options are located by weekday + time window + resource in the saved version. Exposing the entry id in `HistoryEntryResponse` would make this exact. |
| Audit events carry no actor | The audit table shows "not returned by API". |
| `scope_policy_hash` is required to persist a run but is not returned by generation | The generation snapshot hash is sent. |
| Importer does not map labels to catalog records | *Map rows to catalog* (explicit, confirmed by the user) creates missing programs, courses, faculty, rooms (Mon–Fri 08:00–16:00, department-scoped), sections and offerings. |
| Faculty-availability default policy | Not created automatically (policy decision). If generation reports it is unconfigured, create the `FACULTY_AVAILABILITY_DEFAULT` constraint via `/api/v1/catalog/scheduling-constraints`. |

## Not verified
This environment had no network, so `npm install`, a build and a live run against MongoDB could not be executed here. All sources passed a syntax/import check; please run `npm install && npm run dev` and report any runtime error.
