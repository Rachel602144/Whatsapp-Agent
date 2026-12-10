/**
 * Turns WhatsApp Cloud API webhook JSON into typed objects.
 * The input is untrusted, so every field is checked before use and unknown shapes are skipped.
 *
 * Field names follow Meta's docs: incoming messages, reply-button replies (interactive.button_reply),
 * template quick-reply buttons (type "button"), status updates, India Payments API payment statuses
 * (type "payment"), and since 2026 the business-scoped user id (user_id / from_user_id).
 */

export interface InboundSender {
  phoneNumber: string | null;
  whatsAppUserId: string | null;
  profileName: string | null;
  username: string | null;
}

export type InboundContent =
  | { kind: "text"; text: string }
  | { kind: "button_reply"; buttonId: string; buttonTitle: string }
  | { kind: "list_reply"; rowId: string; rowTitle: string }
  | { kind: "template_button"; payload: string; text: string }
  | { kind: "location"; latitude: number; longitude: number; name: string | null; address: string | null }
  | { kind: "media"; mediaType: string; caption: string | null }
  | { kind: "reaction"; emoji: string }
  | { kind: "unsupported"; originalType: string };

export interface ParsedInboundMessage {
  whatsAppMessageId: string;
  receivedAt: Date;
  sender: InboundSender;
  content: InboundContent;
}

export interface ParsedMessageStatus {
  whatsAppMessageId: string;
  status: "sent" | "delivered" | "read" | "failed";
  errorDetail: string | null;
}

export interface ParsedPaymentStatus {
  referenceId: string;
  /** "captured" or "pending" per Meta's docs. */
  status: string;
  /** "pending", "success" or "failed". */
  transactionStatus: string | null;
  amountPaise: number | null;
  currency: string | null;
  raw: unknown;
}

export interface ParsedWebhook {
  inboundMessages: ParsedInboundMessage[];
  messageStatuses: ParsedMessageStatus[];
  paymentStatuses: ParsedPaymentStatus[];
}

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

function parseTimestamp(value: unknown, fallback: Date): Date {
  const seconds = asNumber(value);
  return seconds === null ? fallback : new Date(seconds * 1000);
}

function parseContent(message: JsonObject): InboundContent {
  const type = asString(message.type) ?? "unknown";
  switch (type) {
    case "text": {
      const body = asString(asObject(message.text)?.body);
      return body ? { kind: "text", text: body } : { kind: "unsupported", originalType: type };
    }
    case "interactive": {
      const interactive = asObject(message.interactive);
      const interactiveType = asString(interactive?.type);
      if (interactiveType === "button_reply") {
        const reply = asObject(interactive?.button_reply);
        const buttonId = asString(reply?.id);
        if (buttonId) return { kind: "button_reply", buttonId, buttonTitle: asString(reply?.title) ?? "" };
      }
      if (interactiveType === "list_reply") {
        const reply = asObject(interactive?.list_reply);
        const rowId = asString(reply?.id);
        if (rowId) return { kind: "list_reply", rowId, rowTitle: asString(reply?.title) ?? "" };
      }
      return { kind: "unsupported", originalType: `interactive:${interactiveType ?? "unknown"}` };
    }
    case "button": {
      const button = asObject(message.button);
      const payload = asString(button?.payload);
      const text = asString(button?.text) ?? "";
      if (payload || text) return { kind: "template_button", payload: payload ?? text, text };
      return { kind: "unsupported", originalType: type };
    }
    case "location": {
      const location = asObject(message.location);
      const latitude = asNumber(location?.latitude);
      const longitude = asNumber(location?.longitude);
      if (latitude !== null && longitude !== null) {
        return { kind: "location", latitude, longitude, name: asString(location?.name), address: asString(location?.address) };
      }
      return { kind: "unsupported", originalType: type };
    }
    case "image":
    case "audio":
    case "video":
    case "document":
    case "sticker": {
      const media = asObject(message[type]);
      return { kind: "media", mediaType: type, caption: asString(media?.caption) };
    }
    case "reaction": {
      const emoji = asString(asObject(message.reaction)?.emoji);
      return emoji ? { kind: "reaction", emoji } : { kind: "unsupported", originalType: type };
    }
    default:
      return { kind: "unsupported", originalType: type };
  }
}

function findSenderContact(contacts: JsonObject[], phoneNumber: string | null, whatsAppUserId: string | null): JsonObject | null {
  const matching = contacts.find(
    (contact) =>
      (phoneNumber !== null && asString(contact.wa_id) === phoneNumber) ||
      (whatsAppUserId !== null && asString(contact.user_id) === whatsAppUserId),
  );
  if (matching) return matching;
  return contacts.length === 1 ? (contacts[0] ?? null) : null;
}

