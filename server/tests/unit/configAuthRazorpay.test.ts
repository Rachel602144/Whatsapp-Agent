import { describe, expect, it } from "vitest";
import { buildTranscript } from "../../src/agent/runAgentTurn.js";
import { ConfigurationError, parseConfig } from "../../src/config.js";
import type { StoredMessage } from "../../src/domain/messages.js";
import { createDefaultSettings, effectiveAutomationMode } from "../../src/domain/settings.js";
import { createSessionToken, isValidSessionToken, readCookie } from "../../src/http/adminAuth.js";
import { buildPaymentLinkRequestBody, parseRazorpayWebhook } from "../../src/payments/razorpayPaymentLinks.js";

const baseEnvironment = {
  DATABASE_URL: "postgres://localhost/test",
  ADMIN_PASSWORD: "a-long-admin-password",
  SESSION_SECRET: "x".repeat(40),
};

describe("configuration", () => {
  it("defaults to the simulator", () => {
    const config = parseConfig(baseEnvironment);
    expect(config.whatsApp.mode).toBe("simulator");
    expect(config.anthropic.model).toBe("claude-sonnet-5-5");
  });

  it("requires the WhatsApp credentials for cloud_api mode", () => {
    expect(() => parseConfig({ ...baseEnvironment, WHATSAPP_MODE: "cloud_api" })).toThrow(ConfigurationError);
  });

  it("requires all Razorpay settings or none", () => {
    expect(() => parseConfig({ ...baseEnvironment, RAZORPAY_KEY_ID: "rzp_test_1" })).toThrow(ConfigurationError);
    expect(parseConfig({ ...baseEnvironment, RAZORPAY_KEY_ID: "", RAZORPAY_KEY_SECRET: "" }).razorpay.keyId).toBeNull();
  });
});

describe("admin sessions", () => {
  it("accepts its own unexpired tokens only", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const { token } = createSessionToken("secret-one", now);
    expect(isValidSessionToken("secret-one", token, now)).toBe(true);
    expect(isValidSessionToken("secret-two", token, now)).toBe(false);
    expect(isValidSessionToken("secret-one", token, new Date(now.getTime() + 8 * 24 * 3600_000))).toBe(false);
    expect(isValidSessionToken("secret-one", `${Date.now() + 100000}.${"0".repeat(64)}`, now)).toBe(false);
    expect(isValidSessionToken("secret-one", "garbage", now)).toBe(false);
  });

  it("reads cookies", () => {
    expect(readCookie("a=1; v2p_admin_session=abc.def; b=2", "v2p_admin_session")).toBe("abc.def");
    expect(readCookie(undefined, "x")).toBeNull();
  });
});

describe("automation mode safety", () => {
  it("keeps a live number in draft mode while demo data is in place", () => {
    const settings = createDefaultSettings();
    settings.automation.mode = "autopilot";
    expect(effectiveAutomationMode(settings, "cloud_api")).toBe("suggestive");
    expect(effectiveAutomationMode(settings, "simulator")).toBe("autopilot");
    settings.setup.usingDemoData = false;
    expect(effectiveAutomationMode(settings, "cloud_api")).toBe("autopilot");
  });
});

describe("Razorpay payment links", () => {
  const now = new Date("2026-12-10T12:00:00Z");

  it("builds a request body with paise, notes and a valid expiry", () => {
    const body = buildPaymentLinkRequestBody(
      {
        amountRupees: 7750,
        description: "Booking #3",
        referenceId: "V2P-3-0a1b2c3d",
        customerName: "Rahul",
        customerContact: "+919812345678",
        expireBy: new Date(now.getTime() + 60 * 60_000),
        notes: { booking_id: "3" },
      },
      now,
    );
    expect(body).toEqual({
      amount: 775000,
      currency: "INR",
      accept_partial: false,
      description: "Booking #3",
      reference_id: "V2P-3-0a1b2c3d",
      customer: { name: "Rahul", contact: "+919812345678" },
      notify: { sms: false, email: false },
      reminder_enable: false,
      expire_by: Math.floor(now.getTime() / 1000) + 3600,
      notes: { booking_id: "3" },
    });
  });

  it("refuses expiries under 15 minutes, which Razorpay would reject", () => {
    expect(() =>
      buildPaymentLinkRequestBody(
        { amountRupees: 100, description: "x", referenceId: "r", customerName: null, customerContact: null, expireBy: new Date(now.getTime() + 10 * 60_000), notes: {} },
        now,
      ),
    ).toThrow();
  });

  it("reads payment_link.paid events", () => {
    const event = parseRazorpayWebhook(
      {
        entity: "event",
        event: "payment_link.paid",
        payload: {
          payment_link: { entity: { id: "plink_1", reference_id: "V2P-3-x", amount_paid: 775000, status: "paid" } },
          payment: { entity: { id: "pay_1" } },
        },
      },
      "evt_1",
    );
    expect(event).toEqual({ eventId: "evt_1", event: "payment_link.paid", paymentLinkId: "plink_1", referenceId: "V2P-3-x", amountPaidPaise: 775000, paymentId: "pay_1" });
  });
});

describe("transcript building", () => {
  function message(direction: "inbound" | "outbound", author: StoredMessage["author"], bodyText: string, deliveryStatus: StoredMessage["deliveryStatus"] = "sent"): StoredMessage {
    return { id: 0, contactId: 1, direction, author, messageType: "text", bodyText, payload: null, whatsAppMessageId: null, deliveryStatus, errorDetail: null, createdAt: new Date() };
  }

  it("merges consecutive turns, labels staff, skips failed sends, and starts with the user", () => {
    const transcript = buildTranscript([
      message("outbound", "system", "Reminder"),
      message("inbound", "customer", "Hi"),
      message("inbound", "customer", "Rooms for Saturday?"),
      message("outbound", "bot", "This one failed", "failed"),
      message("outbound", "staff", "Yes ji"),
    ]);
    expect(transcript).toEqual([
      { role: "user", content: "[The resort started this conversation.]" },
      { role: "assistant", content: "[Automatic message] Reminder" },
      { role: "user", content: "Hi\n\nRooms for Saturday?" },
      { role: "assistant", content: "[Sent by resort staff] Yes ji" },
    ]);
  });
});
