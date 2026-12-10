import { randomUUID } from "node:crypto";
import type { OutboundMessageBody } from "./outboundMessages.js";

export interface WhatsAppRecipient {
  phoneNumber: string | null;
  whatsAppUserId: string | null;
}

export interface WhatsAppTransport {
  readonly mode: "simulator" | "cloud_api";
  sendMessage(recipient: WhatsAppRecipient, body: OutboundMessageBody): Promise<{ whatsAppMessageId: string }>;
  markMessageAsRead(whatsAppMessageId: string): Promise<void>;
}

export class WhatsAppApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly errorCode: number | null,
    readonly details: unknown,
  ) {
    super(message);
    this.name = "WhatsAppApiError";
  }
}

export type FetchImplementation = typeof fetch;

/**
 * Sends to a phone number with "to". If the guest hides their number behind a WhatsApp username,
 * sends to their business-scoped user id with the top-level "recipient" field, as Meta's docs describe.
 */
export function buildRecipientFields(recipient: WhatsAppRecipient): { to: string } | { recipient: string } {
  if (recipient.phoneNumber) return { to: recipient.phoneNumber };
  if (recipient.whatsAppUserId) return { recipient: recipient.whatsAppUserId };
  throw new Error("Cannot send a WhatsApp message without a phone number or business-scoped user id");
}

export function createCloudApiTransport(options: {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
  fetchImplementation?: FetchImplementation;
  requestTimeoutMilliseconds?: number;
}): WhatsAppTransport {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const endpoint = `https://graph.facebook.com/${options.graphApiVersion}/${options.phoneNumberId}/messages`;
  const timeout = options.requestTimeoutMilliseconds ?? 15_000;

  async function postToMessagesEndpoint(requestBody: Record<string, unknown>): Promise<unknown> {
    const response = await fetchImplementation(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(requestBody),
      signal: AbortSignal.timeout(timeout),
    });
    const responseText = await response.text();
    let parsedBody: unknown = null;
    try {
      parsedBody = responseText ? JSON.parse(responseText) : null;
    } catch {
      parsedBody = responseText;
    }
    if (!response.ok) {
      const errorObject = (parsedBody as { error?: { message?: string; code?: number; error_data?: { details?: string } } } | null)?.error;
      const description = [errorObject?.message, errorObject?.error_data?.details].filter(Boolean).join(" | ");
      throw new WhatsAppApiError(
        `WhatsApp API returned ${response.status}${description ? `: ${description}` : ""}`,
        response.status,
        typeof errorObject?.code === "number" ? errorObject.code : null,
        parsedBody,
      );
    }
    return parsedBody;
  }

  return {
    mode: "cloud_api",
    async sendMessage(recipient, body) {
      const responseBody = await postToMessagesEndpoint({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        ...buildRecipientFields(recipient),
        ...body,
      });
      const messageId = (responseBody as { messages?: Array<{ id?: unknown }> } | null)?.messages?.[0]?.id;
      if (typeof messageId !== "string") {
        throw new WhatsAppApiError("WhatsApp API response did not include a message id", 200, null, responseBody);
      }
      return { whatsAppMessageId: messageId };
    },
    async markMessageAsRead(whatsAppMessageId) {
      await postToMessagesEndpoint({ messaging_product: "whatsapp", status: "read", message_id: whatsAppMessageId });
    },
  };
}

export interface SimulatorTransport extends WhatsAppTransport {
  readonly sentMessages: Array<{ recipient: WhatsAppRecipient; body: OutboundMessageBody; whatsAppMessageId: string }>;
  /** Makes the next matching sends throw, for testing failure handling. */
  failNextSends(count: number, matches?: (body: OutboundMessageBody) => boolean): void;
}

/** Pretends to be WhatsApp so the whole bot can be tried from the dashboard without a Meta account. */
export function createSimulatorTransport(): SimulatorTransport {
  const sentMessages: SimulatorTransport["sentMessages"] = [];
  let remainingFailures = 0;
  let failureMatches: (body: OutboundMessageBody) => boolean = () => true;
  return {
    mode: "simulator",
    sentMessages,
    failNextSends(count, matches) {
      remainingFailures = count;
      failureMatches = matches ?? (() => true);
    },
    async sendMessage(recipient, body) {
      buildRecipientFields(recipient);
      if (remainingFailures > 0 && failureMatches(body)) {
        remainingFailures -= 1;
        throw new WhatsAppApiError("Simulated send failure", 500, null, null);
      }
      const whatsAppMessageId = `sim.${randomUUID()}`;
      sentMessages.push({ recipient, body, whatsAppMessageId });
      return { whatsAppMessageId };
    },
    async markMessageAsRead() {
      return undefined;
    },
  };
}
