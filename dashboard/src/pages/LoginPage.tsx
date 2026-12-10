import { useState } from "react";
import type { FormEvent } from "react";
import { api } from "../api";

export function LoginPage({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post("/api/auth/login", { password });
      onLoggedIn();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Login failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center-screen login-screen">
      <form className="login-card" onSubmit={submit}>
        <span className="brand-mark large">V2</span>
        <h1>V2 Paradise</h1>
        <p className="muted">WhatsApp booking agent</p>
        <label>
          Admin password
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoFocus required />
        </label>
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy || !password}>
          {busy ? "Checking…" : "Log in"}
        </button>
      </form>
    </div>
  );
}
