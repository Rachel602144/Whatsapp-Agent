import { describe, expect, it } from "vitest";
import type { CateringPackage, EventSpace, PriceOverride, RoomType } from "../../src/domain/catalog.js";
import { computeFloorTotal, decideNegotiationStep } from "../../src/domain/negotiation.js";
import { computeAdvanceAmount, priceEvent, priceRoomStay } from "../../src/domain/pricing.js";

const luxuryRoom: RoomType = {
  id: 1,
  name: "Luxury Room",
  description: "",
  totalRooms: 6,
  baseOccupancyAdults: 2,
  maxAdults: 3,
  maxChildren: 2,
  weekdayRateRupees: 4500,
  weekendRateRupees: 5500,
  extraAdultRateRupees: 1200,
  extraChildRateRupees: 600,
  photoUrls: [],
  isActive: true,
  sortOrder: 1,
};

const lawn: EventSpace = {
  id: 1,
  name: "Outdoor Lawn",
  description: "",
  seatingCapacity: 500,
  floatingCapacity: 700,
  fullDayRentalRupees: 150000,
  halfDayRentalRupees: 90000,
  photoUrls: [],
  isActive: true,
  sortOrder: 1,
};

const vegStandard: CateringPackage = {
  id: 1,
  name: "Veg Standard Buffet",
  description: "",
  perGuestRateRupees: 900,
  minimumGuests: 100,
  isActive: true,
  sortOrder: 1,
};

const newYearsEve: PriceOverride = {
  id: 1,
  label: "New Year's Eve",
  appliesTo: "all",
  startDate: "2026-12-31",
  endDateExclusive: "2027-01-01",
  rateMultiplier: 1.5,
  allowDiscount: false,
  minRoomsForDiscount: 1,
};

