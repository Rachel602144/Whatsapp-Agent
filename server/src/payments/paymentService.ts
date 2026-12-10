import { randomBytes } from "node:crypto";
import type { AppContext } from "../appContext.js";
import { queryOneRow, queryOptionalRow } from "../db/database.js";
import type { DatabaseExecutor } from "../db/database.js";
import type { Booking } from "../domain/bookings.js";
import { describeBookingForAgent, findBooking, isInventoryStillFreeForBooking, lockBooking, updateBookingStatus } from "../domain/bookings.js";
import { findEventSpace, findRoomType, describeEventSlot } from "../domain/catalog.js";
import type { Contact } from "../domain/contacts.js";
import { advanceLeadStage, describeContactForStaff, findContactById, guestNameForConversation } from "../domain/contacts.js";
import { addDays, formatDateForGuests, formatInstantForGuests, resortDateAtTime } from "../domain/dates.js";
import { formatRupees } from "../domain/money.js";
import type { ResortSettings } from "../domain/settings.js";
import { raiseTeamAlert } from "../domain/teamAlerts.js";
import { cancelPendingJobs, enqueueJob } from "../jobs/jobQueue.js";
import type { OutboundMessageBody } from "../whatsapp/outboundMessages.js";
import { buildOrderDetailsMessage, buildOrderStatusMessage, buildTextMessage } from "../whatsapp/outboundMessages.js";
import { sendMessageToContact, sendTextToContact } from "../whatsapp/sender.js";

export type PaymentProvider = "razorpay_link" | "whatsapp_native" | "manual";
export type PaymentStatus = "created" | "paid" | "failed" | "expired" | "cancelled";

export interface Payment {
  id: number;
  bookingId: number;
  provider: PaymentProvider;
  referenceId: string;
  providerObjectId: string | null;
  amountRupees: number;
  status: PaymentStatus;
  paymentUrl: string | null;
  createdAt: Date;
  paidAt: Date | null;
}

interface PaymentRow {
  id: number;
  booking_id: number;
  provider: PaymentProvider;
  reference_id: string;
  provider_object_id: string | null;
  amount_rupees: number;
  status: PaymentStatus;
  payment_url: string | null;
  created_at: Date;
  paid_at: Date | null;
}

function mapPaymentRow(row: PaymentRow): Payment {
  return {
    id: row.id,
    bookingId: row.booking_id,
    provider: row.provider,
    referenceId: row.reference_id,
    providerObjectId: row.provider_object_id,
    amountRupees: row.amount_rupees,
    status: row.status,
    paymentUrl: row.payment_url,
    createdAt: row.created_at,
    paidAt: row.paid_at,
  };
}

export async function findPayment(database: DatabaseExecutor, paymentId: number): Promise<Payment | null> {
  const row = await queryOptionalRow<PaymentRow>(database, "select * from payments where id = $1", [paymentId]);
  return row ? mapPaymentRow(row) : null;
}

export async function findPaymentByReference(database: DatabaseExecutor, referenceId: string): Promise<Payment | null> {
  const row = await queryOptionalRow<PaymentRow>(database, "select * from payments where reference_id = $1", [referenceId]);
  return row ? mapPaymentRow(row) : null;
}

export async function findPaymentByProviderObjectId(database: DatabaseExecutor, providerObjectId: string): Promise<Payment | null> {
  const row = await queryOptionalRow<PaymentRow>(database, "select * from payments where provider_object_id = $1", [providerObjectId]);
  return row ? mapPaymentRow(row) : null;
}

export async function listPaymentsForBooking(database: DatabaseExecutor, bookingId: number): Promise<Payment[]> {
  const result = await database.query<PaymentRow>("select * from payments where booking_id = $1 order by id", [bookingId]);
  return result.rows.map(mapPaymentRow);
}

function newPaymentReference(bookingId: number): string {
  // Letters, digits and dashes only, at most 35 characters: valid for both WhatsApp and Razorpay.
  return `V2P-${bookingId}-${randomBytes(4).toString("hex")}`;
}

