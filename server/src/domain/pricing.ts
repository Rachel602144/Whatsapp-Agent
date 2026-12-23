import type { CateringPackage, EventSlot, EventSpace, PriceOverride, RoomType } from "./catalog.js";
import { describeEventSlot } from "./catalog.js";
import { dayOfWeek, formatDateForGuests, isValidDateString, listNightsOfStay } from "./dates.js";
import { formatRupees } from "./money.js";

export interface PriceLineItem {
  label: string;
  amountRupees: number;
}

export interface PricedQuote {
  lineItems: PriceLineItem[];
  listTotalRupees: number;
  /** False when any date falls in a "no discount" period such as New Year's Eve. */
  discountAllowed: boolean;
  notes: string[];
}

export type PricingResult = { ok: true; quote: PricedQuote } | { ok: false; reason: string };

export const MAXIMUM_NIGHTS_PER_STAY = 30;

/** Overrides covering a date. Several can apply. The highest multiplier and the strictest discount rule win. */
export function findApplicableOverrides(
  overrides: readonly PriceOverride[],
  dateString: string,
  target: "rooms" | "event_spaces",
): PriceOverride[] {
  return overrides.filter(
    (override) =>
      (override.appliesTo === "all" || override.appliesTo === target) &&
      override.startDate <= dateString &&
      dateString < override.endDateExclusive,
  );
}

interface CombinedOverride {
  multiplier: number;
  allowDiscount: boolean;
  minRoomsForDiscount: number;
  labels: string[];
}

function combinedOverride(applicable: readonly PriceOverride[]): CombinedOverride {
  if (applicable.length === 0) return { multiplier: 1, allowDiscount: true, minRoomsForDiscount: 1, labels: [] };
  return {
    multiplier: Math.max(...applicable.map((override) => override.rateMultiplier)),
    allowDiscount: applicable.every((override) => override.allowDiscount),
    minRoomsForDiscount: Math.max(...applicable.map((override) => override.minRoomsForDiscount)),
    labels: applicable.map((override) => override.label),
  };
}

export interface RoomStayRequest {
  roomType: RoomType;
  checkInDate: string;
  checkOutDate: string;
  roomsCount: number;
  adults: number;
  /** Children who are charged (above the free age in the child policy). */
  chargeableChildren: number;
  weekendNights: readonly number[];
  overrides: readonly PriceOverride[];
}

export function priceRoomStay(request: RoomStayRequest): PricingResult {
  const { roomType, checkInDate, checkOutDate, roomsCount, adults, chargeableChildren } = request;
  if (!isValidDateString(checkInDate) || !isValidDateString(checkOutDate)) {
    return { ok: false, reason: "Dates must be valid YYYY-MM-DD dates." };
  }
  const nights = listNightsOfStay(checkInDate, checkOutDate);
  if (nights.length === 0) return { ok: false, reason: "Check-out must be after check-in." };
  if (nights.length > MAXIMUM_NIGHTS_PER_STAY) {
    return { ok: false, reason: `Stays longer than ${MAXIMUM_NIGHTS_PER_STAY} nights need the team. Hand off to a human.` };
  }
  if (!Number.isInteger(roomsCount) || roomsCount < 1) return { ok: false, reason: "Rooms count must be at least 1." };
  if (!Number.isInteger(adults) || adults < 1) return { ok: false, reason: "At least 1 adult is needed." };
  if (!Number.isInteger(chargeableChildren) || chargeableChildren < 0) return { ok: false, reason: "Children count cannot be negative." };
  if (roomsCount > roomType.totalRooms) {
    return { ok: false, reason: `${roomType.name} has only ${roomType.totalRooms} rooms in total.` };
  }
  if (adults > roomsCount * roomType.maxAdults) {
    return {
      ok: false,
      reason: `${adults} adults need more rooms: ${roomType.name} fits at most ${roomType.maxAdults} adults per room.`,
    };
  }
  if (chargeableChildren > roomsCount * roomType.maxChildren) {
    return {
      ok: false,
      reason: `${roomType.name} fits at most ${roomType.maxChildren} children per room (above the free age).`,
    };
  }

  const lineItems: PriceLineItem[] = [];
  const notes: string[] = [];
  let everyNightAllowsDiscount = true;
  let minRoomsForDiscount = 1;
  const overrideLabelsUsed = new Set<string>();

  for (const night of nights) {
    const isWeekendNight = request.weekendNights.includes(dayOfWeek(night));
    const baseRate = isWeekendNight ? roomType.weekendRateRupees : roomType.weekdayRateRupees;
    const override = combinedOverride(findApplicableOverrides(request.overrides, night, "rooms"));
    if (!override.allowDiscount) everyNightAllowsDiscount = false;
    minRoomsForDiscount = Math.max(minRoomsForDiscount, override.minRoomsForDiscount);
    override.labels.forEach((label) => overrideLabelsUsed.add(label));
    const nightlyRoomRate = Math.round(baseRate * override.multiplier);
    const rateKind = override.labels.length > 0 ? override.labels.join(", ") : isWeekendNight ? "weekend rate" : "weekday rate";
    lineItems.push({
      label: `${formatDateForGuests(night)} night: ${roomType.name} × ${roomsCount} @ ${formatRupees(nightlyRoomRate)} (${rateKind})`,
      amountRupees: nightlyRoomRate * roomsCount,
    });
  }

  const extraAdults = Math.max(0, adults - roomsCount * roomType.baseOccupancyAdults);
  if (extraAdults > 0 && roomType.extraAdultRateRupees > 0) {
    lineItems.push({
      label: `Extra adult charge: ${extraAdults} adult(s) × ${nights.length} night(s) @ ${formatRupees(roomType.extraAdultRateRupees)}`,
      amountRupees: extraAdults * nights.length * roomType.extraAdultRateRupees,
    });
  }
  if (chargeableChildren > 0 && roomType.extraChildRateRupees > 0) {
    lineItems.push({
      label: `Child charge: ${chargeableChildren} child(ren) × ${nights.length} night(s) @ ${formatRupees(roomType.extraChildRateRupees)}`,
      amountRupees: chargeableChildren * nights.length * roomType.extraChildRateRupees,
    });
  }
  if (overrideLabelsUsed.size > 0) {
    notes.push(`Special pricing applies: ${[...overrideLabelsUsed].join(", ")}.`);
  }
  const discountAllowed = everyNightAllowsDiscount && roomsCount >= minRoomsForDiscount;
  if (!everyNightAllowsDiscount) {
    notes.push("No discount is allowed for these dates.");
  } else if (!discountAllowed) {
    notes.push(`No discount is allowed for these dates unless at least ${minRoomsForDiscount} rooms are booked together.`);
  }

  const listTotalRupees = lineItems.reduce((sum, item) => sum + item.amountRupees, 0);
  return { ok: true, quote: { lineItems, listTotalRupees, discountAllowed, notes } };
}

