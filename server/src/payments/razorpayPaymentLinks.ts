import { rupeesToPaise } from "../domain/money.js";
import type { FetchImplementation } from "../whatsapp/transport.js";

/**
 * Razorpay Standard Payment Links (POST https://api.razorpay.com/v1/payment_links).
 * Per Razorpay's docs: amounts are in paise (INR minimum 100), reference_id is at most 40 characters
 * and unique per link, expire_by is Unix seconds at least 15 minutes ahead, notes holds up to 15 pairs,
 * and unknown fields are rejected.
 */

export interface CreatePaymentLinkInput {
  amountRupees: number;
  description: string;
  referenceId: string;
  customerName: string | null;
  /** Phone with country code, e.g. +919876543210. Omitted when we only know the guest's WhatsApp username. */
  customerContact: string | null;
  expireBy: Date;
  notes: Record<string, string>;
}

export interface CreatedPaymentLink {
  id: string;
  shortUrl: string;
  status: string;
}

export interface RazorpayPaymentLinkClient {
  createPaymentLink(input: CreatePaymentLinkInput): Promise<CreatedPaymentLink>;
}

export class RazorpayApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number,
    readonly details: unknown,
  ) {
    super(message);
    this.name = "RazorpayApiError";
  }
}

export function buildPaymentLinkRequestBody(input: CreatePaymentLinkInput, now: Date): Record<string, unknown> {
  if (input.referenceId.length > 40) throw new Error("Razorpay reference_id must be at most 40 characters");
  if (input.expireBy.getTime() - now.getTime() < 16 * 60 * 1000) {
    throw new Error("Razorpay payment links must expire at least 15 minutes in the future");
  }
  const amountPaise = rupeesToPaise(input.amountRupees);
  if (amountPaise < 100) throw new Error("Razorpay needs at least ₹1");

  const customer: Record<string, string> = {};
  if (input.customerName) customer.name = input.customerName.slice(0, 100);
  if (input.customerContact && input.customerContact.length >= 8 && input.customerContact.length <= 14) {
    customer.contact = input.customerContact;
  }
  const notes = Object.fromEntries(Object.entries(input.notes).slice(0, 15).map(([key, value]) => [key, value.slice(0, 255)]));

  return {
    amount: amountPaise,
    currency: "INR",
    accept_partial: false,
    description: input.description.slice(0, 2048),
    reference_id: input.referenceId,
    ...(Object.keys(customer).length > 0 ? { customer } : {}),
    // WhatsApp delivers the link, so Razorpay should not also send SMS or email.
    notify: { sms: false, email: false },
    reminder_enable: false,
    expire_by: Math.floor(input.expireBy.getTime() / 1000),
    notes,
  };
}

export function createRazorpayPaymentLinkClient(options: {
  keyId: string;
  keySecret: string;
  fetchImplementation?: FetchImplementation;
  clock?: () => Date;
}): RazorpayPaymentLinkClient {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  const clock = options.clock ?? (() => new Date());
  const authorization = `Basic ${Buffer.from(`${options.keyId}:${options.keySecret}`).toString("base64")}`;
  return {
    async createPaymentLink(input) {
      const response = await fetchImplementation("https://api.razorpay.com/v1/payment_links", {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify(buildPaymentLinkRequestBody(input, clock())),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }
      if (!response.ok) {
        const description = (body as { error?: { description?: string } } | null)?.error?.description;
        throw new RazorpayApiError(`Razorpay returned ${response.status}${description ? `: ${description}` : ""}`, response.status, body);
      }
      const link = body as { id?: unknown; short_url?: unknown; status?: unknown } | null;
      if (typeof link?.id !== "string" || typeof link.short_url !== "string") {
        throw new RazorpayApiError("Razorpay response did not include the link id and URL", response.status, body);
      }
      return { id: link.id, shortUrl: link.short_url, status: typeof link.status === "string" ? link.status : "created" };
    },
  };
}

/** Pretend Razorpay for the simulator and tests: returns a fake link that the dashboard can "pay". */
export function createFakeRazorpayPaymentLinkClient(): RazorpayPaymentLinkClient & { createdLinks: CreatePaymentLinkInput[] } {
  const createdLinks: CreatePaymentLinkInput[] = [];
  return {
    createdLinks,
    async createPaymentLink(input) {
      createdLinks.push(input);
      const id = `plink_sim${createdLinks.length.toString().padStart(6, "0")}`;
      return { id, shortUrl: `https://rzp.io/i/${id.slice(-8)}`, status: "created" };
    },
  };
}

export interface RazorpayPaymentLinkEvent {
  eventId: string | null;
  event: string;
  paymentLinkId: string | null;
  referenceId: string | null;
  amountPaidPaise: number | null;
  paymentId: string | null;
}

/** Reads the parts of a Razorpay webhook we use. Payment Link events per Razorpay's docs: payment_link.paid / expired / cancelled. */
export function parseRazorpayWebhook(body: unknown, eventIdHeader: string | undefined): RazorpayPaymentLinkEvent | null {
  const root = body as {
    event?: unknown;
    payload?: {
      payment_link?: { entity?: { id?: unknown; reference_id?: unknown; amount_paid?: unknown } };
      payment?: { entity?: { id?: unknown } };
    };
  } | null;
  if (!root || typeof root.event !== "string") return null;
  const linkEntity = root.payload?.payment_link?.entity;
  const amountPaid = linkEntity?.amount_paid;
  return {
    eventId: eventIdHeader ?? null,
    event: root.event,
    paymentLinkId: typeof linkEntity?.id === "string" ? linkEntity.id : null,
    referenceId: typeof linkEntity?.reference_id === "string" ? linkEntity.reference_id : null,
    amountPaidPaise: typeof amountPaid === "number" ? amountPaid : null,
    paymentId: typeof root.payload?.payment?.entity?.id === "string" ? root.payload.payment.entity.id : null,
  };
}
