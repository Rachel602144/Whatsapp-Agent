import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { isValidMetaSignature, isValidRazorpaySignature } from "../../src/http/signatures.js";
import {
  buildOrderDetailsMessage,
  buildReplyButtonsMessage,
  buildTemplateMessage,
  OutboundMessageValidationError,
  renderOutboundForTranscript,
  splitTextForWhatsApp,
} from "../../src/whatsapp/outboundMessages.js";
import { buildRecipientFields, createCloudApiTransport, WhatsAppApiError } from "../../src/whatsapp/transport.js";
import { parseWhatsAppWebhook, renderInboundContent } from "../../src/whatsapp/webhookParser.js";

function webhookWith(value: Record<string, unknown>) {
  return { object: "whatsapp_business_account", entry: [{ id: "WABA", changes: [{ field: "messages", value: { messaging_product: "whatsapp", ...value } }] }] };
}

describe("webhook parsing", () => {
  it("parses a text message with phone number and business-scoped user id", () => {
    const parsed = parseWhatsAppWebhook(
      webhookWith({
        contacts: [{ profile: { name: "Rahul" }, wa_id: "919812345678", user_id: "IN.123456" }],
        messages: [{ from: "919812345678", from_user_id: "IN.123456", id: "wamid.1", timestamp: "1765370000", type: "text", text: { body: "Hi, rooms available?" } }],
      }),
    );
    expect(parsed.inboundMessages).toHaveLength(1);
    const message = parsed.inboundMessages[0]!;
    expect(message.sender).toEqual({ phoneNumber: "919812345678", whatsAppUserId: "IN.123456", profileName: "Rahul", username: null });
    expect(message.content).toEqual({ kind: "text", text: "Hi, rooms available?" });
    expect(message.receivedAt.toISOString()).toBe(new Date(1765370000 * 1000).toISOString());
  });

  it("handles a username user whose phone number is hidden", () => {
    const parsed = parseWhatsAppWebhook(
      webhookWith({
        contacts: [{ profile: { name: "Priya", username: "priya.travels" }, user_id: "IN.98765" }],
        messages: [{ from_user_id: "IN.98765", id: "wamid.2", timestamp: "1765370000", type: "text", text: { body: "Hello" } }],
      }),
    );
    expect(parsed.inboundMessages[0]?.sender).toEqual({ phoneNumber: null, whatsAppUserId: "IN.98765", profileName: "Priya", username: "priya.travels" });
  });

  it("parses reply-button taps and template quick replies", () => {
    const parsed = parseWhatsAppWebhook(
      webhookWith({
        contacts: [{ profile: { name: "Rahul" }, wa_id: "919812345678", user_id: "IN.1" }],
        messages: [
          { from: "919812345678", id: "wamid.3", timestamp: "1", type: "interactive", interactive: { type: "button_reply", button_reply: { id: "VISIT_CONFIRM:4", title: "Confirm ✅" } } },
          { from: "919812345678", id: "wamid.4", timestamp: "1", type: "button", button: { payload: "CHECKIN_CHANGE:9", text: "Need changes" } },
        ],
      }),
    );
    expect(parsed.inboundMessages.map((message) => message.content)).toEqual([
      { kind: "button_reply", buttonId: "VISIT_CONFIRM:4", buttonTitle: "Confirm ✅" },
      { kind: "template_button", payload: "CHECKIN_CHANGE:9", text: "Need changes" },
    ]);
  });

  it("describes voice notes so the bot knows it cannot hear them", () => {
    const parsed = parseWhatsAppWebhook(
      webhookWith({
        contacts: [{ wa_id: "919812345678", user_id: "IN.1" }],
        messages: [{ from: "919812345678", id: "wamid.5", timestamp: "1", type: "audio", audio: { id: "media-1" } }],
      }),
    );
    expect(renderInboundContent(parsed.inboundMessages[0]!.content)).toContain("voice note");
  });

  it("parses delivery statuses and India Payments API payment statuses", () => {
    const parsed = parseWhatsAppWebhook(
      webhookWith({
        statuses: [
          { id: "wamid.out1", status: "delivered", timestamp: "1", recipient_id: "919812345678" },
          { id: "wamid.out2", status: "failed", timestamp: "1", errors: [{ code: 131047, title: "Re-engagement message" }] },
          {
            id: "wamid.pay",
            type: "payment",
            status: "captured",
            payment: { reference_id: "V2P-7-abcd1234", amount: { value: 2100000, offset: 100 }, currency: "INR", transaction: { id: "order_1", status: "success" } },
          },
        ],
      }),
    );
    expect(parsed.messageStatuses).toEqual([
      { whatsAppMessageId: "wamid.out1", status: "delivered", errorDetail: null },
      { whatsAppMessageId: "wamid.out2", status: "failed", errorDetail: "#131047 Re-engagement message" },
    ]);
    expect(parsed.paymentStatuses[0]).toMatchObject({ referenceId: "V2P-7-abcd1234", status: "captured", transactionStatus: "success", amountPaise: 2100000, currency: "INR" });
  });

  it("ignores junk without throwing", () => {
    for (const junk of [null, 42, "x", {}, { object: "page" }, webhookWith({ messages: [{ id: 5 }] })]) {
      expect(() => parseWhatsAppWebhook(junk)).not.toThrow();
    }
  });
});

