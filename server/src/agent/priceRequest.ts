import type { Quote } from "../domain/bookings.js";
import { describeEventSlot } from "../domain/catalog.js";
import { daysBetween, formatDateForGuests } from "../domain/dates.js";
import { formatRupees } from "../domain/money.js";

/**
 * Spots a guest asking for a lower price, so the booking system decides the counter offer before the AI
 * writes anything. A false match hands out a discount nobody asked for, so the patterns are narrow on purpose.
 * Anything this misses still reaches the AI, which has the negotiation tool.
 */
export interface PriceRequest {
  /** The total the guest named, or null when they only asked for less. */
  requestedTotalRupees: number | null;
}

const DISCOUNT_WORDS =
  /\b(kam|kum|discount|mehe?nga|mahe?nga|expensive|costly|reduce|negotiable|lowest|best\s+(?:price|rate)|final\s+(?:price|rate)|last\s+(?:price|rate))\b/i;

/** "kam se kam" means "at least", not "make it cheaper". */
const NOT_A_DISCOUNT = /\bkam\s+se\s+kam\b/gi;

const AMOUNT = /(?:₹|\brs\.?|\binr)?\s*(\d{1,3}(?:,\d{2,3})+|\d+(?:\.\d+)?)\s*(k|thousand|hazaa?r|hajaa?r|lakhs?|lacs?)?\b/gi;

function multiplierFor(suffix: string | undefined): number {
  if (!suffix) return 1;
  const normalized = suffix.toLowerCase();
  if (normalized.startsWith("lakh") || normalized.startsWith("lac")) return 100_000;
  return 1_000;
}

export function detectPriceRequest(guestText: string, currentOfferRupees: number): PriceRequest | null {
  const text = guestText.replace(NOT_A_DISCOUNT, " ");

  // Only amounts between 30% and just under the current offer count as a price the guest is proposing.
  // That ignores dates, guest counts and times ("20 Dec", "2 adults", "11 baje") and anything at or above the offer.
  let requestedTotalRupees: number | null = null;
  for (const match of text.matchAll(AMOUNT)) {
    const amount = Math.round(Number(match[1]!.replace(/,/g, "")) * multiplierFor(match[2]));
    if (!Number.isFinite(amount)) continue;
    if (amount >= currentOfferRupees * 0.3 && amount < currentOfferRupees) requestedTotalRupees = amount;
  }

  if (requestedTotalRupees === null && !DISCOUNT_WORDS.test(text)) return null;
  return { requestedTotalRupees };
}

/** Fact lines start with this. Only code writes them: any the AI writes are removed. */
export const QUOTE_FACT_MARKER = "📋";

/** Removes lines the AI wrote in the fact-line format, so every 📋 line the guest sees comes from the database. */
export function removeImitatedFactLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(QUOTE_FACT_MARKER))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** One line of facts about a quote, written by code so the guest always sees the real dates and price. */
export function describeQuoteForGuest(
  quote: Quote,
  names: { roomTypeName?: string; eventSpaceName?: string; cateringPackageName?: string },
  options: { advanceRupees?: number } = {},
): string {
  const price = `*${formatRupees(quote.offeredTotalRupees)}*${
    quote.offeredTotalRupees < quote.listTotalRupees ? ` (was ${formatRupees(quote.listTotalRupees)})` : ""
  }${options.advanceRupees !== undefined ? ` · advance *${formatRupees(options.advanceRupees)}*` : ""}`;

  if (quote.quoteKind === "room_stay") {
    const nights = daysBetween(quote.checkInDate!, quote.checkOutDate!);
    const rooms = quote.roomsCount && quote.roomsCount > 1 ? ` × ${quote.roomsCount} rooms` : "";
    const children = quote.children ? `, ${quote.children} child${quote.children === 1 ? "" : "ren"}` : "";
    return `${QUOTE_FACT_MARKER} ${names.roomTypeName ?? "Room"}${rooms}, ${formatDateForGuests(quote.checkInDate!)} → ${formatDateForGuests(quote.checkOutDate!)} (${nights} night${nights === 1 ? "" : "s"}), ${quote.adults} adult${quote.adults === 1 ? "" : "s"}${children}: ${price}`;
  }

  return `${QUOTE_FACT_MARKER} ${names.eventSpaceName ?? "Venue"}, ${describeEventSlot(quote.eventSlot!)} on ${formatDateForGuests(quote.eventDate!)}, ${quote.guestCount} guests, ${names.cateringPackageName ?? "catering"}: ${price}`;
}
