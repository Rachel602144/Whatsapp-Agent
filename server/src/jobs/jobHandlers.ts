import type { AppContext } from "../appContext.js";
import { handOffAfterAgentFailure, runAgentTurn } from "../agent/runAgentTurn.js";
import { findBooking } from "../domain/bookings.js";
import { findRoomType } from "../domain/catalog.js";
import type { Contact } from "../domain/contacts.js";
import { findContactById, guestNameForConversation, incrementFollowUpsSent } from "../domain/contacts.js";
import { formatDateForGuests, formatInstantForGuests, isWithinCustomerServiceWindow } from "../domain/dates.js";
import type { ResortSettings } from "../domain/settings.js";
import { effectiveAutomationMode, loadSettings } from "../domain/settings.js";
import { findSiteVisit } from "../domain/siteVisits.js";
import { raiseTeamAlert } from "../domain/teamAlerts.js";
import { expireHeldBookingIfUnpaid } from "../payments/paymentService.js";
import type { OutboundMessageBody } from "../whatsapp/outboundMessages.js";
import { buildReplyButtonsMessage, buildTemplateMessage } from "../whatsapp/outboundMessages.js";
import { REMINDER_BUTTON_PREFIXES } from "../whatsapp/inboundProcessor.js";
import { sendMessageToContact } from "../whatsapp/sender.js";
import type { ScheduledJob } from "./jobQueue.js";

/** Thrown to make the scheduler retry the job later. */
export class RetryableJobError extends Error {}

/**
 * Sends a reminder with Confirm / Change buttons. Inside the 24-hour window it uses free interactive
 * buttons. Outside it, it needs an approved template, and is skipped if none is set up.
 */
async function sendReminderWithButtons(
  app: AppContext,
  settings: ResortSettings,
  contact: Contact,
  input: { bodyText: string; buttons: Array<{ id: string; title: string }>; templateName: string; templateParameters: string[] },
): Promise<string> {
  const insideWindow = isWithinCustomerServiceWindow(contact.lastInboundAt, app.clock());
  let body: OutboundMessageBody;
  let isTemplate = false;
  if (insideWindow) {
    body = buildReplyButtonsMessage(input.bodyText, input.buttons);
  } else if (input.templateName.trim()) {
    body = buildTemplateMessage(
      input.templateName.trim(),
      settings.automation.templates.languageCode,
      input.templateParameters,
      input.buttons.map((button) => button.id),
    );
    isTemplate = true;
  } else {
    return "skipped: outside the 24-hour window and no reminder template is set up";
  }
  const result = await sendMessageToContact(app, contact, body, { author: "system", isTemplate });
  if (!result.ok) throw new RetryableJobError(`Reminder send failed: ${result.errorDetail}`);
  return isTemplate ? "sent as template" : "sent";
}

async function runCheckInReminder(app: AppContext, job: ScheduledJob): Promise<string> {
  const settings = await loadSettings(app.database);
  if (!settings.automation.checkInReminder.enabled) return "skipped: check-in reminders are off";
  if (effectiveAutomationMode(settings, app.config.whatsApp.mode) === "off") return "skipped: automation is off";
  const booking = job.referenceId ? await findBooking(app.database, job.referenceId) : null;
  if (!booking || booking.status !== "confirmed" || booking.bookingKind !== "room_stay") return "skipped: booking not confirmed";
  const contact = booking.contactId ? await findContactById(app.database, booking.contactId) : null;
  if (!contact) return "skipped: no guest contact";
  const roomType = booking.roomTypeId ? await findRoomType(app.database, booking.roomTypeId) : null;
  const guestName = guestNameForConversation(contact) ?? booking.guestName;
  const checkInDate = formatDateForGuests(booking.checkInDate!);
  return sendReminderWithButtons(app, settings, contact, {
    bodyText: `Hi ${guestName}! 😊 Reminder: your check-in at ${settings.resortProfile.name} is tomorrow, ${checkInDate}, from ${settings.resortProfile.checkInTime}.\nBooking #${booking.id}: ${roomType?.name ?? "Room"} × ${booking.roomsCount}.\nPlease confirm 🙏`,
    buttons: [
      { id: `${REMINDER_BUTTON_PREFIXES.checkInConfirm}:${booking.id}`, title: "Confirm ✅" },
      { id: `${REMINDER_BUTTON_PREFIXES.checkInChange}:${booking.id}`, title: "Need changes" },
    ],
    templateName: settings.automation.templates.checkInReminder,
    templateParameters: [guestName, checkInDate, settings.resortProfile.name],
  });
}

async function runVisitReminder(app: AppContext, job: ScheduledJob): Promise<string> {
  const settings = await loadSettings(app.database);
  if (!settings.automation.visitReminder.enabled) return "skipped: visit reminders are off";
  if (effectiveAutomationMode(settings, app.config.whatsApp.mode) === "off") return "skipped: automation is off";
  const visit = job.referenceId ? await findSiteVisit(app.database, job.referenceId) : null;
  if (!visit || !["scheduled", "confirmed"].includes(visit.status)) return "skipped: visit not active";
  const contact = await findContactById(app.database, visit.contactId);
  if (!contact) return "skipped: no guest contact";
  const what = visit.visitType === "site_visit" ? "site visit" : "call with our team";
  const when = formatInstantForGuests(visit.scheduledFor);
  const guestName = guestNameForConversation(contact) ?? "there";
  return sendReminderWithButtons(app, settings, contact, {
    bodyText: `Hi ${guestName}! ⏰ Reminder: your ${what} with ${settings.resortProfile.name} is on ${when}.`,
    buttons: [
      { id: `${REMINDER_BUTTON_PREFIXES.visitConfirm}:${visit.id}`, title: "Confirm ✅" },
      { id: `${REMINDER_BUTTON_PREFIXES.visitReschedule}:${visit.id}`, title: "Reschedule" },
    ],
    templateName: settings.automation.templates.visitReminder,
    templateParameters: [guestName, what, when],
  });
}

