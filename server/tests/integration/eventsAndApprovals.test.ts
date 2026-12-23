import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approveDraft, discardDraft } from "../../src/agent/drafts.js";
import { confirmBookingByStaff } from "../../src/payments/paymentService.js";
import { loadSettings } from "../../src/domain/settings.js";
import { processWhatsAppWebhookPayload } from "../../src/whatsapp/inboundProcessor.js";
import type { TestHarness } from "./harness.js";
import { createTestHarness, latestToolResult, sentTexts, textResponse, toolCallResponse } from "./harness.js";

const GUEST_PHONE = "919811122233";

function paymentStatusWebhook(referenceId: string, amountPaise: number) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "TEST",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              statuses: [
                {
                  id: "wamid.payment",
                  type: "payment",
                  status: "captured",
                  timestamp: "1765380000",
                  payment: {
                    reference_id: referenceId,
                    amount: { value: amountPaise, offset: 100 },
                    currency: "INR",
                    transaction: { id: "order_X", pg_transaction_id: "pay_X", type: "razorpay", status: "success", method: { type: "upi" } },
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe("wedding enquiry with the native WhatsApp payment card", () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await createTestHarness();
    await harness.updateSettings((settings) => {
      settings.payments.mode = "native_with_link_fallback";
      settings.payments.eventAdvanceKind = "fixed_token";
      settings.payments.whatsAppPaymentConfigurationName = "v2p-razorpay";
    });
  });
  afterEach(async () => {
    await harness.close();
  });

  async function agreeOnLawnEveningAndBook(): Promise<number> {
    let quoteId = 0;
    harness.llm.enqueue(
      toolCallResponse([{ name: "check_event_date_availability", input: { event_date: "2027-02-14" } }]),
      (request) => {
        const availability = latestToolResult(request) as { spaces: Array<{ event_space_id: number; available_slots: string[] }> };
        expect(availability.spaces[0]?.available_slots).toEqual(["full_day", "morning", "evening"]);
        return toolCallResponse([{ name: "create_event_quote", input: { event_space_id: 1, event_date: "2027-02-14", event_slot: "evening", guest_count: 400, catering_package_id: 1 } }]);
      },
      (request) => {
        const quote = latestToolResult(request) as { quote_id: number; total_rupees: number; advance_to_block_date_rupees: number };
        quoteId = quote.quote_id;
        expect(quote.total_rupees).toBe(90000 + 400 * 900);
        expect(quote.advance_to_block_date_rupees).toBe(21000);
        return toolCallResponse([{ name: "create_booking_hold_and_request_payment", input: { quote_id: quote.quote_id, guest_name: "Neha Gupta", perks_promised: [] } }]);
      },
      () => textResponse("Lawn evening slot hold ho gaya ✅ ₹21,000 token pay karke date block kar lijiye 👇"),
    );
    await harness.guestSends(GUEST_PHONE, "14 Feb ko 400 guests ki shaadi, lawn evening, veg standard. Book karo, naam Neha Gupta", "Neha");
    await harness.runDueJobs();
    return quoteId;
  }

  it("sends the order card, blocks the date on payment, and waits for the team to confirm", async () => {
    await agreeOnLawnEveningAndBook();
    const card = harness.transport.sentMessages.at(-1)!;
    expect(card.body.type === "interactive" && card.body.interactive.type).toBe("order_details");

    const payment = (await harness.database.query<{ reference_id: string; provider: string; amount_rupees: number }>("select * from payments")).rows[0]!;
    expect(payment).toMatchObject({ provider: "whatsapp_native", amount_rupees: 21000 });

    await processWhatsAppWebhookPayload(harness.app, paymentStatusWebhook(payment.reference_id, 2100000));
    const booking = (await harness.database.query<{ id: number; status: string }>("select id, status from bookings")).rows[0]!;
    expect(booking.status).toBe("payment_received");

    const texts = sentTexts(harness.transport, GUEST_PHONE);
    expect(texts.at(-2)).toContain("[interactive:order_status]");
    expect(texts.at(-1)).toContain("blocked");

    // While the token is paid, the date counts as taken.
    harness.llm.enqueue(
      toolCallResponse([{ name: "check_event_date_availability", input: { event_date: "2027-02-14" } }]),
      (request) => {
        const availability = latestToolResult(request) as { spaces: Array<{ event_space_id: number; available_slots: string[] }> };
        expect(availability.spaces.find((space) => space.event_space_id === 1)?.available_slots).toEqual(["morning"]);
        return textResponse("14 Feb ko lawn sirf morning mein free hai ji.");
      },
    );
    await harness.guestSends("919800000001", "14 Feb lawn available?", "Amit");
    await harness.runDueJobs();

    const settings = await loadSettings(harness.database);
    const confirmed = await confirmBookingByStaff(harness.app, settings, booking.id);
    expect(confirmed.status).toBe("confirmed");
    expect(sentTexts(harness.transport, GUEST_PHONE).at(-1)).toContain("confirmed");
  });

  it("ignores a payment webhook whose amount doesn't match, and alerts the team", async () => {
    await agreeOnLawnEveningAndBook();
    const payment = (await harness.database.query<{ reference_id: string }>("select * from payments")).rows[0]!;
    await processWhatsAppWebhookPayload(harness.app, paymentStatusWebhook(payment.reference_id, 100));
    const booking = (await harness.database.query<{ status: string }>("select status from bookings")).rows[0]!;
    expect(booking.status).toBe("held");
    const alert = await harness.database.query<{ title: string }>("select title from team_alerts where title like '%mismatch%'");
    expect(alert.rows).toHaveLength(1);
  });

  it("falls back to a Razorpay link if WhatsApp rejects the payment card", async () => {
    harness.transport.failNextSends(1, (body) => body.type === "interactive" && body.interactive.type === "order_details");
    await agreeOnLawnEveningAndBook();
    const payments = (await harness.database.query<{ provider: string; status: string }>("select provider, status from payments order by id")).rows;
    expect(payments).toEqual([
      { provider: "whatsapp_native", status: "cancelled" },
      { provider: "razorpay_link", status: "created" },
    ]);
    expect(sentTexts(harness.transport, GUEST_PHONE).at(-1)).toContain("https://rzp.io/i/");
  });
});

