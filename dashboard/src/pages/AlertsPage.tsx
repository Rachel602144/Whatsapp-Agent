import { api } from "../api";
import { formatDateTime, usePolling } from "../format";
import type { TeamAlert } from "../types";

export function AlertsPage() {
  const { data: alerts } = usePolling(() => api.get<TeamAlert[]>("/api/alerts"), 6000, []);
  return (
    <div className="content-page">
      <div className="page-header">
        <h2>Team alerts</h2>
      </div>
      <p className="muted">Everything the bot told the team. Alerts also go to the team WhatsApp numbers set in Settings.</p>
      <div className="alert-list">
        {alerts?.map((alert) => (
          <div key={alert.id} className={`alert-item alert-${alert.alertType}`}>
            <div className="alert-top">
              <strong>{alert.title}</strong>
              <span className="muted small">{formatDateTime(alert.createdAt)}</span>
            </div>
            <div>{alert.details}</div>
            {alert.contactId && (
              <a className="small" href="#inbox">
                Open inbox
              </a>
            )}
            <div className="muted small">Delivery: {alert.deliverySummary || "pending"}</div>
          </div>
        ))}
        {alerts?.length === 0 && <div className="empty-state">No alerts yet.</div>}
      </div>
    </div>
  );
}