describe("outbound message builders", () => {
  it("enforces WhatsApp's reply-button limits", () => {
    expect(() => buildReplyButtonsMessage("Body", [])).toThrow(OutboundMessageValidationError);
    expect(() => buildReplyButtonsMessage("Body", [{ id: "a", title: "This title is way too long" }])).toThrow(OutboundMessageValidationError);
    expect(() =>
      buildReplyButtonsMessage("Body", [
        { id: "a", title: "Same" },
        { id: "b", title: "Same" },
      ]),
    ).toThrow(OutboundMessageValidationError);
    const message = buildReplyButtonsMessage("Please confirm", [
      { id: "VISIT_CONFIRM:1", title: "Confirm ✅" },
      { id: "VISIT_RESCHEDULE:1", title: "Reschedule" },
    ]);
    expect(renderOutboundForTranscript(message)).toContain("[Buttons: Confirm ✅ | Reschedule]");
  });

  it("builds templates with body parameters and quick-reply payloads", () => {
    const message = buildTemplateMessage("checkin_reminder", "en", ["Rahul", "Sat\n14 Feb"], ["CHECKIN_CONFIRM:5", "CHECKIN_CHANGE:5"]);
    expect(message).toEqual({
      type: "template",
      template: {
        name: "checkin_reminder",
        language: { code: "en" },
        components: [
          { type: "body", parameters: [{ type: "text", text: "Rahul" }, { type: "text", text: "Sat 14 Feb" }] },
          { type: "button", sub_type: "quick_reply", index: "0", parameters: [{ type: "payload", payload: "CHECKIN_CONFIRM:5" }] },
          { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: "CHECKIN_CHANGE:5" }] },
        ],
      },
    });
  });

  it("builds an order_details payment card whose totals add up", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const message = buildOrderDetailsMessage({
      bodyText: "Booking #7",
      referenceId: "V2P-7-abcd1234",
      paymentConfigurationName: "v2p-razorpay",
      itemName: "Event date booking token",
      itemRetailerId: "booking-7",
      amountRupees: 21000,
      expiresAt: new Date(now.getTime() + 60 * 60_000),
      expirationDescription: "Hold ends",
      receipt: "V2P-7-abcd1234",
      notes: { booking_id: "7" },
      merchant: { name: "V2 Paradise Resort and Villas", addressLine1: "Mansarovar", city: "Jaipur", stateCode: "RJ", postalCode: "302020" },
      now,
    });
    if (message.type !== "interactive" || message.interactive.type !== "order_details") throw new Error("wrong type");
    const parameters = message.interactive.action.parameters;
    expect(parameters.total_amount).toEqual({ value: 2100000, offset: 100 });
    expect(parameters.order.subtotal.value + parameters.order.tax.value).toBe(parameters.total_amount.value);
    expect(parameters.payment_settings[0]?.payment_gateway.configuration_name).toBe("v2p-razorpay");
    expect(Number(parameters.order.expiration.timestamp)).toBe(Math.floor(now.getTime() / 1000) + 3600);
  });

  it("refuses order cards that expire in under 5 minutes or have bad references", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const base = {
      bodyText: "x",
      paymentConfigurationName: "cfg",
      itemName: "x",
      itemRetailerId: "x",
      amountRupees: 100,
      expirationDescription: "x",
      receipt: "x",
      notes: {},
      merchant: { name: "x", addressLine1: "x", city: "x", stateCode: "RJ", postalCode: "302020" },
      now,
    };
    expect(() => buildOrderDetailsMessage({ ...base, referenceId: "ok-ref", expiresAt: new Date(now.getTime() + 60_000) })).toThrow();
    expect(() => buildOrderDetailsMessage({ ...base, referenceId: "bad ref!", expiresAt: new Date(now.getTime() + 3600_000) })).toThrow();
  });

  it("splits long text into WhatsApp-sized parts", () => {
    const long = `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`;
    const parts = splitTextForWhatsApp(long);
    expect(parts).toHaveLength(2);
    expect(parts.every((part) => part.length <= 4096)).toBe(true);
  });
});