describe("suggestive mode: the bot drafts, staff approve", () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await createTestHarness();
    await harness.updateSettings((settings) => {
      settings.automation.mode = "suggestive";
    });
  });
  afterEach(async () => {
    await harness.close();
  });

  it("queues the booking with the draft and runs it only on approval", async () => {
    let quoteId = 0;
    harness.llm.enqueue(
      toolCallResponse([{ name: "create_room_quote", input: { room_type_id: 2, check_in_date: "2026-12-19", check_out_date: "2026-12-20", rooms_count: 1, adults: 2, chargeable_children: 0 } }]),
      (request) => {
        quoteId = (latestToolResult(request) as { quote_id: number }).quote_id;
        return toolCallResponse([{ name: "create_booking_hold_and_request_payment", input: { quote_id: quoteId, guest_name: "Karan", perks_promised: ["Welcome drinks for all guests"] } }]);
      },
      (request) => {
        expect(latestToolResult(request).status).toBe("queued_for_staff_approval");
        return textResponse("Pool Villa 19 Dec ke liye ₹11,000. Payment link bhej raha hoon 👇");
      },
    );
    await harness.guestSends(GUEST_PHONE, "Pool villa 19 Dec 1 night, book kar do. Name Karan", "Karan");
    await harness.runDueJobs();

    expect(harness.transport.sentMessages).toHaveLength(0);
    expect((await harness.database.query("select * from bookings")).rows).toHaveLength(0);
    const draft = (await harness.database.query<{ id: number; status: string; pending_actions: unknown[] }>("select * from drafts")).rows[0]!;
    expect(draft.status).toBe("pending");
    expect(draft.pending_actions).toHaveLength(1);

    const result = await approveDraft(harness.app, draft.id, "Pool Villa 19 Dec ke liye ₹11,000 ji. Payment link neeche hai 👇");
    expect(result).toEqual({ ok: true, messagesSent: 2 });
    const texts = sentTexts(harness.transport, GUEST_PHONE);
    expect(texts[0]).toBe("Pool Villa 19 Dec ke liye ₹11,000 ji. Payment link neeche hai 👇");
    expect(texts[1]).toContain("₹5,500");
    const booking = (await harness.database.query<{ status: string; perks_promised: string[] }>("select status, perks_promised from bookings")).rows[0]!;
    expect(booking).toEqual({ status: "held", perks_promised: ["Welcome drinks for all guests"] });

    expect(await approveDraft(harness.app, draft.id, null)).toMatchObject({ ok: false });
  });

  describe("discounts in replies that never went out", () => {
    const stay = { room_type_id: 2, check_in_date: "2026-12-19", check_out_date: "2026-12-20", rooms_count: 1, adults: 2, chargeable_children: 0 };
    const offered = async () => (await harness.database.query<{ offered_total_rupees: number }>("select offered_total_rupees from quotes order by id")).rows.map((row) => row.offered_total_rupees);
    const pendingDraftId = async () => (await harness.database.query<{ id: number }>("select id from drafts where status = 'pending'")).rows[0]!.id;

    async function quoteThenAskForDiscount(): Promise<number> {
      harness.llm.enqueue(toolCallResponse([{ name: "create_room_quote", input: stay }]), textResponse("Pool Villa is ₹11,000."));
      await harness.guestSends(GUEST_PHONE, "Pool villa 19 Dec 1 night, 2 adults", "Karan");
      await harness.runDueJobs();
      await approveDraft(harness.app, await pendingDraftId(), null);
      harness.llm.enqueue(textResponse("A special price for you."));
      await harness.guestSends(GUEST_PHONE, "Too expensive, any discount?");
      await harness.runDueJobs();
      return (await offered())[0]!;
    }

    it("gives the same first counter again when the guest writes before the draft is approved", async () => {
      const firstCounter = await quoteThenAskForDiscount();
      expect(firstCounter).toBeLessThan(11000);
      const waiting = await pendingDraftId();
      harness.llm.enqueue(textResponse("Here is your special price."));
      await harness.guestSends(GUEST_PHONE, "Any discount please?");
      await harness.runDueJobs();
      expect(await offered()).toEqual([firstCounter]);
      expect(await approveDraft(harness.app, waiting, null)).toMatchObject({ ok: false });
    });

    it("does not lower the price again after a discarded draft or a failed attempt, but does once the guest has seen it", async () => {
      const firstCounter = await quoteThenAskForDiscount();
      await discardDraft(harness.app, await pendingDraftId());
      harness.llm.enqueue(() => {
        throw new Error("AI service is busy");
      });
      await harness.guestSends(GUEST_PHONE, "Any discount?");
      await harness.runDueJobs();
      harness.llm.enqueue(textResponse("Special price."));
      harness.advanceMinutes(30);
      await harness.runDueJobs();
      expect(await offered()).toEqual([firstCounter]);

      await approveDraft(harness.app, await pendingDraftId(), null);
      harness.llm.enqueue(textResponse("Final price."));
      await harness.guestSends(GUEST_PHONE, "Still too much, more discount?");
      await harness.runDueJobs();
      expect((await offered())[0]).toBeLessThan(firstCounter);
    });
  });

  it("never tells the guest a payment request is coming when the team collects the advance", async () => {
    await harness.updateSettings((settings) => void (settings.payments.mode = "off"));
    let systemPrompt = "";
    harness.llm.enqueue(
      toolCallResponse([{ name: "create_room_quote", input: { room_type_id: 2, check_in_date: "2026-12-19", check_out_date: "2026-12-20", rooms_count: 1, adults: 2, chargeable_children: 0 } }]),
      (request) => {
        systemPrompt = JSON.stringify(request.system);
        const quoteId = (latestToolResult(request) as { quote_id: number }).quote_id;
        return toolCallResponse([{ name: "create_booking_hold_and_request_payment", input: { quote_id: quoteId, guest_name: "Karan", perks_promised: [] } }]);
      },
      (request) => {
        expect(latestToolResult(request).note).toContain("team will share the payment details");
        return textResponse("Pool Villa 19 Dec is on hold for you. Our team will share the payment details shortly.");
      },
    );
    await harness.guestSends(GUEST_PHONE, "Pool villa 19 Dec 1 night, book it. Name Karan", "Karan");
    await harness.runDueJobs();
    expect(systemPrompt).toContain("Online payment is off");
    expect(systemPrompt).not.toContain("which sends the payment request itself");

    const draft = (await harness.database.query<{ id: number }>("select id from drafts where status = 'pending'")).rows[0]!;
    expect(await approveDraft(harness.app, draft.id, null)).toEqual({ ok: true, messagesSent: 1 });
    expect(sentTexts(harness.transport, GUEST_PHONE)).toHaveLength(1);
    const booking = (await harness.database.query<{ status: string }>("select status from bookings")).rows[0]!;
    expect(booking.status).toBe("held");
    const alerts = await harness.database.query("select 1 from team_alerts where title like 'Collect advance%'");
    expect(alerts.rows).toHaveLength(1);
  });

  it("forces draft mode on a live number while demo prices are in place", async () => {
    await harness.updateSettings((settings) => {
      settings.automation.mode = "autopilot";
    });
    harness.app.config.whatsApp.mode = "cloud_api";
    harness.llm.enqueue(textResponse("Ji, batayiye kaise madad karun?"));
    await harness.guestSends(GUEST_PHONE, "Hello");
    await harness.runDueJobs();
    expect(harness.transport.sentMessages).toHaveLength(0);
    expect((await harness.database.query("select * from drafts where status = 'pending'")).rows).toHaveLength(1);
  });
});