export interface EventRequest {
  space: EventSpace;
  slot: EventSlot;
  eventDate: string;
  guestCount: number;
  cateringPackage: CateringPackage;
  overrides: readonly PriceOverride[];
}

export function priceEvent(request: EventRequest): PricingResult {
  const { space, slot, eventDate, guestCount, cateringPackage } = request;
  if (!isValidDateString(eventDate)) return { ok: false, reason: "Event date must be a valid YYYY-MM-DD date." };
  if (!Number.isInteger(guestCount) || guestCount < 1) return { ok: false, reason: "Guest count must be at least 1." };
  if (guestCount > space.floatingCapacity) {
    return {
      ok: false,
      reason: `${space.name} holds at most ${space.floatingCapacity} guests (${space.seatingCapacity} seated). Suggest another space or hand off.`,
    };
  }

  const override = combinedOverride(findApplicableOverrides(request.overrides, eventDate, "event_spaces"));
  const baseRental = slot === "full_day" ? space.fullDayRentalRupees : space.halfDayRentalRupees;
  const rental = Math.round(baseRental * override.multiplier);
  const billableGuests = Math.max(guestCount, cateringPackage.minimumGuests);

  const lineItems: PriceLineItem[] = [];
  if (rental > 0) {
    const rentalNote = override.labels.length > 0 ? ` (${override.labels.join(", ")})` : "";
    lineItems.push({
      label: `${space.name} rental, ${describeEventSlot(slot)}, ${formatDateForGuests(eventDate)}${rentalNote}`,
      amountRupees: rental,
    });
  }
  lineItems.push({
    label: `${cateringPackage.name}: ${billableGuests} guests @ ${formatRupees(cateringPackage.perGuestRateRupees)} per guest`,
    amountRupees: billableGuests * cateringPackage.perGuestRateRupees,
  });

  const notes: string[] = [];
  if (billableGuests > guestCount) {
    notes.push(`${cateringPackage.name} has a minimum of ${cateringPackage.minimumGuests} guests, so ${billableGuests} guests are charged.`);
  }
  if (guestCount > space.seatingCapacity) {
    notes.push(`${space.name} seats ${space.seatingCapacity}. The other guests would be standing (floating capacity ${space.floatingCapacity}).`);
  }
  if (override.labels.length > 0) notes.push(`Special pricing applies: ${override.labels.join(", ")}.`);
  if (!override.allowDiscount) notes.push("No discount is allowed on this date.");

  const listTotalRupees = lineItems.reduce((sum, item) => sum + item.amountRupees, 0);
  return { ok: true, quote: { lineItems, listTotalRupees, discountAllowed: override.allowDiscount, notes } };
}

/** The parts of the payment settings that decide how much a guest pays to hold a booking. */
export interface AdvancePolicy {
  roomAdvancePercent: number;
  eventAdvanceKind: "percent" | "fixed_token";
  eventAdvancePercent: number;
  eventTokenAmountRupees: number;
}

/** The advance or token the guest pays to hold a booking. Never more than the total. */
export function computeAdvanceAmount(bookingKind: "room_stay" | "event", agreedTotalRupees: number, payments: AdvancePolicy): number {
  const percentOfTotal = (percent: number) => Math.min(agreedTotalRupees, Math.ceil((agreedTotalRupees * percent) / 100));
  if (bookingKind === "room_stay") return percentOfTotal(payments.roomAdvancePercent);
  if (payments.eventAdvanceKind === "percent") return percentOfTotal(payments.eventAdvancePercent);
  return Math.min(agreedTotalRupees, payments.eventTokenAmountRupees);
}

/** One line describing the advance rules, for the bot's instructions. */
export function describeAdvancePolicy(payments: AdvancePolicy): string {
  const eventPart =
    payments.eventAdvanceKind === "percent"
      ? `Events need a ${payments.eventAdvancePercent}% advance of the event total to block the date.`
      : `Events need a token of ₹${payments.eventTokenAmountRupees.toLocaleString("en-IN")} to block the date.`;
  return `Room stays need a ${payments.roomAdvancePercent}% advance. ${eventPart}`;
}
