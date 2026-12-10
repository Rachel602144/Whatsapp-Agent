import { useState } from "react";
import { api } from "../api";
import { formatDateTime, humanize, usePolling } from "../format";
import type { SiteVisit } from "../types";

const VISIT_STATUSES: SiteVisit["status"][] = ["scheduled", "confirmed", "reschedule_requested", "completed", "cancelled"];

export function VisitsPage() {
  const { data: visits, reload } = usePolling(() => api.get<SiteVisit[]>("/api/site-visits"), 10000, []);
  const [error, setError] = useState<string | null>(null);

  const changeStatus = async (visitId: number, status: SiteVisit["status"]) => {
    setError(null);
    try {
      await api.post(`/api/site-visits/${visitId}/status`, { status });
      await reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  return (
    <div className="content-page">
      <div className="page-header">
        <h2>Site visits & calls</h2>
      </div>
      {error && <div className="error-text">{error}</div>}
      <table className="data-table">
        <thead>
          <tr>
            <th>When</th>
            <th>Type</th>
            <th>Guest</th>
            <th>Notes</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {visits?.map((visit) => (
            <tr key={visit.id}>
              <td>{formatDateTime(visit.scheduledFor)}</td>
              <td>{visit.visitType === "site_visit" ? "🏡 Site visit" : "📞 Call"}</td>
              <td>{visit.guestName ?? `Contact #${visit.contactId}`}</td>
              <td className="small">{visit.notes}</td>
              <td>
                <select value={visit.status} onChange={(event) => changeStatus(visit.id, event.target.value as SiteVisit["status"])}>
                  {VISIT_STATUSES.map((status) => (
                    <option key={status} value={status}>
                      {humanize(status)}
                    </option>
                  ))}
                </select>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {visits?.length === 0 && <div className="empty-state">No upcoming visits or calls.</div>}
    </div>
  );
}
