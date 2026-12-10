import type { AppContext } from "../appContext.js";
import type { Contact } from "../domain/contacts.js";
import { recordOutboundActivity } from "../domain/contacts.js";
import { isWithinCustomerServiceWindow } from "../domain/dates.js";
import type { MessageAuthor } from "../domain/messages.js";
import { insertPendingOutboundMessage, markOutboundMessageFailed, markOutboundMessageSent } from "../domain/messages.js";
import type { OutboundMessageBody } from "./outboundMessages.js";
import { buildTextMessage, describeOutboundMessageType, renderOutboundForTranscript, splitTextForWhatsApp } from "./outboundMessages.js";

export type SendFailureReason = "outside_customer_service_window" | "send_failed";

export type SendResult =
  | { ok: true; storedMessageId: number; whatsAppMessageId: string }
  | { ok: false; reason: SendFailureReason; errorDetail: string; storedMessageId: number | null };

export interface SendOptions {
  author: Exclude<MessageAuthor, "customer">;
  /** Approved templates can be sent at any time. Other messages need an open 24-hour customer service window. */
  isTemplate?: boolean;
  /** Extra fields stored with the message, for example the payment id behind a payment card. */
  metadata?: Record<string, unknown>;
}

export async function sendMessageToContact(
  app: AppContext,
  contact: Contact,
  body: OutboundMessageBody,
  options: SendOptions,
): Promise<SendResult> {
  const now = app.clock();
  if (!options.isTemplate && !isWithinCustomerServiceWindow(contact.lastInboundAt, now)) {
    return {
      ok: false,
      reason: "outside_customer_service_window",
      errorDetail: "The guest last wrote more than 24 hours ago. WhatsApp only allows approved templates now.",
      storedMessageId: null,
    };
  }

  const stored = await insertPendingOutboundMessage(app.database, {
    contactId: contact.id,
    author: options.author,
    messageType: describeOutboundMessageType(body),
    bodyText: renderOutboundForTranscript(body),
    payload: { request: body, ...(options.metadata ?? {}) },
    createdAt: now,
  });

  try {
    const { whatsAppMessageId } = await app.transport.sendMessage(
      { phoneNumber: contact.phoneNumber, whatsAppUserId: contact.whatsAppUserId },
      body,
    );
    await markOutboundMessageSent(app.database, stored.id, whatsAppMessageId);
    await recordOutboundActivity(app.database, contact.id, now);
    return { ok: true, storedMessageId: stored.id, whatsAppMessageId };
  } catch (error) {
    const errorDetail = error instanceof Error ? error.message : String(error);
    await markOutboundMessageFailed(app.database, stored.id, errorDetail);
    app.logger.error("WhatsApp send failed", { contactId: contact.id, messageType: body.type, error });
    return { ok: false, reason: "send_failed", errorDetail, storedMessageId: stored.id };
  }
}

/** Sends text, split into several WhatsApp messages if it is too long. Stops at the first failure. */
export async function sendTextToContact(
  app: AppContext,
  contact: Contact,
  text: string,
  options: SendOptions,
): Promise<SendResult[]> {
  const results: SendResult[] = [];
  for (const part of splitTextForWhatsApp(text)) {
    const result = await sendMessageToContact(app, contact, buildTextMessage(part), options);
    results.push(result);
    if (!result.ok) break;
  }
  return results;
}
