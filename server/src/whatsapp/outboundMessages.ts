import { formatRupees, rupeesToPaise } from "../domain/money.js";

/**
 * Message bodies for the WhatsApp Cloud API Messages endpoint (POST /{phone-number-id}/messages).
 * The transport adds messaging_product, recipient_type and the recipient.
 * Limits follow Meta's docs: reply buttons max 3, title max 20 characters, id max 256,
 * interactive body max 1024 and footer max 60. Text messages max 4096.
 */

export const TEXT_MESSAGE_MAX_LENGTH = 4096;
const INTERACTIVE_BODY_MAX_LENGTH = 1024;
const FOOTER_MAX_LENGTH = 60;
const BUTTON_TITLE_MAX_LENGTH = 20;
const BUTTON_ID_MAX_LENGTH = 256;

export interface ReplyButton {
  id: string;
  title: string;
}

export type OutboundMessageBody =
  | { type: "text"; text: { body: string; preview_url: boolean } }
  | {
      type: "interactive";
      interactive:
        | {
            type: "button";
            body: { text: string };
            footer?: { text: string };
            action: { buttons: Array<{ type: "reply"; reply: ReplyButton }> };
          }
        | { type: "order_details"; body: { text: string }; footer?: { text: string }; action: { name: "review_and_pay"; parameters: OrderDetailsParameters } }
        | { type: "order_status"; body: { text: string }; action: { name: "review_order"; parameters: { reference_id: string; order: { status: OrderStatus; description?: string } } } };
    }
  | {
      type: "template";
      template: { name: string; language: { code: string }; components: TemplateComponent[] };
    }
  | { type: "location"; location: { latitude: number; longitude: number; name: string; address: string } }
  | { type: "image"; image: { link: string; caption?: string } };

export type OrderStatus = "processing" | "completed" | "canceled";

type TemplateComponent =
  | { type: "body"; parameters: Array<{ type: "text"; text: string }> }
  | { type: "button"; sub_type: "quick_reply"; index: string; parameters: Array<{ type: "payload"; payload: string }> };

interface MoneyAmount {
  value: number;
  offset: 100;
}

export interface OrderDetailsParameters {
  reference_id: string;
  type: "digital-goods";
  payment_settings: Array<{
    type: "payment_gateway";
    payment_gateway: { type: "razorpay"; configuration_name: string; razorpay: { receipt: string; notes: Record<string, string> } };
  }>;
  currency: "INR";
  total_amount: MoneyAmount;
  order: {
    status: "pending";
    items: Array<{
      retailer_id: string;
      name: string;
      amount: MoneyAmount;
      quantity: number;
      country_of_origin: string;
      importer_name: string;
      importer_address: { address_line1: string; city: string; zone_code: string; postal_code: string; country_code: "IN" };
    }>;
    subtotal: MoneyAmount;
    tax: MoneyAmount & { description: string };
    expiration: { timestamp: string; description: string };
  };
}

export class OutboundMessageValidationError extends Error {}

function requireLength(label: string, value: string, maxLength: number): string {
  if (value.length === 0) throw new OutboundMessageValidationError(`${label} cannot be empty`);
  if (value.length > maxLength) throw new OutboundMessageValidationError(`${label} is ${value.length} characters, the limit is ${maxLength}`);
  return value;
}

export function buildTextMessage(body: string, previewUrl = false): OutboundMessageBody {
  return { type: "text", text: { body: requireLength("Text message", body, TEXT_MESSAGE_MAX_LENGTH), preview_url: previewUrl } };
}

/** Splits long text at paragraph or sentence boundaries so each part fits in one WhatsApp message. */
export function splitTextForWhatsApp(text: string, maxLength = TEXT_MESSAGE_MAX_LENGTH): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed.length > 0 ? [trimmed] : [];
  const parts: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength);
    const breakAt = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(". "));
    const cut = breakAt > maxLength * 0.5 ? breakAt + 1 : maxLength;
    parts.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining.length > 0) parts.push(remaining);
  return parts;
}

export function buildReplyButtonsMessage(bodyText: string, buttons: ReplyButton[], footerText?: string): OutboundMessageBody {
  if (buttons.length < 1 || buttons.length > 3) throw new OutboundMessageValidationError("Reply-button messages need 1 to 3 buttons");
  const titles = new Set<string>();
  for (const button of buttons) {
    requireLength("Button title", button.title, BUTTON_TITLE_MAX_LENGTH);
    requireLength("Button id", button.id, BUTTON_ID_MAX_LENGTH);
    if (titles.has(button.title)) throw new OutboundMessageValidationError("Button titles must be unique");
    titles.add(button.title);
  }
  return {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: requireLength("Interactive body", bodyText, INTERACTIVE_BODY_MAX_LENGTH) },
      ...(footerText ? { footer: { text: requireLength("Footer", footerText, FOOTER_MAX_LENGTH) } } : {}),
      action: { buttons: buttons.map((reply) => ({ type: "reply" as const, reply })) },
    },
  };
}

export function buildTemplateMessage(
  templateName: string,
  languageCode: string,
  bodyParameters: string[],
  quickReplyPayloads: string[] = [],
): OutboundMessageBody {
  const components: TemplateComponent[] = [];
  if (bodyParameters.length > 0) {
    components.push({
      type: "body",
      // Template variables cannot contain new lines or tabs, so flatten them to spaces.
      parameters: bodyParameters.map((text) => ({ type: "text" as const, text: text.replace(/[\n\t]+/g, " ").replace(/ {5,}/g, "    ") })),
    });
  }
  quickReplyPayloads.forEach((payload, index) => {
    components.push({ type: "button", sub_type: "quick_reply", index: String(index), parameters: [{ type: "payload", payload }] });
  });
  return { type: "template", template: { name: templateName, language: { code: languageCode }, components } };
}