async function runFollowUp(app: AppContext, job: ScheduledJob): Promise<string> {
  const settings = await loadSettings(app.database);
  const followUps = settings.automation.followUps;
  if (!followUps.enabled) return "skipped: follow-ups are off";
  if (effectiveAutomationMode(settings, app.config.whatsApp.mode) === "off") return "skipped: automation is off";
  const contact = job.contactId ? await findContactById(app.database, job.contactId) : null;
  if (!contact) return "skipped: no guest contact";
  if (contact.followUpsSent >= followUps.maxCount) return "skipped: follow-up limit reached";
  if (!["quoted", "negotiating", "payment_pending"].includes(contact.leadStage)) return `skipped: lead stage is ${contact.leadStage}`;
  const scheduledAfterText = typeof job.payload.scheduledAfterOutboundAt === "string" ? job.payload.scheduledAfterOutboundAt : null;
  const scheduledAfter = scheduledAfterText ? new Date(scheduledAfterText) : job.createdAt;
  if (contact.lastInboundAt && contact.lastInboundAt > scheduledAfter) return "skipped: the guest replied";

  const now = app.clock();
  if (isWithinCustomerServiceWindow(contact.lastInboundAt, now)) {
    const hours = contact.lastInboundAt ? (now.getTime() - contact.lastInboundAt.getTime()) / 3_600_000 : followUps.afterHours;
    const outcome = await runAgentTurn(app, contact.id, { kind: "follow_up", hoursSinceLastGuestMessage: hours });
    if (outcome.kind === "failed") throw new RetryableJobError(outcome.reason);
    return `follow-up ${outcome.kind}${outcome.kind === "skipped" ? `: ${outcome.reason}` : ""}`;
  }

  const templateName = settings.automation.templates.followUp.trim();
  if (!templateName) return "skipped: outside the 24-hour window and no follow-up template is set up";
  const result = await sendMessageToContact(
    app,
    contact,
    buildTemplateMessage(templateName, settings.automation.templates.languageCode, [guestNameForConversation(contact) ?? "there", settings.resortProfile.name]),
    { author: "system", isTemplate: true },
  );
  if (!result.ok) throw new RetryableJobError(result.errorDetail);
  await incrementFollowUpsSent(app.database, contact.id);
  return "follow-up template sent";
}

async function runAgentReply(app: AppContext, job: ScheduledJob): Promise<string> {
  if (!job.contactId) return "skipped: no contact";
  const outcome = await runAgentTurn(app, job.contactId, { kind: "reply" });
  if (outcome.kind === "failed") throw new RetryableJobError(outcome.reason);
  if (outcome.kind === "skipped") return `skipped: ${outcome.reason}`;
  if (outcome.kind === "drafted") return `draft #${outcome.draftId} waiting for approval`;
  return `sent ${outcome.messagesSent} message(s)${outcome.messagesFailed > 0 ? `, ${outcome.messagesFailed} failed` : ""}`;
}

async function runHoldExpiry(app: AppContext, job: ScheduledJob): Promise<string> {
  if (!job.referenceId || !(await expireHeldBookingIfUnpaid(app, job.referenceId))) return "skipped: booking no longer held";
  const settings = await loadSettings(app.database);
  // With online payment off, the guest may have paid the team without anyone marking it. Say so before the dates are resold.
  if (settings.payments.mode === "off") {
    await raiseTeamAlert(app, settings, {
      alertType: "system",
      title: `Hold released: booking #${job.referenceId}`,
      details: "The advance was not marked paid in time, so these dates are open again. If the guest already paid, open Bookings and click Mark paid now.",
      contactId: job.contactId,
    });
  }
  return "hold expired";
}

export async function runJob(app: AppContext, job: ScheduledJob): Promise<string> {
  switch (job.jobType) {
    case "agent_reply":
      return runAgentReply(app, job);
    case "follow_up":
      return runFollowUp(app, job);
    case "hold_expiry":
      return runHoldExpiry(app, job);
    case "check_in_reminder":
      return runCheckInReminder(app, job);
    case "visit_reminder":
      return runVisitReminder(app, job);
  }
}

/** Called when a job has failed every retry. For guest replies, hand the chat to the team. */
export async function onJobPermanentlyFailed(app: AppContext, job: ScheduledJob, errorMessage: string): Promise<void> {
  if (job.jobType === "agent_reply" && job.contactId) {
    await handOffAfterAgentFailure(app, job.contactId, errorMessage);
    return;
  }
  const settings = await loadSettings(app.database);
  await raiseTeamAlert(app, settings, {
    alertType: "system",
    title: `Background job failed: ${job.jobType} #${job.id}`,
    details: errorMessage.slice(0, 400),
    contactId: job.contactId,
  });
}
