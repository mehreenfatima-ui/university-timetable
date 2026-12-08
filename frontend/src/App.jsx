import { useEffect, useState } from "react";
import { api } from "./api/client.js";
import { useAuth } from "./auth/AuthContext.jsx";
import LoginPage from "./auth/LoginPage.jsx";
import GenerationModule from "./modules/generation/GenerationModule.jsx";
import ClashModule from "./modules/clash/ClashModule.jsx";
import HistoryModule from "./modules/history/HistoryModule.jsx";

const TABS = [
  { id: "generation", label: "Timetable Generation" },
  { id: "clash", label: "Clash Detection" },
  { id: "history", label: "Version History" },
];

function useBackendStatus(enabled) {
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!enabled) return undefined;
    let live = true;
    const check = () => api.get("/health/ready")
      .then(() => live && setProblem(""))
      .catch((e) => live && setProblem(e.status === 503
        ? "The backend is running but cannot reach MongoDB. Check DATABASE_URL in backend/.env (use Atlas or a replica set, e.g. docker compose up -d)."
        : e.message));
    check();
    const t = setInterval(check, 20000);
    return () => { live = false; clearInterval(t); };
  }, [enabled]);
  return problem;
}

export default function App() {
  const { user, signOut } = useAuth();
  const problem = useBackendStatus(!!user);
  const [tab, setTab] = useState("generation");
  const [focus, setFocus] = useState("");
  if (!user) return <LoginPage />;
  const navigate = (id, timetableId) => { if (timetableId) setFocus(timetableId); setTab(id); window.scrollTo({ top: 0 }); };
  return (
    <div className="app">
      <header className="app-header">
        <div className="brand"><span className="brand-mark sm">STO</span><span>Smart Timetable Optimizer</span></div>
        <nav aria-label="Modules">
          {TABS.map((t) => (
            <button key={t.id} className={tab === t.id ? "active" : ""} aria-current={tab === t.id ? "page" : undefined} onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </nav>
        <div className="user"><span>{user.name || user.username}</span><button className="btn small ghost" onClick={signOut}>Sign out</button></div>
      </header>
      {problem && <div className="status-banner" role="alert">⚠ {problem}</div>}
      <main className="app-main">
        {/* All modules stay mounted so in-progress work survives tab switches. */}
        <div hidden={tab !== "generation"}><GenerationModule onNavigate={navigate} /></div>
        <div hidden={tab !== "clash"}><ClashModule onNavigate={navigate} /></div>
        <div hidden={tab !== "history"}><HistoryModule focusTimetable={focus} /></div>
      </main>
    </div>
  );
}
