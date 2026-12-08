import { useState } from "react";
import { useAuth } from "./AuthContext.jsx";

export default function LoginPage() {
  const { signIn, register, hasAccounts } = useAuth();
  const [mode, setMode] = useState(hasAccounts() ? "signin" : "register");
  const [form, setForm] = useState({ name: "", username: "", password: "", confirm: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    setError("");
    if (mode === "register") {
      if (form.password.length < 6) return setError("Use a password of at least 6 characters.");
      if (form.password !== form.confirm) return setError("Passwords do not match.");
      if (!form.name.trim() || !form.username.trim()) return setError("Name and username are required.");
    }
    setBusy(true);
    try {
      if (mode === "signin") await signIn(form.username, form.password);
      else await register(form);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-shell">
      <aside className="login-art" aria-hidden="true">
        <div className="login-grid">
          {Array.from({ length: 35 }).map((_, i) => (
            <span key={i} className={`cell c${(i * 7 + (i % 5) * 3) % 6}`} />
          ))}
        </div>
        <h2>Fewer clashes.<br />Cleaner weeks.</h2>
        <p>Generate, audit and version university timetables from one workspace.</p>
      </aside>
      <main className="login-card">
        <div className="brand-mark">STO</div>
        <h1>{mode === "signin" ? "Sign in" : "Create your account"}</h1>
        <p className="muted">Smart Timetable Optimizer</p>
        <form onSubmit={submit} className="stack">
          {mode === "register" && (
            <label className="field">Full name
              <input value={form.name} onChange={set("name")} autoComplete="name" />
            </label>
          )}
          <label className="field">Username
            <input value={form.username} onChange={set("username")} autoComplete="username" />
          </label>
          <label className="field">Password
            <input type="password" value={form.password} onChange={set("password")} autoComplete={mode === "signin" ? "current-password" : "new-password"} />
          </label>
          {mode === "register" && (
            <label className="field">Confirm password
              <input type="password" value={form.confirm} onChange={set("confirm")} autoComplete="new-password" />
            </label>
          )}
          {error && <div className="alert error" role="alert">{error}</div>}
          <button className="btn primary" disabled={busy}>{busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}</button>
        </form>
        <button className="link" onClick={() => { setMode(mode === "signin" ? "register" : "signin"); setError(""); }}>
          {mode === "signin" ? "New here? Create an account" : "Already registered? Sign in"}
        </button>
        <p className="fine">Accounts are stored in this browser only; the backend has no authentication yet.</p>
      </main>
    </div>
  );
}
