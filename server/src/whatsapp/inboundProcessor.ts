import type { AppContext } from "../appContext.js";
import { findBooking } from "../domain/bookings.js";
import type { Contact } from "../domain/contacts.js";
import { describeContactForStaff, openHandoff, recordInboundActivity, upsertContactFromWhatsAppIdentity } from "../domain/contacts.js";
import { formatInstantForGuests } from "../domain/dates.js";
import { applyDeliveryStatus, insertInboundMessage } from "../domain/messages.js";
import type { ResortSettings } from "../domain/settings.js";
import { effectiveAutomationMode, loadSettings } from "../domain/settings.js";
import { findSiteVisit, updateSiteVisitStatus } from "../domain/siteVisits.js";
import { raiseTeamAlert } from "../domain/teamAlerts.js";
import { scheduleAgentReply } from "../jobs/jobQueue.js";
import { confirmPaymentReceived, findPaymentByReference } from "../payments/paymentService.js";
import { sendTextToContact } from "./sender.js";
import type { InboundContent, ParsedInboundMessage, ParsedPaymentStatus } from "./webhookParser.js";
import { parseWhatsAppWebhook, renderInboundContent } from "./webhookParser.js";

export const REMINDER_BUTTON_PREFIXES = {
  checkInConfirm: "CHECKIN_CONFIRM",
  checkInChange: "CHECKIN_CHANGE",
  visitConfirm: "VISIT_CONFIRM",
  visitReschedule: "VISIT_RESCHEDULE",
} as const;

function readButtonPayload(content: InboundContent): string | null {
  if (content.kind === "button_reply") return content.buttonId;
  if (content.kind === "template_button") return content.payload;
  return null;
}

/**
 * Handles taps on reminder buttons in code, without the AI.
 * Returns whether the AI should still look at the message afterwards.
 */
async function handleReminderButton(
  app: AppContext,
  settings: ResortSettings,
  contact: Contact,
  payload: string,
  sendAcknowledgements: boolean,
): Promise<{ handled: boolean; continueToAgent: boolean }> {
  const match = /^([A-Z_]+):(\d+)$/.exec(payload);
  if (!match) return { handled: false, continueToAgent: true };
  const [, action, idText] = match;
  const referenceId = Number(idText);
  const acknowledge = async (text: string) => {
    if (sendAcknowledgements) await sendTextToContact(app, contact, text, { author: "system" });
  };

  if (action === REMINDER_BUTTON_PREFIXES.checkInConfirm || action === REMINDER_BUTTON_PREFIXES.checkInChange) {
    const booking = await findBooking(app.database, referenceId);
    if (!booking || booking.contactId !== contact.id) return { handled: false, continueToAgent: true };
    if (action === REMINDER_BUTTON_PREFIXES.checkInConfirm) {
      await acknowledge(`Thank you for confirming 🙏 See you soon at ${settings.resortProfile.name}!`);
      return { handled: true, continueToAgent: false };
    }
    await openHandoff(app.database, contact.id, `Guest wants to change booking #${booking.id}`, true);
    await raiseTeamAlert(app, settings, {
      alertType: "handoff",
      title: `✏️ Booking change requested: #${booking.id}`,
      details: `${describeContactForStaff(contact)} tapped "Need changes" on the check-in reminder. Call them.`,
      contactId: contact.id,
    });
    await acknowledge("Sure ji, our team will call you shortly to help with the change 🙏");
    return { handled: true, continueToAgent: false };
  }

  if (action === REMINDER_BUTTON_PREFIXES.visitConfirm || action === REMINDER_BUTTON_PREFIXES.visitReschedule) {
    const visit = await findSiteVisit(app.database, referenceId);
    if (!visit || visit.contactId !== contact.id) return { handled: false, continueToAgent: true };
    if (action === REMINDER_BUTTON_PREFIXES.visitConfirm) {
      await updateSiteVisitStatus(app.database, visit.id, "confirmed");
      await acknowledge(`Confirmed ✅ See you on ${formatInstantForGuests(visit.scheduledFor)}.`);
      return { handled: true, continueToAgent: false };
    }
    await updateSiteVisitStatus(app.database, visit.id, "reschedule_requested");
    await raiseTeamAlert(app, settings, {
      alertType: "visit_booked",
      title: `🔁 Reschedule requested for ${visit.visitType === "site_visit" ? "site visit" : "call"} #${visit.id}`,
      details: `${describeContactForStaff(contact)} wants to move ${formatInstantForGuests(visit.scheduledFor)}. The bot will ask for a new time.`,
      contactId: contact.id,
    });
    return { handled: true, continueToAgent: true };
  }
  return { handled: false, continueToAgent: true };
}