describe("cloud API transport", () => {
  it("sends to a phone number with 'to' and to a username user with 'recipient'", async () => {
    expect(buildRecipientFields({ phoneNumber: "919812345678", whatsAppUserId: "IN.1" })).toEqual({ to: "919812345678" });
    expect(buildRecipientFields({ phoneNumber: null, whatsAppUserId: "IN.1" })).toEqual({ recipient: "IN.1" });

    const requests: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: "wamid.sent" }] }), { status: 200 });
    }) as typeof fetch;
    const transport = createCloudApiTransport({ accessToken: "TOKEN", phoneNumberId: "12345", graphApiVersion: "v25.0", fetchImplementation: fakeFetch });
    const result = await transport.sendMessage({ phoneNumber: null, whatsAppUserId: "IN.1" }, { type: "text", text: { body: "Hi", preview_url: false } });
    expect(result.whatsAppMessageId).toBe("wamid.sent");
    expect(requests[0]?.url).toBe("https://graph.facebook.com/v25.0/12345/messages");
    expect((requests[0]?.init.headers as Record<string, string>).Authorization).toBe("Bearer TOKEN");
    expect(JSON.parse(String(requests[0]?.init.body))).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      recipient: "IN.1",
      type: "text",
      text: { body: "Hi", preview_url: false },
    });
  });

  it("turns API errors into readable WhatsAppApiError messages", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ error: { message: "Re-engagement message", code: 131047, error_data: { details: "More than 24 hours" } } }), {
        status: 400,
      })) as typeof fetch;
    const transport = createCloudApiTransport({ accessToken: "T", phoneNumberId: "1", graphApiVersion: "v25.0", fetchImplementation: fakeFetch });
    await expect(transport.sendMessage({ phoneNumber: "91", whatsAppUserId: null }, { type: "text", text: { body: "x", preview_url: false } })).rejects.toThrow(
      WhatsAppApiError,
    );
  });
});

describe("webhook signatures", () => {
  const body = Buffer.from('{"object":"whatsapp_business_account"}');

  it("accepts Meta's sha256= signature and rejects tampering", () => {
    const signature = `sha256=${createHmac("sha256", "app-secret").update(body).digest("hex")}`;
    expect(isValidMetaSignature(body, signature, "app-secret")).toBe(true);
    expect(isValidMetaSignature(Buffer.from('{"object":"x"}'), signature, "app-secret")).toBe(false);
    expect(isValidMetaSignature(body, signature, "other-secret")).toBe(false);
    expect(isValidMetaSignature(body, undefined, "app-secret")).toBe(false);
    expect(isValidMetaSignature(body, "sha256=zz", "app-secret")).toBe(false);
  });

  it("accepts Razorpay's hex signature", () => {
    const signature = createHmac("sha256", "rzp-secret").update(body).digest("hex");
    expect(isValidRazorpaySignature(body, signature, "rzp-secret")).toBe(true);
    expect(isValidRazorpaySignature(body, signature.replace(/.$/, "0"), "rzp-secret")).toBe(signature.endsWith("0"));
  });
});
