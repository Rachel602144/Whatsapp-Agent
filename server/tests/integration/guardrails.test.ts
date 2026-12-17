import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LlmRequest } from "../../src/agent/llmClient.js";
import { createTestHarness, latestToolResult, sentTexts, textResponse, toolCallResponse, type TestHarness } from "./harness.js";

const GUEST_PHONE = "919811111111";
const SATURDAY_STAY = { check_in_date: "2026-12-12", check_out_date: "2026-12-13", adults: 2, chargeable_children: 0 };
const SATURDAY_FACTS = "📋 Luxury Room, Sat, 12 Dec, 2026 → Sun, 13 Dec, 2026 (1 night), 2 adults";

function systemText(request: LlmRequest): string {
  return Array.isArray(request.system) ? request.system.map((block) => block.text).join("\n") : String(request.system ?? "");
}

describe("guardrails around the AI's answers", () => {
  let harness: TestHarness;
  let luxuryRoomId: number;

  beforeEach(async () => {
    harness = await createTestHarness();
    const room = await harness.database.query<{ id: number }>("select id from room_types where name = 'Luxury Room'");
    luxuryRoomId = room.rows[0]!.id;
  });

  afterEach(async () => {
    await harness.close();
  });

  /** Guest asks for Saturday, the AI checks and quotes. Returns the quote id. */
  async function quoteSaturdayStay(): Promise<number> {
    harness.llm.enqueue(
      toolCallResponse([{ name: "check_room_availability", input: SATURDAY_STAY }]),
      toolCallResponse([{ name: "create_room_quote", input: { ...SATURDAY_STAY, room_type_id: luxuryRoomId, rooms_count: 1 } }]),
      textResponse("Luxury Room ₹5,500 hai. Book karein?"),
    );
    await harness.guestSends(GUEST_PHONE, "Hi, 2 adults ke liye is Saturday 1 night room chahiye");
    await harness.runDueJobs();
    const quote = await harness.database.query<{ id: number }>("select id from quotes order by id desc limit 1");
    return quote.rows[0]!.id;
  }

  async function quoteRow(quoteId: number) {
    const result = await harness.database.query<{ offered_total_rupees: number; concessions_made: number }>(
      "select offered_total_rupees, concessions_made from quotes where id = $1",
      [quoteId],
    );
    return result.rows[0]!;
  }

  it("ends every quoting reply with the real dates and price, written by code", async () => {
    await quoteSaturdayStay();
    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual([`Luxury Room ₹5,500 hai. Book karein?\n\n${SATURDAY_FACTS}: *₹5,500*`]);
  });

  it("lets the booking system answer a price request before the AI, and never concedes twice for one message", async () => {
    const quoteId = await quoteSaturdayStay();

    let systemSeenByModel = "";
    harness.llm.enqueue(
      (request) => {
        systemSeenByModel = systemText(request);
        // A weak model calls the tool again anyway. It must get the same answer, not a second discount.
        return toolCallResponse([{ name: "respond_to_price_negotiation", input: { quote_id: quoteId, guest_requested_total_rupees: 4500 } }]);
      },
      (request) => {
        expect(latestToolResult(request).offer_total_rupees).toBe(5200);
        return textResponse("Aapke liye ₹5,200 kar sakte hain 🙏");
      },
    );
    await harness.guestSends(GUEST_PHONE, "Thoda kam karo na, 4500 mein?");
    await harness.runDueJobs();

    expect(systemSeenByModel).toContain("PRICE REQUEST ALREADY HANDLED");
    expect(systemSeenByModel).toContain("₹5,200");
    expect(await quoteRow(quoteId)).toEqual({ offered_total_rupees: 5200, concessions_made: 1 });
    expect(sentTexts(harness.transport, GUEST_PHONE).at(-1)).toBe(`Aapke liye ₹5,200 kar sakte hain 🙏\n\n${SATURDAY_FACTS}: *₹5,200* (was ₹5,500)`);
  });

  it("shows the guest the new dates when the AI swaps dates to hit their price", async () => {
    const quoteId = await quoteSaturdayStay();
    const wednesdayStay = { check_in_date: "2026-12-16", check_out_date: "2026-12-17", adults: 2, chargeable_children: 0 };
    harness.llm.enqueue(
      toolCallResponse([{ name: "create_room_quote", input: { ...wednesdayStay, room_type_id: luxuryRoomId, rooms_count: 1 } }]),
      textResponse("₹4,500 ka quote ready hai. Aap confirm karna chahenge?"),
    );
    await harness.guestSends(GUEST_PHONE, "Thoda kam karo na, 4500 mein?");
    await harness.runDueJobs();

    const reply = sentTexts(harness.transport, GUEST_PHONE).at(-1)!;
    expect(reply).toContain(`${SATURDAY_FACTS}: *₹5,200* (was ₹5,500)`);
    expect(reply).toContain("📋 Luxury Room, Wed, 16 Dec, 2026 → Thu, 17 Dec, 2026 (1 night), 2 adults: *₹4,500*");
    expect(await quoteRow(quoteId)).toEqual({ offered_total_rupees: 5200, concessions_made: 1 });
  });

  it("gives no discount when the guest isn't asking for one", async () => {
    const quoteId = await quoteSaturdayStay();
    let systemSeenByModel = "";
    harness.llm.enqueue((request) => {
      systemSeenByModel = systemText(request);
      return textResponse("Ji, 2 rooms ke liye check karta hoon.");
    });
    await harness.guestSends(GUEST_PHONE, "kam se kam 2 rooms chahiye");
    await harness.runDueJobs();

    expect(systemSeenByModel).not.toContain("PRICE REQUEST ALREADY HANDLED");
    expect(await quoteRow(quoteId)).toEqual({ offered_total_rupees: 5500, concessions_made: 0 });
    expect(sentTexts(harness.transport, GUEST_PHONE).at(-1)).toBe("Ji, 2 rooms ke liye check karta hoon.");
  });

  it("deletes fact lines the AI writes itself and keeps only the real one", async () => {
    harness.llm.enqueue(
      toolCallResponse([{ name: "create_room_quote", input: { ...SATURDAY_STAY, room_type_id: luxuryRoomId, rooms_count: 1 } }]),
      textResponse("Ji, Saturday ke liye room hai.\n\n📋 Luxury Room, Sat 12 Dec: *₹4,000*"),
    );
    await harness.guestSends(GUEST_PHONE, "Hi, 2 adults ke liye is Saturday 1 night room chahiye");
    await harness.runDueJobs();
    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual([`Ji, Saturday ke liye room hai.\n\n${SATURDAY_FACTS}: *₹5,500*`]);
  });

  it("adds the advance to the fact line when a reply books a quote", async () => {
    await harness.updateSettings((settings) => {
      settings.automation.mode = "suggestive";
    });
    const quoteId = await quoteSaturdayStay();
    harness.llm.enqueue(
      toolCallResponse([{ name: "create_booking_hold_and_request_payment", input: { quote_id: quoteId, guest_name: "Rahul", perks_promised: [] } }]),
      textResponse("Rahul ji, payment link aa raha hai.\n📋 Luxury Room: ₹5,500 (₹2,750 advance)"),
    );
    await harness.guestSends(GUEST_PHONE, "Theek hai, book kar do. Naam Rahul hai");
    await harness.runDueJobs();

    const draft = await harness.database.query<{ body_text: string; pending_actions: Array<{ toolName: string }> }>(
      "select body_text, pending_actions from drafts where status = 'pending'",
    );
    expect(draft.rows[0]?.body_text).toBe(`Rahul ji, payment link aa raha hai.\n\n${SATURDAY_FACTS}: *₹5,500* · advance *₹2,750*`);
    expect(draft.rows[0]?.pending_actions.map((action) => action.toolName)).toEqual(["create_booking_hold_and_request_payment"]);
  });

  it("puts the same fact line in drafts waiting for approval", async () => {
    await harness.updateSettings((settings) => {
      settings.automation.mode = "suggestive";
    });
    await quoteSaturdayStay();
    const draft = await harness.database.query<{ body_text: string }>("select body_text from drafts where status = 'pending'");
    expect(draft.rows[0]?.body_text).toBe(`Luxury Room ₹5,500 hai. Book karein?\n\n${SATURDAY_FACTS}: *₹5,500*`);
    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual([]);
  });

  it("lists every unanswered guest message so the newest request is not ignored", async () => {
    let systemSeenByModel = "";
    harness.llm.enqueue((request) => {
      systemSeenByModel = systemText(request);
      return textResponse("Sure, checking 19 to 21 Dec for 3 adults.");
    });
    await harness.guestSends(GUEST_PHONE, "Room for 2 adults on 31 Dec for 1 night?");
    await harness.guestSends(GUEST_PHONE, "Room for 3 adults from 19 Dec to 21 Dec?");
    await harness.runDueJobs();

    expect(systemSeenByModel).toContain("UNANSWERED GUEST MESSAGES: the guest sent 2 messages");
    expect(systemSeenByModel).toContain("1. Room for 2 adults on 31 Dec for 1 night?");
    expect(systemSeenByModel).toContain("2. Room for 3 adults from 19 Dec to 21 Dec?");
  });

  it("adds no unanswered-messages note for a single message", async () => {
    let systemSeenByModel = "";
    harness.llm.enqueue((request) => {
      systemSeenByModel = systemText(request);
      return textResponse("Hello!");
    });
    await harness.guestSends(GUEST_PHONE, "Hi");
    await harness.runDueJobs();
    expect(systemSeenByModel).not.toContain("UNANSWERED GUEST MESSAGES");
  });

  it("forces a reply with the real quote facts when the AI runs out of tool rounds, instead of failing the turn", async () => {
    const checkAgain = toolCallResponse([{ name: "check_room_availability", input: SATURDAY_STAY }]);
    let finalRequest: LlmRequest | undefined;
    harness.llm.enqueue(
      toolCallResponse([{ name: "create_room_quote", input: { ...SATURDAY_STAY, room_type_id: luxuryRoomId, rooms_count: 1 } }]),
      checkAgain, checkAgain, checkAgain, checkAgain, checkAgain, checkAgain, checkAgain,
      (request) => {
        finalRequest = request;
        return textResponse("Luxury Room for Saturday is ₹5,500.");
      },
    );
    await harness.guestSends(GUEST_PHONE, "Room for 2 adults this Saturday?");
    await harness.runDueJobs();

    expect(finalRequest?.tool_choice).toEqual({ type: "none" });
    expect(systemText(finalRequest!)).toContain("TOOL LIMIT REACHED");
    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual([`Luxury Room for Saturday is ₹5,500.\n\n${SATURDAY_FACTS}: *₹5,500*`]);
  });

  it("keeps perks back on a first counter-offer and allows them once the price is final", async () => {
    const quoteId = await quoteSaturdayStay();
    const systems: string[] = [];
    const capture = (request: LlmRequest) => {
      systems.push(systemText(request));
      return textResponse("Best I can do.");
    };
    harness.llm.enqueue(capture);
    await harness.guestSends(GUEST_PHONE, "Too costly, can you do 4000?");
    await harness.runDueJobs();
    harness.llm.enqueue(capture);
    await harness.guestSends(GUEST_PHONE, "Still too much, 4000 please");
    await harness.runDueJobs();
    harness.llm.enqueue(capture);
    await harness.guestSends(GUEST_PHONE, "Please, 4000 final?");
    await harness.runDueJobs();

    expect(systems[0]).toContain('"outcome":"counter_offer"');
    expect(systems[0]).toContain('"perks_you_may_offer":[]');
    const finalSystem = systems.find((text) => text.includes('"outcome":"final_offer_reached"'));
    expect(finalSystem, `quote ${quoteId} never reached its final offer`).toBeDefined();
    expect(finalSystem).not.toContain('"perks_you_may_offer":[]');
  });
});
