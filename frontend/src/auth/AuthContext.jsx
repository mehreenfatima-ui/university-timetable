import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { setTokenProvider, setUnauthorizedHandler } from "../api/client.js";

// IMPORTANT: the backend currently has no authentication endpoints (see
// backend/README.md "Security limitation"). This provider therefore implements a
// browser-local sign-in gate: accounts live in this browser only and passwords are
// stored as salted SHA-256 hashes. It controls access to the UI, NOT to the API.
// If the backend later issues bearer tokens, store one in `session.token` and it
// is attached to every request automatically.
const USERS_KEY = "sto.users.v1";
const SESSION_KEY = "sto.session.v1";
const Ctx = createContext(null);

async function hash(password, salt) {
  const data = new TextEncoder().encode(`${salt}:${password}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const readUsers = () => {
  try {
    return JSON.parse(localStorage.getItem(USERS_KEY) || "[]");
  } catch {
    return [];
  }
};

export function AuthProvider({ children }) {
  const [session, setSession] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    } catch {
      return null;
    }
  });

  const signOut = useCallback(() => {
    localStorage.removeItem(SESSION_KEY);
    setSession(null);
  }, []);

  useEffect(() => {
    setTokenProvider(() => session?.token || null);
    setUnauthorizedHandler(signOut);
  }, [session, signOut]);

  const signIn = useCallback(async (username, password) => {
    const u = readUsers().find((x) => x.username.toLowerCase() === username.trim().toLowerCase());
    if (!u || (await hash(password, u.salt)) !== u.hash) throw new Error("Incorrect username or password.");
    const s = { username: u.username, name: u.name, token: null };
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    setSession(s);
  }, []);

  const register = useCallback(async ({ name, username, password }) => {
    const users = readUsers();
    if (users.some((x) => x.username.toLowerCase() === username.trim().toLowerCase()))
      throw new Error("That username is already registered.");
    const salt = crypto.getRandomValues(new Uint32Array(4)).join("-");
    users.push({ name: name.trim(), username: username.trim(), salt, hash: await hash(password, salt) });
    localStorage.setItem(USERS_KEY, JSON.stringify(users));
    const s = { username: username.trim(), name: name.trim(), token: null };
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    setSession(s);
  }, []);

  const value = useMemo(
    () => ({ user: session, signIn, register, signOut, hasAccounts: () => readUsers().length > 0 }),
    [session, signIn, register, signOut]
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
export const useAuth = () => useContext(Ctx);
