import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createBookingHoldFromQuote,
  createManualBooking,
  createRoomStayQuote,
  getEventSpaceAvailability,
  getRoomAvailability,
} from "../../src/domain/bookings.js";
import { findRoomType } from "../../src/domain/catalog.js";
import { upsertContactFromWhatsAppIdentity } from "../../src/domain/contacts.js";
import { confirmPaymentReceived, createPaymentRequestForBooking, expireHeldBookingIfUnpaid } from "../../src/payments/paymentService.js";
import { loadSettings } from "../../src/domain/settings.js";
import { runJob } from "../../src/jobs/jobHandlers.js";
import type { ScheduledJob } from "../../src/jobs/jobQueue.js";
import type { TestHarness } from "./harness.js";
import { createTestHarness } from "./harness.js";

const policy = { maxDiscountPercent: 12, firstCounterShareOfDiscount: 0.5, roundToRupees: 100 };

describe("inventory and holds", () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await createTestHarness();
  });
  afterEach(async () => {
    await harness.close();
  });

  async function guest(phoneNumber: string) {
    return (await upsertContactFromWhatsAppIdentity(harness.database, { phoneNumber, whatsAppUserId: `IN.${phoneNumber}`, profileName: "Guest", username: null }, [])).contact;
  }

  async function villaQuote(contactId: number, roomsCount: number) {
    const villa = (await findRoomType(harness.database, 2))!;
    const created = await createRoomStayQuote(harness.database, {
      contactId,
      roomType: villa,
      checkInDate: "2026-12-24",
      checkOutDate: "2026-12-26",
      roomsCount,
      adults: 2 * roomsCount,
      chargeableChildren: 0,
      weekendNights: [5, 6],
      overrides: [],
      negotiationPolicy: policy,
    });
    if (!created.ok) throw new Error(created.reason);
    return created.quote;
  }

  function hold(contactId: number, quoteId: number) {
    return harness.database.withTransaction((transaction) =>
      createBookingHoldFromQuote(transaction, {
        quoteId,
        contactId,
        guestName: "Guest",
        perksPromised: [],
        holdMinutes: 60,
        paymentsPolicy: { roomAdvancePercent: 50, eventAdvanceKind: "fixed_token", eventAdvancePercent: 50, eventTokenAmountRupees: 21000 },
        now: harness.now(),
      }),
    );
  }

  it("never sells the same last villas twice, even with simultaneous holds", async () => {
    const first = await guest("919800000011");
    const second = await guest("919800000012");
    const firstQuote = await villaQuote(first.id, 2);
    const secondQuote = await villaQuote(second.id, 1);

    const [firstHold, secondHold] = await Promise.all([hold(first.id, firstQuote.id), hold(second.id, secondQuote.id)]);
    const successes = [firstHold, secondHold].filter((result) => result.ok);
    expect(successes).toHaveLength(1);
    const available = await getRoomAvailability(harness.database, "2026-12-24", "2026-12-26", harness.now());
    expect(available.find((entry) => entry.roomTypeId === 2)?.availableRooms).toBe(firstHold.ok ? 0 : 1);
  });

  it("releases an unpaid hold after it lapses, and still honours a late payment if rooms are free", async () => {
    const first = await guest("919800000021");
    const quote = await villaQuote(first.id, 2);
    const held = await hold(first.id, quote.id);
    if (!held.ok) throw new Error(held.reason);
    const settings = await loadSettings(harness.database);
    const contact = (await upsertContactFromWhatsAppIdentity(harness.database, { phoneNumber: "919800000021", whatsAppUserId: null, profileName: null, username: null }, [])).contact;
    const paymentRequest = await createPaymentRequestForBooking(harness.app, settings, held.booking, contact);
    expect(paymentRequest.payment?.amountRupees).toBe(held.booking.advanceRupees);

    harness.advanceMinutes(61);
    expect(await expireHeldBookingIfUnpaid(harness.app, held.booking.id)).toBe(true);
    let available = await getRoomAvailability(harness.database, "2026-12-24", "2026-12-26", harness.now());
    expect(available.find((entry) => entry.roomTypeId === 2)?.availableRooms).toBe(2);

    // A payment that lands after the hold lapsed: rooms are still free, so it confirms.
    await harness.database.query("update payments set status = 'created'");
    const outcome = await confirmPaymentReceived(harness.app, settings, { paymentId: paymentRequest.payment!.id, amountPaidPaise: null, rawEvent: {} });
    expect(outcome).toMatchObject({ outcome: "applied", resultingStatus: "confirmed", inventoryConflict: false });
    available = await getRoomAvailability(harness.database, "2026-12-24", "2026-12-26", harness.now());
    expect(available.find((entry) => entry.roomTypeId === 2)?.availableRooms).toBe(0);
  });

  it("tells the team when a hold lapses and they collect the money themselves", async () => {
    await harness.updateSettings((settings) => void (settings.payments.mode = "off"));
    const contact = await guest("919800000022");
    const quote = await villaQuote(contact.id, 1);
    const held = await hold(contact.id, quote.id);
    if (!held.ok) throw new Error(held.reason);
    const job = { jobType: "hold_expiry", referenceId: held.booking.id, contactId: contact.id } as ScheduledJob;
    const releasedAlerts = () => harness.database.query<{ title: string }>("select title from team_alerts where title like 'Hold released%'");

    expect(await runJob(harness.app, job)).toContain("skipped");
    expect((await releasedAlerts()).rows).toHaveLength(0);

    harness.advanceMinutes(61);
    expect(await runJob(harness.app, job)).toBe("hold expired");
    expect((await releasedAlerts()).rows).toEqual([{ title: `Hold released: booking #${held.booking.id}` }]);
  });

  it("keeps a late-paid booking non-blocking when someone else took the rooms, and alerts the team", async () => {
    const late = await guest("919800000031");
    const quote = await villaQuote(late.id, 2);
    const held = await hold(late.id, quote.id);
    if (!held.ok) throw new Error(held.reason);
    const settings = await loadSettings(harness.database);
    const paymentRequest = await createPaymentRequestForBooking(harness.app, settings, held.booking, late);

    harness.advanceMinutes(61);
    await expireHeldBookingIfUnpaid(harness.app, held.booking.id);
    await harness.database.withTransaction((transaction) =>
      createManualBooking(
        transaction,
        {
          bookingKind: "room_stay",
          source: "staff",
          guestName: "Walk-in",
          roomTypeId: 2,
          roomsCount: 2,
          checkInDate: "2026-12-24",
          checkOutDate: "2026-12-26",
          eventSpaceId: null,
          eventDate: null,
          eventSlot: null,
          guestCount: null,
          totalRupees: 40000,
          notes: "",
        },
        harness.now(),
      ),
    );
    await harness.database.query("update payments set status = 'created'");
    const outcome = await confirmPaymentReceived(harness.app, settings, { paymentId: paymentRequest.payment!.id, amountPaidPaise: null, rawEvent: {} });
    expect(outcome).toMatchObject({ outcome: "applied", resultingStatus: "expired", inventoryConflict: true });
    const alerts = await harness.database.query<{ title: string }>("select title from team_alerts where title like '%PAID BUT NOT AVAILABLE%'");
    expect(alerts.rows).toHaveLength(1);
  });

  it("tracks event slots: a morning booking leaves the evening free but not the full day", async () => {
    await harness.database.withTransaction((transaction) =>
      createManualBooking(
        transaction,
        {
          bookingKind: "event",
          source: "staff",
          guestName: "Mehendi",
          roomTypeId: null,
          roomsCount: null,
          checkInDate: null,
          checkOutDate: null,
          eventSpaceId: 1,
          eventDate: "2027-01-20",
          eventSlot: "morning",
          guestCount: 200,
          totalRupees: 0,
          notes: "",
        },
        harness.now(),
      ),
    );
    const availability = await getEventSpaceAvailability(harness.database, "2027-01-20", harness.now());
    expect(availability.find((entry) => entry.eventSpaceId === 1)?.availableSlots).toEqual(["evening"]);
    expect(availability.find((entry) => entry.eventSpaceId === 2)?.availableSlots).toEqual(["full_day", "morning", "evening"]);
  });

  it("matches a returning guest who now hides their number behind a username", async () => {
    const before = await upsertContactFromWhatsAppIdentity(harness.database, { phoneNumber: "919800000041", whatsAppUserId: "IN.abc", profileName: "Ravi", username: null }, []);
    const after = await upsertContactFromWhatsAppIdentity(harness.database, { phoneNumber: null, whatsAppUserId: "IN.abc", profileName: "Ravi", username: "ravi.k" }, []);
    expect(after.isNew).toBe(false);
    expect(after.contact.id).toBe(before.contact.id);
    expect(after.contact.phoneNumber).toBe("919800000041");
    expect(after.contact.username).toBe("ravi.k");
  });
});