async function processInboundMessage(app: AppContext, settings: ResortSettings, message: ParsedInboundMessage): Promise<void> {
  const { contact, isNew } = await upsertContactFromWhatsAppIdentity(
    app.database,
    {
      phoneNumber: message.sender.phoneNumber,
      whatsAppUserId: message.sender.whatsAppUserId,
      profileName: message.sender.profileName,
      username: message.sender.username,
    },
    settings.team.alertPhoneNumbers,
  );
  const stored = await insertInboundMessage(app.database, {
    contactId: contact.id,
    messageType: message.content.kind,
    bodyText: renderInboundContent(message.content),
    payload: { ...message.content, sentAtByWhatsApp: message.receivedAt.toISOString() },
    whatsAppMessageId: message.whatsAppMessageId,
    storedAt: app.clock(),
  });
  if (!stored) return; // WhatsApp re-delivered a message we already have.

  await recordInboundActivity(app.database, contact.id, message.receivedAt);
  const refreshedContact: Contact = { ...contact, lastInboundAt: message.receivedAt };
  app.transport.markMessageAsRead(message.whatsAppMessageId).catch((error: unknown) => {
    app.logger.warn("Could not mark message as read", { error });
  });
  if (contact.isStaff) return;

  const mode = effectiveAutomationMode(settings, app.config.whatsApp.mode);
  if (isNew) {
    await raiseTeamAlert(app, settings, {
      alertType: "new_lead",
      title: `🔥 New lead: ${describeContactForStaff(refreshedContact)}`,
      details: `First message: "${renderInboundContent(message.content).slice(0, 200)}"`,
      contactId: contact.id,
    });
  }

  let continueToAgent = true;
  const payload = readButtonPayload(message.content);
  if (payload) {
    const result = await handleReminderButton(app, settings, refreshedContact, payload, mode !== "off");
    continueToAgent = result.continueToAgent;
  }
  if (!continueToAgent || mode === "off" || message.content.kind === "reaction") return;

  const delaySeconds = settings.automation.replyDelaySeconds;
  await scheduleAgentReply(app.database, contact.id, new Date(app.clock().getTime() + delaySeconds * 1000));
  if (delaySeconds === 0) app.requestImmediateJobProcessing();
}

async function processPaymentStatus(app: AppContext, settings: ResortSettings, paymentStatus: ParsedPaymentStatus): Promise<void> {
  const payment = await findPaymentByReference(app.database, paymentStatus.referenceId);
  if (!payment) {
    app.logger.warn("WhatsApp payment status for an unknown reference", { referenceId: paymentStatus.referenceId });
    return;
  }
  if (paymentStatus.status === "captured" && paymentStatus.transactionStatus === "success") {
    await confirmPaymentReceived(app, settings, { paymentId: payment.id, amountPaidPaise: paymentStatus.amountPaise, rawEvent: paymentStatus.raw });
    return;
  }
  // Pending or failed attempts: keep the latest event. The guest can retry on the same card until it expires.
  await app.database.query("update payments set raw_last_event = $2 where id = $1 and status = 'created'", [payment.id, JSON.stringify(paymentStatus.raw)]);
}

/** Everything that happens when WhatsApp calls our webhook. Shared by the real webhook and the simulator. */
export async function processWhatsAppWebhookPayload(
  app: AppContext,
  body: unknown,
): Promise<{ inboundMessages: number; statuses: number; paymentStatuses: number }> {
  const parsed = parseWhatsAppWebhook(body, app.clock());
  if (parsed.inboundMessages.length + parsed.messageStatuses.length + parsed.paymentStatuses.length === 0) {
    return { inboundMessages: 0, statuses: 0, paymentStatuses: 0 };
  }
  const settings = await loadSettings(app.database);
  for (const message of parsed.inboundMessages) {
    await processInboundMessage(app, settings, message);
  }
  for (const status of parsed.messageStatuses) {
    await applyDeliveryStatus(app.database, status.whatsAppMessageId, status.status, status.errorDetail);
  }
  for (const paymentStatus of parsed.paymentStatuses) {
    await processPaymentStatus(app, settings, paymentStatus);
  }
  return {
    inboundMessages: parsed.inboundMessages.length,
    statuses: parsed.messageStatuses.length,
    paymentStatuses: parsed.paymentStatuses.length,
  };
}
