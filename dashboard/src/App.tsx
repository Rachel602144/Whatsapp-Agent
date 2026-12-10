import { useEffect, useState } from "react";
import { api } from "./api";
import { usePolling } from "./format";
import { AlertsPage } from "./pages/AlertsPage";
import { BookingsPage } from "./pages/BookingsPage";
import { InboxPage } from "./pages/InboxPage";
import { LoginPage } from "./pages/LoginPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SimulatorPage } from "./pages/SimulatorPage";
import { VisitsPage } from "./pages/VisitsPage";
import type { AppStatus, Overview } from "./types";

type PageName = "inbox" | "simulator" | "bookings" | "visits" | "alerts" | "settings";

function readPageFromHash(): PageName {
  const page = window.location.hash.replace("#", "");
  return (["inbox", "simulator", "bookings", "visits", "alerts", "settings"] as const).find((name) => name === page) ?? "inbox";
}

export function App() {
  const [authState, setAuthState] = useState<"checking" | "logged_out" | "logged_in">("checking");

  useEffect(() => {
    api
      .get<{ loggedIn: boolean }>("/api/auth/me")
      .then((result) => setAuthState(result.loggedIn ? "logged_in" : "logged_out"))
      .catch(() => setAuthState("logged_out"));
    const onLoggedOut = () => setAuthState("logged_out");
    window.addEventListener("v2p:logged-out", onLoggedOut);
    return () => window.removeEventListener("v2p:logged-out", onLoggedOut);
  }, []);

  if (authState === "checking") return <div className="center-screen">Loading…</div>;
  if (authState === "logged_out") return <LoginPage onLoggedIn={() => setAuthState("logged_in")} />;
  return <Shell onLogout={() => setAuthState("logged_out")} />;
}

function ModeBadge({ status }: { status: AppStatus }) {
  const labels = { off: "Bot off", suggestive: "Suggestive: drafts for approval", autopilot: "Autopilot: replies on its own" };
  return (
    <span className={`mode-badge mode-${status.effectiveMode}`} title={status.settingsMode !== status.effectiveMode ? "Autopilot is held back to drafts until demo data is replaced" : undefined}>
      <span className="mode-dot" />
      {labels[status.effectiveMode]}
    </span>
  );
}

function Shell({ onLogout }: { onLogout: () => void }) {
  const [page, setPage] = useState<PageName>(readPageFromHash);
  const { data: status } = usePolling(() => api.get<AppStatus>("/api/status"), 5000, []);
  const { data: overview } = usePolling(() => api.get<Overview>("/api/overview"), 8000, []);

  useEffect(() => {
    const onHashChange = () => setPage(readPageFromHash());
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = (next: PageName) => {
    window.location.hash = next;
    setPage(next);
  };

  const navigationItems: Array<{ name: PageName; label: string; count?: number; hidden?: boolean }> = [
    { name: "inbox", label: "Inbox", count: (overview?.pending_drafts ?? 0) + (overview?.open_handoffs ?? 0) },
    { name: "simulator", label: "Simulator", hidden: status?.whatsAppMode !== "simulator" },
    { name: "bookings", label: "Bookings", count: overview?.awaiting_confirmation },
    { name: "visits", label: "Visits & calls", count: overview?.upcoming_visits },
    { name: "alerts", label: "Team alerts" },
    { name: "settings", label: "Settings" },
  ];

  const logout = async () => {
    await api.post("/api/auth/logout");
    onLogout();
  };

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">V2</span>
          <div>
            <div className="brand-name">V2 Paradise</div>
            <div className="brand-sub">WhatsApp booking agent</div>
          </div>
        </div>
        <nav className="nav">
          {navigationItems
            .filter((item) => !item.hidden)
            .map((item) => (
              <button key={item.name} className={`nav-item ${page === item.name ? "active" : ""}`} onClick={() => navigate(item.name)}>
                {item.label}
                {item.count ? <span className="nav-count">{item.count}</span> : null}
              </button>
            ))}
        </nav>
        <div className="topbar-right">
          {status && <ModeBadge status={status} />}
          <button className="link-button" onClick={logout}>
            Log out
          </button>
        </div>
      </header>

      {status && (status.usingDemoData || !status.llmConfigured || (status.whatsAppMode === "cloud_api" && !status.razorpayConfigured && status.paymentsMode !== "off")) && (
        <div className="warning-strip">
          {status.usingDemoData && (
            <span>
              ⚠️ Demo prices and policies are still in place. Replace them in <a href="#settings">Settings</a>, then untick "Using demo data".
              {status.whatsAppMode === "cloud_api" && " Until then the bot only drafts replies."}
            </span>
          )}
          {!status.llmConfigured && <span>⚠️ No AI key is set (GROQ_API_KEY, OPENROUTER_API_KEY or ANTHROPIC_API_KEY), so the bot cannot reply.</span>}
          {status.whatsAppMode === "cloud_api" && !status.razorpayConfigured && status.paymentsMode !== "off" && (
            <span>⚠️ Razorpay keys are missing, so payment links can't be created.</span>
          )}
        </div>
      )}

      <main className="page">
        {page === "inbox" && <InboxPage />}
        {page === "simulator" && <SimulatorPage />}
        {page === "bookings" && <BookingsPage />}
        {page === "visits" && <VisitsPage />}
        {page === "alerts" && <AlertsPage />}
        {page === "settings" && <SettingsPage />}
      </main>
    </div>
  );
}