function describeStatusErrors(status: JsonObject): string | null {
  const errors = asArray(status.errors)
    .map(asObject)
    .filter((error): error is JsonObject => error !== null)
    .map((error) => {
      const code = asNumber(error.code);
      const title = asString(error.title) ?? asString(error.message) ?? "Unknown error";
      const details = asString(asObject(error.error_data)?.details);
      return [code !== null ? `#${code}` : null, title, details].filter(Boolean).join(" ");
    });
  return errors.length > 0 ? errors.join(" | ") : null;
}

function parsePaymentStatus(status: JsonObject): ParsedPaymentStatus | null {
  const payment = asObject(status.payment);
  const referenceId = asString(payment?.reference_id);
  if (!payment || !referenceId) return null;
  const amount = asObject(payment.amount);
  const amountValue = asNumber(amount?.value);
  const amountOffset = asNumber(amount?.offset);
  const amountPaise =
    amountValue !== null && amountOffset !== null && amountOffset > 0 ? Math.round((amountValue * 100) / amountOffset) : null;
  return {
    referenceId,
    status: asString(status.status) ?? "unknown",
    transactionStatus: asString(asObject(payment.transaction)?.status),
    amountPaise,
    currency: asString(payment.currency),
    raw: status,
  };
}

export function parseWhatsAppWebhook(body: unknown, now: Date = new Date()): ParsedWebhook {
  const parsed: ParsedWebhook = { inboundMessages: [], messageStatuses: [], paymentStatuses: [] };
  const root = asObject(body);
  if (!root || root.object !== "whatsapp_business_account") return parsed;

  for (const entry of asArray(root.entry).map(asObject)) {
    for (const change of asArray(entry?.changes).map(asObject)) {
      if (!change || change.field !== "messages") continue;
      const value = asObject(change.value);
      if (!value) continue;
      const contacts = asArray(value.contacts)
        .map(asObject)
        .filter((contact): contact is JsonObject => contact !== null);

      for (const message of asArray(value.messages).map(asObject)) {
        if (!message) continue;
        const whatsAppMessageId = asString(message.id);
        if (!whatsAppMessageId) continue;
        const phoneNumber = asString(message.from);
        const contactEntry = findSenderContact(contacts, phoneNumber, asString(message.from_user_id));
        const whatsAppUserId = asString(message.from_user_id) ?? asString(contactEntry?.user_id);
        const resolvedPhone = phoneNumber ?? asString(contactEntry?.wa_id);
        if (!resolvedPhone && !whatsAppUserId) continue;
        const profile = asObject(contactEntry?.profile);
        parsed.inboundMessages.push({
          whatsAppMessageId,
          receivedAt: parseTimestamp(message.timestamp, now),
          sender: {
            phoneNumber: resolvedPhone,
            whatsAppUserId,
            profileName: asString(profile?.name),
            username: asString(profile?.username),
          },
          content: parseContent(message),
        });
      }

      for (const status of asArray(value.statuses).map(asObject)) {
        if (!status) continue;
        if (status.type === "payment") {
          const paymentStatus = parsePaymentStatus(status);
          if (paymentStatus) parsed.paymentStatuses.push(paymentStatus);
          continue;
        }
        const whatsAppMessageId = asString(status.id);
        const statusName = asString(status.status);
        if (!whatsAppMessageId || !statusName) continue;
        if (statusName === "sent" || statusName === "delivered" || statusName === "read" || statusName === "failed") {
          parsed.messageStatuses.push({
            whatsAppMessageId,
            status: statusName,
            errorDetail: statusName === "failed" ? describeStatusErrors(status) ?? "Delivery failed" : null,
          });
        }
      }
    }
  }
  return parsed;
}

/** A plain-text rendering of an incoming message, for the transcript and the AI. */
export function renderInboundContent(content: InboundContent): string {
  switch (content.kind) {
    case "text":
      return content.text;
    case "button_reply":
      return content.buttonTitle || content.buttonId;
    case "list_reply":
      return content.rowTitle || content.rowId;
    case "template_button":
      return content.text || content.payload;
    case "location":
      return `[Guest shared a location: ${[content.name, content.address].filter(Boolean).join(", ") || `${content.latitude}, ${content.longitude}`}]`;
    case "media":
      return content.caption
        ? `[Guest sent ${content.mediaType === "image" ? "an image" : `a ${content.mediaType}`} with caption: ${content.caption}]`
        : `[Guest sent ${content.mediaType === "image" ? "an image" : content.mediaType === "audio" ? "a voice note" : `a ${content.mediaType}`}. You cannot open it.]`;
    case "reaction":
      return `[Guest reacted ${content.emoji}]`;
    case "unsupported":
      return `[Guest sent a message type the bot cannot read (${content.originalType})]`;
  }
}
