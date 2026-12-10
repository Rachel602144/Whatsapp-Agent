import type { AppContext } from "../appContext.js";
import { queryOneRow } from "../db/database.js";
import { buildTemplateMessage, buildTextMessage } from "../whatsapp/outboundMessages.js";
import { sendMessageToContact } from "../whatsapp/sender.js";
import { findOrCreateStaffContactByPhone } from "./contacts.js";
import type { ResortSettings } from "./settings.js";

export type TeamAlertType = "new_lead" | "payment_received" | "visit_booked" | "handoff" | "system";

export interface TeamAlert {
  id: number;
  alertType: TeamAlertType;
  title: string;
  details: string;
  contactId: number | null;
  deliverySummary: string;
  createdAt: Date;
}

function isAlertTypeEnabled(settings: ResortSettings, alertType: TeamAlertType): boolean {
  const enabled = settings.team.alertsEnabled;
  switch (alertType) {
    case "new_lead":
      return enabled.newLead;
    case "payment_received":
      return enabled.paymentReceived;
    case "visit_booked":
      return enabled.visitBooked;
    case "handoff":
      return enabled.handoff;
    case "system":
      return true;
  }
}

/**
 * Records an alert for the dashboard and sends it to the team's WhatsApp numbers.
 * Never throws: a failed alert must not break a booking or a payment.
 */
export async function raiseTeamAlert(
  app: AppContext,
  settings: ResortSettings,
  input: { alertType: TeamAlertType; title: string; details: string; contactId: number | null },
): Promise<void> {
  try {
    const alertRow = await queryOneRow<{ id: number }>(
      app.database,
      "insert into team_alerts (alert_type, title, details, contact_id) values ($1, $2, $3, $4) returning id",
      [input.alertType, input.title, input.details, input.contactId],
    );

    if (!isAlertTypeEnabled(settings, input.alertType) || settings.team.alertPhoneNumbers.length === 0) {
      await app.database.query("update team_alerts set delivery_summary = $2 where id = $1", [
        alertRow.id,
        settings.team.alertPhoneNumbers.length === 0 ? "Dashboard only (no team numbers set)" : "Dashboard only (this alert type is switched off)",
      ]);
      return;
    }

    const deliveryNotes: string[] = [];
    const templateName = settings.automation.templates.teamAlert.trim();
    for (const phoneNumber of settings.team.alertPhoneNumbers) {
      const staffContact = await findOrCreateStaffContactByPhone(app.database, phoneNumber);
      const result = templateName
        ? await sendMessageToContact(
            app,
            staffContact,
            buildTemplateMessage(templateName, settings.automation.templates.languageCode, [input.title, input.details]),
            { author: "system", isTemplate: true },
          )
        : await sendMessageToContact(app, staffContact, buildTextMessage(`🔔 *${input.title}*\n${input.details}`), { author: "system" });
      if (result.ok) {
        deliveryNotes.push(`${phoneNumber}: sent`);
      } else if (result.reason === "outside_customer_service_window") {
        deliveryNotes.push(`${phoneNumber}: not sent (no message from this number in 24h, set up the team alert template)`);
      } else {
        deliveryNotes.push(`${phoneNumber}: failed (${result.errorDetail})`);
      }
    }
    await app.database.query("update team_alerts set delivery_summary = $2 where id = $1", [alertRow.id, deliveryNotes.join(" | ")]);
  } catch (error) {
    app.logger.error("Could not raise team alert", { alertType: input.alertType, title: input.title, error });
  }
}

export async function listTeamAlerts(app: AppContext, limit: number): Promise<TeamAlert[]> {
  const result = await app.database.query<{
    id: number;
    alert_type: TeamAlertType;
    title: string;
    details: string;
    contact_id: number | null;
    delivery_summary: string;
    created_at: Date;
  }>("select * from team_alerts order by created_at desc, id desc limit $1", [limit]);
  return result.rows.map((row) => ({
    id: row.id,
    alertType: row.alert_type,
    title: row.title,
    details: row.details,
    contactId: row.contact_id,
    deliverySummary: row.delivery_summary,
    createdAt: row.created_at,
  }));
}