async function insertPayment(
  database: DatabaseExecutor,
  input: { bookingId: number; provider: PaymentProvider; referenceId: string; providerObjectId: string | null; amountRupees: number; paymentUrl: string | null; status?: PaymentStatus },
): Promise<Payment> {
  const row = await queryOneRow<PaymentRow>(
    database,
    `insert into payments (booking_id, provider, reference_id, provider_object_id, amount_rupees, status, payment_url, paid_at)
     values ($1, $2, $3, $4, $5, $6, $7, case when $6 = 'paid' then now() else null end) returning *`,
    [input.bookingId, input.provider, input.referenceId, input.providerObjectId, input.amountRupees, input.status ?? "created", input.paymentUrl],
  );
  return mapPaymentRow(row);
}

export interface PaymentMessage {
  body: OutboundMessageBody;
  metadata: Record<string, unknown>;
}

export interface PaymentRequestOutcome {
  payment: Payment | null;
  messages: PaymentMessage[];
  /** What the AI should know: what was sent and what to tell the guest. */
  summaryForAgent: string;
}

async function describeBookingItem(app: AppContext, booking: Booking): Promise<{ itemName: string; summary: string }> {
  if (booking.bookingKind === "room_stay") {
    const roomType = booking.roomTypeId ? await findRoomType(app.database, booking.roomTypeId) : null;
    return {
      itemName: "Room booking advance",
      summary: `${roomType?.name ?? "Room"} × ${booking.roomsCount}, ${formatDateForGuests(booking.checkInDate!)} to ${formatDateForGuests(booking.checkOutDate!)}`,
    };
  }
  const space = booking.eventSpaceId ? await findEventSpace(app.database, booking.eventSpaceId) : null;
  return {
    itemName: "Event date booking token",
    summary: `${space?.name ?? "Venue"}, ${describeEventSlot(booking.eventSlot!)}, ${formatDateForGuests(booking.eventDate!)}`,
  };
}

function guestPhoneForRazorpay(contact: Contact): string | null {
  return contact.phoneNumber ? `+${contact.phoneNumber}` : null;
}