describe("room stay pricing", () => {
  it("charges weekend rates on Friday and Saturday nights only", () => {
    // Thu 10 Dec to Sun 13 Dec: Thu (weekday), Fri (weekend), Sat (weekend).
    const result = priceRoomStay({
      roomType: luxuryRoom,
      checkInDate: "2026-12-10",
      checkOutDate: "2026-12-13",
      roomsCount: 1,
      adults: 2,
      chargeableChildren: 0,
      weekendNights: [5, 6],
      overrides: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.listTotalRupees).toBe(4500 + 5500 + 5500);
    expect(result.quote.discountAllowed).toBe(true);
  });

  it("adds extra adult and child charges per night", () => {
    const result = priceRoomStay({
      roomType: luxuryRoom,
      checkInDate: "2026-12-14",
      checkOutDate: "2026-12-16",
      roomsCount: 1,
      adults: 3,
      chargeableChildren: 1,
      weekendNights: [5, 6],
      overrides: [],
    });
    expect(result.ok && result.quote.listTotalRupees).toBe(2 * 4500 + 2 * 1200 + 2 * 600);
  });

  it("applies New Year's Eve pricing and blocks discounts", () => {
    const result = priceRoomStay({
      roomType: luxuryRoom,
      checkInDate: "2026-12-31",
      checkOutDate: "2027-01-01",
      roomsCount: 2,
      adults: 4,
      chargeableChildren: 0,
      weekendNights: [5, 6],
      overrides: [newYearsEve],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 31 Dec 2026 is a Thursday: weekday rate 4500 × 1.5 = 6750 per room.
    expect(result.quote.listTotalRupees).toBe(2 * 6750);
    expect(result.quote.discountAllowed).toBe(false);
  });

  it("allows a discount on a special date only from the minimum number of rooms", () => {
    const groupOnly: PriceOverride = { ...newYearsEve, allowDiscount: true, minRoomsForDiscount: 4 };
    const stay = (roomsCount: number, checkInDate = "2026-12-31", checkOutDate = "2027-01-01") => {
      const result = priceRoomStay({
        roomType: { ...luxuryRoom, totalRooms: 4 },
        checkInDate,
        checkOutDate,
        roomsCount,
        adults: 2 * roomsCount,
        chargeableChildren: 0,
        weekendNights: [5, 6],
        overrides: [groupOnly],
      });
      if (!result.ok) throw new Error(result.reason);
      return result.quote;
    };
    expect(stay(1).discountAllowed).toBe(false);
    expect(stay(3).discountAllowed).toBe(false);
    expect(stay(3).notes.join(" ")).toContain("at least 4 rooms");
    expect(stay(4).discountAllowed).toBe(true);
    expect(stay(4).notes.join(" ")).not.toContain("No discount");
    // A longer stay that includes the special night follows the same rule. A stay outside it doesn't.
    expect(stay(3, "2026-12-30", "2027-01-01").discountAllowed).toBe(false);
    expect(stay(1, "2026-12-29", "2026-12-31").discountAllowed).toBe(true);
    // A fully blocked date stays blocked for any number of rooms.
    expect(priceRoomStay({
      roomType: { ...luxuryRoom, totalRooms: 4 },
      checkInDate: "2026-12-31",
      checkOutDate: "2027-01-01",
      roomsCount: 4,
      adults: 8,
      chargeableChildren: 0,
      weekendNights: [5, 6],
      overrides: [{ ...groupOnly, allowDiscount: false }],
    })).toMatchObject({ ok: true, quote: { discountAllowed: false } });
  });

  it("rejects parties that don't fit", () => {
    const result = priceRoomStay({
      roomType: luxuryRoom,
      checkInDate: "2026-12-14",
      checkOutDate: "2026-12-15",
      roomsCount: 1,
      adults: 4,
      chargeableChildren: 0,
      weekendNights: [5, 6],
      overrides: [],
    });
    expect(result.ok).toBe(false);
  });

  it("rejects zero-night stays", () => {
    const result = priceRoomStay({
      roomType: luxuryRoom,
      checkInDate: "2026-12-14",
      checkOutDate: "2026-12-14",
      roomsCount: 1,
      adults: 2,
      chargeableChildren: 0,
      weekendNights: [5, 6],
      overrides: [],
    });
    expect(result.ok).toBe(false);
  });
});

describe("event pricing", () => {
  it("charges rental plus catering, with the package minimum", () => {
    const result = priceEvent({ space: lawn, slot: "evening", eventDate: "2027-02-14", guestCount: 80, cateringPackage: vegStandard, overrides: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.listTotalRupees).toBe(90000 + 100 * 900);
    expect(result.quote.notes.join(" ")).toContain("minimum of 100");
  });

  it("refuses more guests than the space holds", () => {
    const result = priceEvent({ space: lawn, slot: "full_day", eventDate: "2027-02-14", guestCount: 800, cateringPackage: vegStandard, overrides: [] });
    expect(result.ok).toBe(false);
  });
});

describe("advance amounts", () => {
  it("takes a percentage for stays and a fixed token for events", () => {
    const fixedToken = { roomAdvancePercent: 50, eventAdvanceKind: "fixed_token" as const, eventAdvancePercent: 50, eventTokenAmountRupees: 21000 };
    const percentAdvance = { ...fixedToken, eventAdvanceKind: "percent" as const };
    expect(computeAdvanceAmount("room_stay", 15500, fixedToken)).toBe(7750);
    expect(computeAdvanceAmount("room_stay", 15501, fixedToken)).toBe(7751);
    expect(computeAdvanceAmount("event", 300000, fixedToken)).toBe(21000);
    expect(computeAdvanceAmount("event", 15000, fixedToken)).toBe(15000);
    expect(computeAdvanceAmount("event", 60000, percentAdvance)).toBe(30000);
    expect(computeAdvanceAmount("event", 60001, percentAdvance)).toBe(30001);
  });
});

describe("negotiation", () => {
  const policy = { maxDiscountPercent: 12, firstCounterShareOfDiscount: 0.5, roundToRupees: 100 };

  it("rounds the floor up so it never undercuts the owner's limit", () => {
    expect(computeFloorTotal(50000, policy, true)).toBe(44000);
    expect(computeFloorTotal(15500, policy, true)).toBe(13700); // 13,640 rounded up to 13,700
    expect(computeFloorTotal(15500, policy, false)).toBe(15500);
  });

  it("first counters halfway, then goes to the floor, then holds", () => {
    const floor = computeFloorTotal(50000, policy, true);
    const first = decideNegotiationStep({ listTotalRupees: 50000, floorTotalRupees: floor, offeredTotalRupees: 50000, concessionsMade: 0, discountAllowed: true }, policy, 35000);
    expect(first).toEqual({ outcome: "counter_offer", newOfferedTotalRupees: 47000, isConcession: true });

    const second = decideNegotiationStep({ listTotalRupees: 50000, floorTotalRupees: floor, offeredTotalRupees: 47000, concessionsMade: 1, discountAllowed: true }, policy, 35000);
    expect(second).toEqual({ outcome: "counter_offer", newOfferedTotalRupees: 44000, isConcession: true });

    const third = decideNegotiationStep({ listTotalRupees: 50000, floorTotalRupees: floor, offeredTotalRupees: 44000, concessionsMade: 2, discountAllowed: true }, policy, 35000);
    expect(third).toEqual({ outcome: "final_offer_reached", newOfferedTotalRupees: 44000, isConcession: false });
  });

  it("accepts a guest price that is within the limit after the first counter", () => {
    const decision = decideNegotiationStep(
      { listTotalRupees: 50000, floorTotalRupees: 44000, offeredTotalRupees: 47000, concessionsMade: 1, discountAllowed: true },
      policy,
      45000,
    );
    expect(decision).toEqual({ outcome: "accepted_guest_price", newOfferedTotalRupees: 45000, isConcession: true });
  });

  it("never goes below the floor however low the guest asks", () => {
    for (const request of [1, 100, 10000, 43999]) {
      let state = { listTotalRupees: 50000, floorTotalRupees: 44000, offeredTotalRupees: 50000, concessionsMade: 0, discountAllowed: true };
      for (let step = 0; step < 5; step += 1) {
        const decision = decideNegotiationStep(state, policy, request);
        expect(decision.newOfferedTotalRupees).toBeGreaterThanOrEqual(44000);
        state = { ...state, offeredTotalRupees: decision.newOfferedTotalRupees, concessionsMade: state.concessionsMade + (decision.isConcession ? 1 : 0) };
      }
      expect(state.offeredTotalRupees).toBe(44000);
    }
  });

  it("refuses discounts on no-discount dates", () => {
    const decision = decideNegotiationStep(
      { listTotalRupees: 13500, floorTotalRupees: 13500, offeredTotalRupees: 13500, concessionsMade: 0, discountAllowed: false },
      policy,
      10000,
    );
    expect(decision.outcome).toBe("no_discount_allowed");
    expect(decision.newOfferedTotalRupees).toBe(13500);
  });

  it("does not lower the price when the guest's number is higher", () => {
    const decision = decideNegotiationStep(
      { listTotalRupees: 50000, floorTotalRupees: 44000, offeredTotalRupees: 47000, concessionsMade: 1, discountAllowed: true },
      policy,
      48000,
    );
    expect(decision).toEqual({ outcome: "guest_price_not_lower", newOfferedTotalRupees: 47000, isConcession: false });
  });

  it("goes straight to the floor when rounding leaves no room for a half step", () => {
    const smallPolicy = { maxDiscountPercent: 1, firstCounterShareOfDiscount: 0.5, roundToRupees: 100 };
    const floor = computeFloorTotal(10000, smallPolicy, true); // 9,900
    const decision = decideNegotiationStep({ listTotalRupees: 10000, floorTotalRupees: floor, offeredTotalRupees: 10000, concessionsMade: 0, discountAllowed: true }, smallPolicy);
    expect(decision.newOfferedTotalRupees).toBe(9900);
  });
});