export function buildLocationMessage(latitude: number, longitude: number, name: string, address: string): OutboundMessageBody {
  return { type: "location", location: { latitude, longitude, name, address } };
}

export function buildImageMessage(link: string, caption?: string): OutboundMessageBody {
  const url = new URL(link);
  if (url.protocol !== "https:") throw new OutboundMessageValidationError("Image links must use https");
  return { type: "image", image: { link, ...(caption ? { caption: caption.slice(0, 1024) } : {}) } };
}

const NATIVE_PAYMENT_REFERENCE_PATTERN = /^[A-Za-z0-9_.-]{1,35}$/;

export interface OrderDetailsInput {
  bodyText: string;
  footerText?: string;
  referenceId: string;
  paymentConfigurationName: string;
  itemName: string;
  itemRetailerId: string;
  amountRupees: number;
  expiresAt: Date;
  expirationDescription: string;
  receipt: string;
  notes: Record<string, string>;
  merchant: { name: string; addressLine1: string; city: string; stateCode: string; postalCode: string };
  now: Date;
}

/**
 * The India Payments API "order_details" message, payment-gateway mode with Razorpay, following
 * Meta's field tables. Built from the docs and not yet tested against the live API, so send a
 * ₹1 test order first (see README).
 */
export function buildOrderDetailsMessage(input: OrderDetailsInput): OutboundMessageBody {
  if (!NATIVE_PAYMENT_REFERENCE_PATTERN.test(input.referenceId)) {
    throw new OutboundMessageValidationError("Payment reference must be 1-35 characters of letters, digits, _ . -");
  }
  if (!input.paymentConfigurationName.trim()) throw new OutboundMessageValidationError("WhatsApp payment configuration name is not set");
  if (input.expiresAt.getTime() - input.now.getTime() < 300_000) {
    throw new OutboundMessageValidationError("Order expiration must be at least 5 minutes ahead");
  }
  const amountPaise = rupeesToPaise(input.amountRupees);
  const money: MoneyAmount = { value: amountPaise, offset: 100 };
  const notes = Object.fromEntries(Object.entries(input.notes).slice(0, 15).map(([key, value]) => [key, value.slice(0, 256)]));
  return {
    type: "interactive",
    interactive: {
      type: "order_details",
      body: { text: requireLength("Order body", input.bodyText, INTERACTIVE_BODY_MAX_LENGTH) },
      ...(input.footerText ? { footer: { text: requireLength("Footer", input.footerText, FOOTER_MAX_LENGTH) } } : {}),
      action: {
        name: "review_and_pay",
        parameters: {
          reference_id: input.referenceId,
          type: "digital-goods",
          payment_settings: [
            {
              type: "payment_gateway",
              payment_gateway: {
                type: "razorpay",
                configuration_name: input.paymentConfigurationName,
                razorpay: { receipt: input.receipt.slice(0, 40), notes },
              },
            },
          ],
          currency: "INR",
          total_amount: money,
          order: {
            status: "pending",
            items: [
              {
                retailer_id: input.itemRetailerId,
                name: requireLength("Order item name", input.itemName, 60),
                amount: money,
                quantity: 1,
                country_of_origin: "India",
                importer_name: input.merchant.name.slice(0, 60),
                importer_address: {
                  address_line1: input.merchant.addressLine1,
                  city: input.merchant.city,
                  zone_code: input.merchant.stateCode,
                  postal_code: input.merchant.postalCode,
                  country_code: "IN",
                },
              },
            ],
            subtotal: money,
            tax: { value: 0, offset: 100, description: "Inclusive of taxes" },
            expiration: {
              timestamp: String(Math.floor(input.expiresAt.getTime() / 1000)),
              description: input.expirationDescription.slice(0, 120),
            },
          },
        },
      },
    },
  };
}

export function buildOrderStatusMessage(referenceId: string, status: OrderStatus, bodyText: string, description?: string): OutboundMessageBody {
  return {
    type: "interactive",
    interactive: {
      type: "order_status",
      body: { text: requireLength("Order status body", bodyText, INTERACTIVE_BODY_MAX_LENGTH) },
      action: {
        name: "review_order",
        parameters: { reference_id: referenceId, order: { status, ...(description ? { description: description.slice(0, 120) } : {}) } },
      },
    },
  };
}

/** A plain-text rendering of an outgoing message, for the stored transcript and the AI's context. */
export function renderOutboundForTranscript(body: OutboundMessageBody): string {
  switch (body.type) {
    case "text":
      return body.text.body;
    case "interactive": {
      const interactive = body.interactive;
      if (interactive.type === "button") {
        return `${interactive.body.text}\n[Buttons: ${interactive.action.buttons.map((button) => button.reply.title).join(" | ")}]`;
      }
      if (interactive.type === "order_details") {
        const total = interactive.action.parameters.total_amount.value / 100;
        return `${interactive.body.text}\n[WhatsApp payment card: ${formatRupees(total)}, "Review and pay"]`;
      }
      return `${interactive.body.text}\n[Order status: ${interactive.action.parameters.order.status}]`;
    }
    case "template":
      return `[Template "${body.template.name}" with: ${body.template.components
        .flatMap((component) => (component.type === "body" ? component.parameters.map((parameter) => parameter.text) : []))
        .join(" | ")}]`;
    case "location":
      return `[Location pin: ${body.location.name}, ${body.location.address}]`;
    case "image":
      return `[Photo${body.image.caption ? `: ${body.image.caption}` : ""}]`;
  }
}

export function describeOutboundMessageType(body: OutboundMessageBody): string {
  return body.type === "interactive" ? `interactive_${body.interactive.type}` : body.type;
}