async function createRazorpayLinkPayment(
  app: AppContext,
  booking: Booking,
  contact: Contact,
): Promise<{ payment: Payment; message: PaymentMessage } | { error: string }> {
  if (!app.razorpayClient) return { error: "Razorpay is not configured (RAZORPAY_* settings are empty)." };
  const { summary } = await describeBookingItem(app, booking);
  const referenceId = newPaymentReference(booking.id);
  const expireBy = booking.holdExpiresAt ?? new Date(app.clock().getTime() + 60 * 60_000);
  try {
    const link = await app.razorpayClient.createPaymentLink({
      amountRupees: booking.advanceRupees,
      description: `V2 Paradise booking #${booking.id}: ${summary}`,
      referenceId,
      customerName: guestNameForConversation(contact) ?? booking.guestName,
      customerContact: guestPhoneForRazorpay(contact),
      expireBy,
      notes: { booking_id: String(booking.id) },
    });
    const payment = await insertPayment(app.database, {
      bookingId: booking.id,
      provider: "razorpay_link",
      referenceId,
      providerObjectId: link.id,
      amountRupees: booking.advanceRupees,
      paymentUrl: link.shortUrl,
    });
    const text =
      `💳 *Advance payment: ${formatRupees(booking.advanceRupees)}*\n` +
      `Booking #${booking.id}: ${summary}\n` +
      `Pay securely here (UPI, cards, net banking): ${link.shortUrl}\n` +
      `This link holds your booking till ${formatInstantForGuests(expireBy)}.`;
    return { payment, message: { body: buildTextMessage(text, true), metadata: { paymentId: payment.id } } };
  } catch (error) {
    app.logger.error("Razorpay payment link creation failed", { bookingId: booking.id, error });
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function createNativeOrderPayment(
  app: AppContext,
  settings: ResortSettings,
  booking: Booking,
): Promise<{ payment: Payment; message: PaymentMessage } | { error: string }> {
  const configurationName = settings.payments.whatsAppPaymentConfigurationName.trim();
  if (!configurationName) return { error: "The WhatsApp payment configuration name is not set in Settings." };
  const { itemName, summary } = await describeBookingItem(app, booking);
  const referenceId = newPaymentReference(booking.id);
  const expiresAt = booking.holdExpiresAt ?? new Date(app.clock().getTime() + 60 * 60_000);
  try {
    const body = buildOrderDetailsMessage({
      bodyText: `Booking #${booking.id}: ${summary}\nPay the ${formatRupees(booking.advanceRupees)} advance here to confirm. Holds till ${formatInstantForGuests(expiresAt)}.`,
      footerText: settings.resortProfile.name.slice(0, 60),
      referenceId,
      paymentConfigurationName: configurationName,
      itemName,
      itemRetailerId: `booking-${booking.id}`,
      amountRupees: booking.advanceRupees,
      expiresAt,
      expirationDescription: "Your hold ends and the booking is released.",
      receipt: referenceId,
      notes: { booking_id: String(booking.id) },
      merchant: { name: settings.resortProfile.name, ...settings.payments.merchantAddress },
      now: app.clock(),
    });
    const payment = await insertPayment(app.database, {
      bookingId: booking.id,
      provider: "whatsapp_native",
      referenceId,
      providerObjectId: null,
      amountRupees: booking.advanceRupees,
      paymentUrl: null,
    });
    return { payment, message: { body, metadata: { paymentId: payment.id } } };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Creates the advance-payment request for a freshly held booking, per the payment mode in Settings. */
export async function createPaymentRequestForBooking(
  app: AppContext,
  settings: ResortSettings,
  booking: Booking,
  contact: Contact,
): Promise<PaymentRequestOutcome> {
  const mode = settings.payments.mode;
  if (mode === "off") {
    await raiseTeamAlert(app, settings, {
      alertType: "payment_received",
      title: `Collect advance: booking #${booking.id}`,
      details: `${describeContactForStaff(contact)} agreed to ${formatRupees(booking.totalRupees)}. Online payment is off, so collect the ${formatRupees(booking.advanceRupees)} advance and mark it paid in the dashboard.`,
      contactId: contact.id,
    });
    return {
      payment: null,
      messages: [],
      summaryForAgent: `Online payment is switched off. The team was alerted to collect the ${formatRupees(booking.advanceRupees)} advance. Tell the guest the team will share payment details shortly.`,
    };
  }

  const useNative =
    mode === "whatsapp_native" || (mode === "native_with_link_fallback" && settings.payments.whatsAppPaymentConfigurationName.trim() !== "");
  if (useNative) {
    const native = await createNativeOrderPayment(app, settings, booking);
    if ("payment" in native) {
      return {
        payment: native.payment,
        messages: [native.message],
        summaryForAgent: `A WhatsApp payment card for ${formatRupees(booking.advanceRupees)} will be sent right after your reply. The guest taps "Review and pay" on it.`,
      };
    }
    if (mode === "whatsapp_native") {
      await raiseTeamAlert(app, settings, {
        alertType: "system",
        title: `Payment card failed for booking #${booking.id}`,
        details: `${native.error} Collect the ${formatRupees(booking.advanceRupees)} advance manually.`,
        contactId: contact.id,
      });
      return { payment: null, messages: [], summaryForAgent: "The payment card could not be created. Tell the guest the team will send payment details shortly." };
    }
  }

  const link = await createRazorpayLinkPayment(app, booking, contact);
  if ("payment" in link) {
    return {
      payment: link.payment,
      messages: [link.message],
      summaryForAgent: `A Razorpay payment link for ${formatRupees(booking.advanceRupees)} will be sent right after your reply.`,
    };
  }
  await raiseTeamAlert(app, settings, {
    alertType: "system",
    title: `Payment link failed for booking #${booking.id}`,
    details: `${link.error} Collect the ${formatRupees(booking.advanceRupees)} advance manually and mark it paid in the dashboard.`,
    contactId: contact.id,
  });
  return { payment: null, messages: [], summaryForAgent: "The payment link could not be created. Tell the guest the team will send payment details shortly." };
}

/** If a WhatsApp payment card could not be sent, cancel it and send a Razorpay link instead. */
export async function fallBackToPaymentLink(app: AppContext, settings: ResortSettings, failedPaymentId: number): Promise<PaymentMessage | null> {
  const failedPayment = await findPayment(app.database, failedPaymentId);
  if (!failedPayment || failedPayment.provider !== "whatsapp_native" || failedPayment.status !== "created") return null;
  if (settings.payments.mode !== "native_with_link_fallback") return null;
  const booking = await findBooking(app.database, failedPayment.bookingId);
  const contact = booking?.contactId ? await findContactById(app.database, booking.contactId) : null;
  if (!booking || !contact) return null;
  await app.database.query("update payments set status = 'cancelled' where id = $1 and status = 'created'", [failedPayment.id]);
  const link = await createRazorpayLinkPayment(app, booking, contact);
  return "payment" in link ? link.message : null;
}

export type PaymentConfirmationOutcome =
  | { outcome: "already_processed" }
  | { outcome: "amount_mismatch"; expectedPaise: number; receivedPaise: number }
  | { outcome: "applied"; booking: Booking; resultingStatus: Booking["status"]; inventoryConflict: boolean };

/**
 * Applies a successful payment. Idempotent: replaying the same webhook changes nothing.
 * Room stays become confirmed. Events become "payment received" (date blocked) and wait for the team.
 * A payment that arrives after the hold lapsed is accepted only if the rooms or date are still free.
 */
export async function confirmPaymentReceived(
  app: AppContext,
  settings: ResortSettings,
  input: { paymentId: number; amountPaidPaise: number | null; rawEvent: unknown },
): Promise<PaymentConfirmationOutcome> {
  const now = app.clock();
  const result = await app.database.withTransaction(async (transaction): Promise<PaymentConfirmationOutcome> => {
    const paymentRow = await queryOptionalRow<PaymentRow>(transaction, "select * from payments where id = $1 for update", [input.paymentId]);
    if (!paymentRow) throw new Error(`Payment ${input.paymentId} not found`);
    if (paymentRow.status === "paid") return { outcome: "already_processed" };
    const expectedPaise = paymentRow.amount_rupees * 100;
    if (input.amountPaidPaise !== null && input.amountPaidPaise !== expectedPaise) {
      await transaction.query("update payments set raw_last_event = $2 where id = $1", [paymentRow.id, JSON.stringify(input.rawEvent ?? null)]);
      return { outcome: "amount_mismatch", expectedPaise, receivedPaise: input.amountPaidPaise };
    }
    await transaction.query("update payments set status = 'paid', paid_at = $2, raw_last_event = $3 where id = $1", [
      paymentRow.id,
      now,
      JSON.stringify(input.rawEvent ?? null),
    ]);

    const booking = await lockBooking(transaction, paymentRow.booking_id);
    if (!booking) throw new Error(`Booking ${paymentRow.booking_id} not found`);

    if (booking.status === "confirmed" || booking.status === "payment_received") {
      return { outcome: "applied", booking, resultingStatus: booking.status, inventoryConflict: false };
    }

    const holdStillValid = booking.status === "held" && booking.holdExpiresAt !== null && booking.holdExpiresAt > now;
    const inventoryFree =
      booking.status !== "cancelled" && (holdStillValid || (await isInventoryStillFreeForBooking(transaction, booking, now)));

    if (!inventoryFree) {
      // Leave the booking in its non-blocking state (expired or cancelled) so it can't double-book.
      // The payment is recorded as paid and the team is alerted to sort out alternatives or a refund.
      return { outcome: "applied", booking, resultingStatus: booking.status, inventoryConflict: true };
    }
    const nextStatus = booking.bookingKind === "room_stay" ? "confirmed" : "payment_received";
    const updated = await updateBookingStatus(transaction, booking.id, nextStatus, now);
    return { outcome: "applied", booking: updated, resultingStatus: updated.status, inventoryConflict: false };
  });

  if (result.outcome === "amount_mismatch") {
    const payment = await findPayment(app.database, input.paymentId);
    await raiseTeamAlert(app, settings, {
      alertType: "system",
      title: `Payment amount mismatch on payment #${input.paymentId}`,
      details: `Expected ${formatRupees(result.expectedPaise / 100)}, received ${formatRupees(result.receivedPaise / 100)} for booking #${payment?.bookingId}. Check Razorpay before confirming.`,
      contactId: null,
    });
    return result;
  }
  if (result.outcome === "applied") {
    // The hold-expiry check and sales follow-ups are pointless once the guest has paid.
    await cancelPendingJobs(app.database, { jobType: "hold_expiry", referenceId: result.booking.id });
    if (result.booking.contactId) await cancelPendingJobs(app.database, { jobType: "follow_up", contactId: result.booking.contactId });
    await notifyAfterPayment(app, settings, result.booking, input.paymentId, result.inventoryConflict);
  }
  return result;
}

async function notifyAfterPayment(app: AppContext, settings: ResortSettings, booking: Booking, paymentId: number, inventoryConflict: boolean): Promise<void> {
  const payment = await findPayment(app.database, paymentId);
  const contact = booking.contactId ? await findContactById(app.database, booking.contactId) : null;
  const names = {
    roomTypeName: booking.roomTypeId ? (await findRoomType(app.database, booking.roomTypeId))?.name : undefined,
    eventSpaceName: booking.eventSpaceId ? (await findEventSpace(app.database, booking.eventSpaceId))?.name : undefined,
  };
  const paidAmount = formatRupees(payment?.amountRupees ?? booking.advanceRupees);

  let guestText: string;
  let orderStatus: "processing" | "completed" = "processing";
  if (inventoryConflict) {
    guestText = `✅ Payment of ${paidAmount} received for booking #${booking.id}. Our team will call you shortly to confirm the details 🙏`;
  } else if (booking.bookingKind === "room_stay") {
    orderStatus = "completed";
    guestText =
      `✅ Payment received: ${paidAmount}\nYour booking #${booking.id} is *confirmed* 🎉\n` +
      `${names.roomTypeName ?? "Room"} × ${booking.roomsCount}, ${formatDateForGuests(booking.checkInDate!)} to ${formatDateForGuests(booking.checkOutDate!)}\n` +
      `Check-in from ${settings.resortProfile.checkInTime}. Balance ${formatRupees(booking.totalRupees - booking.advanceRupees)} at check-in.` +
      (booking.perksPromised.length > 0 ? `\nIncluded for you: ${booking.perksPromised.join(", ")}.` : "");
  } else {
    guestText =
      `✅ Token received: ${paidAmount}\nYour date is *blocked*: ${names.eventSpaceName ?? "Venue"}, ${describeEventSlot(booking.eventSlot!)}, ${formatDateForGuests(booking.eventDate!)}.\n` +
      `Our team will call you shortly to finalise everything 🙏`;
  }

  if (contact) {
    if (payment?.provider === "whatsapp_native") {
      await sendMessageToContact(
        app,
        contact,
        buildOrderStatusMessage(payment.referenceId, orderStatus, orderStatus === "completed" ? "Payment received. Booking confirmed." : "Payment received. Our team will confirm shortly.", `Booking #${booking.id}`),
        { author: "system" },
      );
    }
    const results = await sendTextToContact(app, contact, guestText, { author: "system" });
    if (results.some((sendResult) => !sendResult.ok)) {
      app.logger.warn("Could not send the payment confirmation to the guest", { bookingId: booking.id });
    }
    await advanceLeadStage(app.database, contact.id, "booked");
  }

  await raiseTeamAlert(app, settings, {
    alertType: inventoryConflict ? "system" : "payment_received",
    title: inventoryConflict
      ? `⚠️ PAID BUT NOT AVAILABLE: booking #${booking.id}`
      : booking.bookingKind === "event"
        ? `✅ Token received ${paidAmount}: confirm event booking #${booking.id}`
        : `✅ Booking #${booking.id} confirmed, ${paidAmount} advance received`,
    details:
      `${contact ? describeContactForStaff(contact) : booking.guestName}. ${describeBookingForAgent(booking, names)}` +
      (inventoryConflict ? " The hold had lapsed and the inventory is gone. Call the guest and arrange alternatives or a refund." : ""),
    contactId: contact?.id ?? null,
  });

  if (!inventoryConflict && booking.bookingKind === "room_stay" && booking.status === "confirmed") {
    await scheduleCheckInReminder(app, settings, booking);
  }
}

export async function scheduleCheckInReminder(app: AppContext, settings: ResortSettings, booking: Booking): Promise<void> {
  if (!settings.automation.checkInReminder.enabled || !booking.checkInDate || !booking.contactId) return;
  const runAt = resortDateAtTime(addDays(booking.checkInDate, -1), settings.automation.checkInReminder.sendAtHour);
  if (runAt.getTime() <= app.clock().getTime()) return;
  await enqueueJob(app.database, { jobType: "check_in_reminder", contactId: booking.contactId, referenceId: booking.id, runAt });
}

/** Staff confirmed an event (or a stay) after checking it. Tells the guest and updates any payment card. */
export async function confirmBookingByStaff(app: AppContext, settings: ResortSettings, bookingId: number): Promise<Booking> {
  const booking = await findBooking(app.database, bookingId);
  if (!booking) throw new Error("Booking not found");
  if (booking.status !== "payment_received") throw new Error(`Only bookings with payment received can be confirmed (this one is ${booking.status}).`);
  const updated = await updateBookingStatus(app.database, bookingId, "confirmed", app.clock());
  const contact = updated.contactId ? await findContactById(app.database, updated.contactId) : null;
  if (contact) {
    const payments = await listPaymentsForBooking(app.database, bookingId);
    const nativePayment = payments.find((payment) => payment.provider === "whatsapp_native" && payment.status === "paid");
    if (nativePayment) {
      await sendMessageToContact(app, contact, buildOrderStatusMessage(nativePayment.referenceId, "completed", "Your booking is confirmed.", `Booking #${bookingId}`), {
        author: "staff",
      });
    }
    await sendTextToContact(app, contact, `🎉 Your booking #${bookingId} is *confirmed*! Thank you for choosing ${settings.resortProfile.name}.`, { author: "staff" });
  }
  if (updated.bookingKind === "room_stay") await scheduleCheckInReminder(app, settings, updated);
  return updated;
}

/** Staff recorded an offline payment (cash, bank transfer) from the dashboard. */
export async function recordManualPayment(app: AppContext, settings: ResortSettings, bookingId: number): Promise<PaymentConfirmationOutcome> {
  const booking = await findBooking(app.database, bookingId);
  if (!booking) throw new Error("Booking not found");
  if (booking.advanceRupees <= 0) throw new Error("This booking has no advance amount to record.");
  const payment = await insertPayment(app.database, {
    bookingId,
    provider: "manual",
    referenceId: newPaymentReference(bookingId),
    providerObjectId: null,
    amountRupees: booking.advanceRupees,
    paymentUrl: null,
  });
  return confirmPaymentReceived(app, settings, { paymentId: payment.id, amountPaidPaise: null, rawEvent: { source: "staff_dashboard" } });
}

/** Releases an unpaid hold whose time is up. Returns true if it expired the booking. */
export async function expireHeldBookingIfUnpaid(app: AppContext, bookingId: number): Promise<boolean> {
  const now = app.clock();
  return app.database.withTransaction(async (transaction) => {
    const booking = await lockBooking(transaction, bookingId);
    if (!booking || booking.status !== "held" || !booking.holdExpiresAt || booking.holdExpiresAt > now) return false;
    await updateBookingStatus(transaction, bookingId, "expired", now);
    await transaction.query("update payments set status = 'expired' where booking_id = $1 and status = 'created'", [bookingId]);
    if (booking.contactId) {
      await transaction.query(
        "update contacts set lead_stage = 'negotiating' where id = $1 and lead_stage = 'payment_pending'",
        [booking.contactId],
      );
    }
    return true;
  });
}

export async function scheduleHoldExpiry(app: AppContext, booking: Booking): Promise<void> {
  if (!booking.holdExpiresAt) return;
  await enqueueJob(app.database, {
    jobType: "hold_expiry",
    contactId: booking.contactId,
    referenceId: booking.id,
    // One minute of grace for a payment that completes at the last second.
    runAt: new Date(booking.holdExpiresAt.getTime() + 60_000),
  });
}
