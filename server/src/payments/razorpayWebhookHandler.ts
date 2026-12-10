import type { AppContext } from "../appContext.js";
import { loadSettings } from "../domain/settings.js";
import type { RazorpayPaymentLinkEvent } from "./razorpayPaymentLinks.js";
import { confirmPaymentReceived, findPaymentByProviderObjectId, findPaymentByReference } from "./paymentService.js";

export type RazorpayEventResult = "applied" | "already_processed" | "amount_mismatch" | "unknown_payment" | "status_updated" | "ignored";

/**
 * Applies a verified Razorpay Payment Link event. Safe to receive twice: confirming an
 * already-paid payment does nothing, so a retried or duplicated webhook is harmless.
 */
export async function processRazorpayPaymentLinkEvent(app: AppContext, event: RazorpayPaymentLinkEvent, rawBody: unknown): Promise<RazorpayEventResult> {
  const payment =
    (event.paymentLinkId ? await findPaymentByProviderObjectId(app.database, event.paymentLinkId) : null) ??
    (event.referenceId ? await findPaymentByReference(app.database, event.referenceId) : null);

  let result: RazorpayEventResult;
  if (event.event === "payment_link.paid") {
    if (!payment) {
      app.logger.warn("Razorpay paid event for an unknown payment link", { paymentLinkId: event.paymentLinkId, referenceId: event.referenceId });
      return "unknown_payment";
    }
    const settings = await loadSettings(app.database);
    const outcome = await confirmPaymentReceived(app, settings, { paymentId: payment.id, amountPaidPaise: event.amountPaidPaise, rawEvent: rawBody });
    result = outcome.outcome === "applied" ? "applied" : outcome.outcome;
  } else if (event.event === "payment_link.expired" || event.event === "payment_link.cancelled") {
    if (!payment) return "unknown_payment";
    const newStatus = event.event === "payment_link.expired" ? "expired" : "cancelled";
    await app.database.query("update payments set status = $2, raw_last_event = $3 where id = $1 and status = 'created'", [
      payment.id,
      newStatus,
      JSON.stringify(rawBody),
    ]);
    result = "status_updated";
  } else {
    return "ignored";
  }

  if (event.eventId) {
    await app.database.query("insert into processed_webhook_events (provider, event_id) values ('razorpay', $1) on conflict do nothing", [event.eventId]);
  }
  return result;
}
