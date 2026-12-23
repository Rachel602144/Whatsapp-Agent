import type { DatabaseExecutor } from "../db/database.js";
import { queryOneRow, queryOptionalRow } from "../db/database.js";
import type { CateringPackage, EventSlot, EventSpace, PriceOverride, RoomType } from "./catalog.js";
import { describeEventSlot } from "./catalog.js";
import { daysBetween, formatDateForGuests, formatInstantForGuests } from "./dates.js";
import { formatRupees } from "./money.js";
import type { NegotiationDecision, NegotiationPolicy } from "./negotiation.js";
import { computeFloorTotal, decideNegotiationStep } from "./negotiation.js";
import type { PriceLineItem, PricedQuote } from "./pricing.js";
import { computeAdvanceAmount, priceEvent, priceRoomStay, type AdvancePolicy } from "./pricing.js";

export type BookingKind = "room_stay" | "event";
export type BookingStatus = "held" | "payment_received" | "confirmed" | "cancelled" | "expired";

/** SQL condition for bookings that take up inventory at instant $now. */
const BLOCKING_CONDITION = `(b.status in ('payment_received', 'confirmed') or (b.status = 'held' and b.hold_expires_at > $NOW))`;

export interface Quote {
  id: number;
  contactId: number;
  quoteKind: BookingKind;
  roomTypeId: number | null;
  roomsCount: number | null;
  checkInDate: string | null;
  checkOutDate: string | null;
  adults: number | null;
  children: number | null;
  eventSpaceId: number | null;
  eventDate: string | null;
  eventSlot: EventSlot | null;
  guestCount: number | null;
  cateringPackageId: number | null;
  lineItems: PriceLineItem[];
  listTotalRupees: number;
  floorTotalRupees: number;
  offeredTotalRupees: number;
  discountAllowed: boolean;
  concessionsMade: number;
  createdAt: Date;
}

interface QuoteRow {
  id: number;
  contact_id: number;
  quote_kind: BookingKind;
  room_type_id: number | null;
  rooms_count: number | null;
  check_in_date: string | null;
  check_out_date: string | null;
  adults: number | null;
  children: number | null;
  event_space_id: number | null;
  event_date: string | null;
  event_slot: EventSlot | null;
  guest_count: number | null;
  catering_package_id: number | null;
  line_items: PriceLineItem[];
  list_total_rupees: number;
  floor_total_rupees: number;
  offered_total_rupees: number;
  discount_allowed: boolean;
  concessions_made: number;
  created_at: Date;
}

function mapQuoteRow(row: QuoteRow): Quote {
  return {
    id: row.id,
    contactId: row.contact_id,
    quoteKind: row.quote_kind,
    roomTypeId: row.room_type_id,
    roomsCount: row.rooms_count,
    checkInDate: row.check_in_date,
    checkOutDate: row.check_out_date,
    adults: row.adults,
    children: row.children,
    eventSpaceId: row.event_space_id,
    eventDate: row.event_date,
    eventSlot: row.event_slot,
    guestCount: row.guest_count,
    cateringPackageId: row.catering_package_id,
    lineItems: row.line_items,
    listTotalRupees: row.list_total_rupees,
    floorTotalRupees: row.floor_total_rupees,
    offeredTotalRupees: row.offered_total_rupees,
    discountAllowed: row.discount_allowed,
    concessionsMade: row.concessions_made,
    createdAt: row.created_at,
  };
}

export interface Booking {
  id: number;
  contactId: number | null;
  quoteId: number | null;
  bookingKind: BookingKind;
  source: "whatsapp_agent" | "staff" | "blocked";
  status: BookingStatus;
  guestName: string;
  roomTypeId: number | null;
  roomsCount: number | null;
  checkInDate: string | null;
  checkOutDate: string | null;
  adults: number | null;
  children: number | null;
  eventSpaceId: number | null;
  eventDate: string | null;
  eventSlot: EventSlot | null;
  guestCount: number | null;
  cateringPackageId: number | null;
  totalRupees: number;
  advanceRupees: number;
  perksPromised: string[];
  notes: string;
  holdExpiresAt: Date | null;
  createdAt: Date;
  confirmedAt: Date | null;
}

interface BookingRow {
  id: number;
  contact_id: number | null;
  quote_id: number | null;
  booking_kind: BookingKind;
  source: Booking["source"];
  status: BookingStatus;
  guest_name: string;
  room_type_id: number | null;
  rooms_count: number | null;
  check_in_date: string | null;
  check_out_date: string | null;
  adults: number | null;
  children: number | null;
  event_space_id: number | null;
  event_date: string | null;
  event_slot: EventSlot | null;
  guest_count: number | null;
  catering_package_id: number | null;
  total_rupees: number;
  advance_rupees: number;
  perks_promised: string[];
  notes: string;
  hold_expires_at: Date | null;
  created_at: Date;
  confirmed_at: Date | null;
}

export function mapBookingRow(row: BookingRow): Booking {
  return {
    id: row.id,
    contactId: row.contact_id,
    quoteId: row.quote_id,
    bookingKind: row.booking_kind,
    source: row.source,
    status: row.status,
    guestName: row.guest_name,
    roomTypeId: row.room_type_id,
    roomsCount: row.rooms_count,
    checkInDate: row.check_in_date,
    checkOutDate: row.check_out_date,
    adults: row.adults,
    children: row.children,
    eventSpaceId: row.event_space_id,
    eventDate: row.event_date,
    eventSlot: row.event_slot,
    guestCount: row.guest_count,
    cateringPackageId: row.catering_package_id,
    totalRupees: row.total_rupees,
    advanceRupees: row.advance_rupees,
    perksPromised: row.perks_promised,
    notes: row.notes,
    holdExpiresAt: row.hold_expires_at,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
  };
}

// ---------------------------------------------------------------- availability

export interface RoomAvailability {
  roomTypeId: number;
  availableRooms: number;
}

/** Rooms free on every night of the stay. `excludeBookingId` ignores one booking (for re-checks). */
export async function getRoomAvailability(
  database: DatabaseExecutor,
  checkInDate: string,
  checkOutDate: string,
  now: Date,
  excludeBookingId: number | null = null,
): Promise<RoomAvailability[]> {
  const result = await database.query<{ room_type_id: number; available_rooms: number }>(
    `with nights as (
       select ($1::date + night_offset)::date as night
       from generate_series(0, ($2::date - $1::date) - 1) as night_offset
     ),
     booked_per_night as (
       select b.room_type_id, n.night, sum(b.rooms_count)::integer as booked_rooms
       from nights n
       join bookings b on b.booking_kind = 'room_stay'
         and b.check_in_date <= n.night and b.check_out_date > n.night
         and ${BLOCKING_CONDITION.replaceAll("$NOW", "$3")}
         and ($4::integer is null or b.id <> $4)
       group by b.room_type_id, n.night
     )
     select rt.id as room_type_id,
            greatest(rt.total_rooms - coalesce(
              (select max(bpn.booked_rooms) from booked_per_night bpn where bpn.room_type_id = rt.id), 0), 0)::integer
              as available_rooms
     from room_types rt
     where rt.is_active
     order by rt.sort_order, rt.id`,
    [checkInDate, checkOutDate, now, excludeBookingId],
  );
  return result.rows.map((row) => ({ roomTypeId: row.room_type_id, availableRooms: row.available_rooms }));
}

export interface EventSpaceAvailability {
  eventSpaceId: number;
  bookedSlots: EventSlot[];
  availableSlots: EventSlot[];
}

export function computeAvailableSlots(bookedSlots: readonly EventSlot[]): EventSlot[] {
  const booked = new Set(bookedSlots);
  if (booked.has("full_day")) return [];
  const available: EventSlot[] = [];
  if (booked.size === 0) available.push("full_day");
  if (!booked.has("morning")) available.push("morning");
  if (!booked.has("evening")) available.push("evening");
  return available;
}

export async function getEventSpaceAvailability(
  database: DatabaseExecutor,
  eventDate: string,
  now: Date,
  excludeBookingId: number | null = null,
): Promise<EventSpaceAvailability[]> {
  const result = await database.query<{ event_space_id: number; booked_slots: EventSlot[] }>(
    `select es.id as event_space_id,
            coalesce(array_agg(b.event_slot) filter (where b.id is not null), '{}')::text[] as booked_slots
     from event_spaces es
     left join bookings b on b.event_space_id = es.id and b.booking_kind = 'event' and b.event_date = $1
       and ${BLOCKING_CONDITION.replaceAll("$NOW", "$2")}
       and ($3::integer is null or b.id <> $3)
     where es.is_active
     group by es.id, es.sort_order
     order by es.sort_order, es.id`,
    [eventDate, now, excludeBookingId],
  );
  return result.rows.map((row) => ({
    eventSpaceId: row.event_space_id,
    bookedSlots: row.booked_slots,
    availableSlots: computeAvailableSlots(row.booked_slots),
  }));
}

// ---------------------------------------------------------------- quotes

async function insertQuote(
  database: DatabaseExecutor,
  base: Omit<Quote, "id" | "createdAt" | "lineItems" | "listTotalRupees" | "floorTotalRupees" | "offeredTotalRupees" | "discountAllowed" | "concessionsMade">,
  priced: PricedQuote,
  policy: NegotiationPolicy,
): Promise<Quote> {
  const floor = computeFloorTotal(priced.listTotalRupees, policy, priced.discountAllowed);
  const row = await queryOneRow<QuoteRow>(
    database,
    `insert into quotes (contact_id, quote_kind, room_type_id, rooms_count, check_in_date, check_out_date, adults, children,
                         event_space_id, event_date, event_slot, guest_count, catering_package_id,
                         line_items, list_total_rupees, floor_total_rupees, offered_total_rupees, discount_allowed)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $15, $17)
     returning *`,
    [
      base.contactId,
      base.quoteKind,
      base.roomTypeId,
      base.roomsCount,
      base.checkInDate,
      base.checkOutDate,
      base.adults,
      base.children,
      base.eventSpaceId,
      base.eventDate,
      base.eventSlot,
      base.guestCount,
      base.cateringPackageId,
      JSON.stringify(priced.lineItems),
      priced.listTotalRupees,
      floor,
      priced.discountAllowed,
    ],
  );
  return mapQuoteRow(row);
}

export type QuoteCreationResult = { ok: true; quote: Quote; notes: string[] } | { ok: false; reason: string };

export async function createRoomStayQuote(
  database: DatabaseExecutor,
  input: {
    contactId: number;
    roomType: RoomType;
    checkInDate: string;
    checkOutDate: string;
    roomsCount: number;
    adults: number;
    chargeableChildren: number;
    weekendNights: readonly number[];
    overrides: readonly PriceOverride[];
    negotiationPolicy: NegotiationPolicy;
  },
): Promise<QuoteCreationResult> {
  const priced = priceRoomStay({
    roomType: input.roomType,
    checkInDate: input.checkInDate,
    checkOutDate: input.checkOutDate,
    roomsCount: input.roomsCount,
    adults: input.adults,
    chargeableChildren: input.chargeableChildren,
    weekendNights: input.weekendNights,
    overrides: input.overrides,
  });
  if (!priced.ok) return priced;
  const quote = await insertQuote(
    database,
    {
      contactId: input.contactId,
      quoteKind: "room_stay",
      roomTypeId: input.roomType.id,
      roomsCount: input.roomsCount,
      checkInDate: input.checkInDate,
      checkOutDate: input.checkOutDate,
      adults: input.adults,
      children: input.chargeableChildren,
      eventSpaceId: null,
      eventDate: null,
      eventSlot: null,
      guestCount: null,
      cateringPackageId: null,
    },
    priced.quote,
    input.negotiationPolicy,
  );
  return { ok: true, quote, notes: priced.quote.notes };
}

export async function createEventQuote(
  database: DatabaseExecutor,
  input: {
    contactId: number;
    space: EventSpace;
    slot: EventSlot;
    eventDate: string;
    guestCount: number;
    cateringPackage: CateringPackage;
    overrides: readonly PriceOverride[];
    negotiationPolicy: NegotiationPolicy;
  },
): Promise<QuoteCreationResult> {
  const priced = priceEvent({
    space: input.space,
    slot: input.slot,
    eventDate: input.eventDate,
    guestCount: input.guestCount,
    cateringPackage: input.cateringPackage,
    overrides: input.overrides,
  });
  if (!priced.ok) return priced;
  const quote = await insertQuote(
    database,
    {
      contactId: input.contactId,
      quoteKind: "event",
      roomTypeId: null,
      roomsCount: null,
      checkInDate: null,
      checkOutDate: null,
      adults: null,
      children: null,
      eventSpaceId: input.space.id,
      eventDate: input.eventDate,
      eventSlot: input.slot,
      guestCount: input.guestCount,
      cateringPackageId: input.cateringPackage.id,
    },
    priced.quote,
    input.negotiationPolicy,
  );
  return { ok: true, quote, notes: priced.quote.notes };
}

export async function findQuoteForContact(database: DatabaseExecutor, quoteId: number, contactId: number): Promise<Quote | null> {
  const row = await queryOptionalRow<QuoteRow>(database, "select * from quotes where id = $1 and contact_id = $2", [quoteId, contactId]);
  return row ? mapQuoteRow(row) : null;
}

export async function listRecentQuotesForContact(database: DatabaseExecutor, contactId: number, limit: number): Promise<Quote[]> {
  const result = await database.query<QuoteRow>("select * from quotes where contact_id = $1 order by created_at desc, id desc limit $2", [
    contactId,
    limit,
  ]);
  return result.rows.map(mapQuoteRow);
}

/**
 * Runs one negotiation step on a quote and saves the new offer.
 * Call it inside a transaction: the row lock stops two steps from racing.
 */
export async function applyNegotiationStep(
  transaction: DatabaseExecutor,
  quoteId: number,
  contactId: number,
  policy: NegotiationPolicy,
  guestRequestedTotalRupees: number | undefined,
): Promise<{ quote: Quote; decision: NegotiationDecision } | null> {
  const database = transaction;
  const row = await queryOptionalRow<QuoteRow>(database, "select * from quotes where id = $1 and contact_id = $2 for update", [quoteId, contactId]);
  if (!row) return null;
  const quote = mapQuoteRow(row);
  const decision = decideNegotiationStep(
    {
      listTotalRupees: quote.listTotalRupees,
      floorTotalRupees: quote.floorTotalRupees,
      offeredTotalRupees: quote.offeredTotalRupees,
      concessionsMade: quote.concessionsMade,
      discountAllowed: quote.discountAllowed,
    },
    policy,
    guestRequestedTotalRupees,
  );
  const updated = await queryOneRow<QuoteRow>(
    database,
    `update quotes set offered_total_rupees = $2, concessions_made = concessions_made + $3 where id = $1 returning *`,
    [quoteId, decision.newOfferedTotalRupees, decision.isConcession ? 1 : 0],
  );
  return { quote: mapQuoteRow(updated), decision };
}

/** Call when a reply goes out: the prices in it are now what the guest has been offered. */
export async function markOffersAsSent(database: DatabaseExecutor, contactId: number): Promise<void> {
  await database.query("update quotes set sent_offer_rupees = offered_total_rupees, sent_concessions = concessions_made where contact_id = $1", [contactId]);
}

/**
 * Takes back discounts the guest never saw, because the draft was discarded or replaced, or the turn failed and is retried.
 * Without this, every rewrite of a reply to "any discount?" would lower the price again.
 */
export async function undoUnsentOffers(database: DatabaseExecutor, contactId: number): Promise<void> {
  await database.query(
    `update quotes set offered_total_rupees = coalesce(sent_offer_rupees, list_total_rupees), concessions_made = sent_concessions
     where contact_id = $1
       and not exists (
         select 1 from bookings where bookings.quote_id = quotes.id and bookings.status in ('held', 'payment_received', 'confirmed')
       )`,
    [contactId],
  );
}

// ---------------------------------------------------------------- bookings

export async function findBooking(database: DatabaseExecutor, bookingId: number): Promise<Booking | null> {
  const row = await queryOptionalRow<BookingRow>(database, "select * from bookings where id = $1", [bookingId]);
  return row ? mapBookingRow(row) : null;
}

export async function lockBooking(database: DatabaseExecutor, bookingId: number): Promise<Booking | null> {
  const row = await queryOptionalRow<BookingRow>(database, "select * from bookings where id = $1 for update", [bookingId]);
  return row ? mapBookingRow(row) : null;
}

export async function listBookingsForContact(database: DatabaseExecutor, contactId: number): Promise<Booking[]> {
  const result = await database.query<BookingRow>("select * from bookings where contact_id = $1 order by created_at desc, id desc limit 10", [
    contactId,
  ]);
  return result.rows.map(mapBookingRow);
}

export type HoldResult =
  | { ok: true; booking: Booking; alreadyExisted: boolean }
  | { ok: false; reason: string };

/**
 * Turns an agreed quote into a held booking. Must run inside a transaction. It locks the room type
 * or event space row first, so two guests can't both get the last room.
 */
export async function createBookingHoldFromQuote(
  transaction: DatabaseExecutor,
  input: {
    quoteId: number;
    contactId: number;
    guestName: string;
    perksPromised: string[];
    holdMinutes: number;
    paymentsPolicy: AdvancePolicy;
    now: Date;
  },
): Promise<HoldResult> {
  const quoteRow = await queryOptionalRow<QuoteRow>(transaction, "select * from quotes where id = $1 and contact_id = $2 for update", [
    input.quoteId,
    input.contactId,
  ]);
  if (!quoteRow) return { ok: false, reason: "Quote not found for this guest. Create a quote first." };
  const quote = mapQuoteRow(quoteRow);

  const existing = await queryOptionalRow<BookingRow>(
    transaction,
    "select * from bookings where quote_id = $1 and status in ('held', 'payment_received', 'confirmed') order by id desc limit 1",
    [quote.id],
  );
  if (existing) {
    const stillHeld = existing.status !== "held" || (existing.hold_expires_at !== null && existing.hold_expires_at > input.now);
    if (stillHeld) return { ok: true, booking: mapBookingRow(existing), alreadyExisted: true };
  }

  if (quote.quoteKind === "room_stay") {
    await transaction.query("select id from room_types where id = $1 for update", [quote.roomTypeId]);
    const availability = await getRoomAvailability(transaction, quote.checkInDate!, quote.checkOutDate!, input.now);
    const free = availability.find((entry) => entry.roomTypeId === quote.roomTypeId)?.availableRooms ?? 0;
    if (free < (quote.roomsCount ?? 1)) {
      return { ok: false, reason: `Only ${free} room(s) of this type are free for those dates now. Offer other dates or room types.` };
    }
  } else {
    await transaction.query("select id from event_spaces where id = $1 for update", [quote.eventSpaceId]);
    const availability = await getEventSpaceAvailability(transaction, quote.eventDate!, input.now);
    const spaceAvailability = availability.find((entry) => entry.eventSpaceId === quote.eventSpaceId);
    if (!spaceAvailability?.availableSlots.includes(quote.eventSlot!)) {
      return { ok: false, reason: "That date and slot was just taken. Offer another slot, space or date." };
    }
  }

  const advance = computeAdvanceAmount(quote.quoteKind, quote.offeredTotalRupees, input.paymentsPolicy);
  const holdExpiresAt = new Date(input.now.getTime() + input.holdMinutes * 60_000);
  const bookingRow = await queryOneRow<BookingRow>(
    transaction,
    `insert into bookings (contact_id, quote_id, booking_kind, source, status, guest_name,
                           room_type_id, rooms_count, check_in_date, check_out_date, adults, children,
                           event_space_id, event_date, event_slot, guest_count, catering_package_id,
                           total_rupees, advance_rupees, perks_promised, hold_expires_at)
     values ($1, $2, $3, 'whatsapp_agent', 'held', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     returning *`,
    [
      input.contactId,
      quote.id,
      quote.quoteKind,
      input.guestName.trim().slice(0, 120),
      quote.roomTypeId,
      quote.roomsCount,
      quote.checkInDate,
      quote.checkOutDate,
      quote.adults,
      quote.children,
      quote.eventSpaceId,
      quote.eventDate,
      quote.eventSlot,
      quote.guestCount,
      quote.cateringPackageId,
      quote.offeredTotalRupees,
      advance,
      input.perksPromised,
      holdExpiresAt,
    ],
  );
  return { ok: true, booking: mapBookingRow(bookingRow), alreadyExisted: false };
}

/** Is there still room for this booking if it no longer counted itself? Used when a payment arrives after a hold lapsed. */
export async function isInventoryStillFreeForBooking(transaction: DatabaseExecutor, booking: Booking, now: Date): Promise<boolean> {
  if (booking.bookingKind === "room_stay") {
    await transaction.query("select id from room_types where id = $1 for update", [booking.roomTypeId]);
    const availability = await getRoomAvailability(transaction, booking.checkInDate!, booking.checkOutDate!, now, booking.id);
    const free = availability.find((entry) => entry.roomTypeId === booking.roomTypeId)?.availableRooms ?? 0;
    return free >= (booking.roomsCount ?? 1);
  }
  await transaction.query("select id from event_spaces where id = $1 for update", [booking.eventSpaceId]);
  const availability = await getEventSpaceAvailability(transaction, booking.eventDate!, now, booking.id);
  return availability.find((entry) => entry.eventSpaceId === booking.eventSpaceId)?.availableSlots.includes(booking.eventSlot!) ?? false;
}

export async function updateBookingStatus(
  database: DatabaseExecutor,
  bookingId: number,
  status: BookingStatus,
  now: Date,
): Promise<Booking> {
  const row = await queryOneRow<BookingRow>(
    database,
    `update bookings set status = $2,
       confirmed_at = case when $2 = 'confirmed' and confirmed_at is null then $3 else confirmed_at end
     where id = $1 returning *`,
    [bookingId, status, now],
  );
  return mapBookingRow(row);
}

export interface ManualBookingInput {
  bookingKind: BookingKind;
  source: "staff" | "blocked";
  guestName: string;
  roomTypeId: number | null;
  roomsCount: number | null;
  checkInDate: string | null;
  checkOutDate: string | null;
  eventSpaceId: number | null;
  eventDate: string | null;
  eventSlot: EventSlot | null;
  guestCount: number | null;
  totalRupees: number;
  notes: string;
}

/** Staff bookings and blocks (walk-ins, bookings from other sites, maintenance). They take up inventory straight away. */
export async function createManualBooking(transaction: DatabaseExecutor, input: ManualBookingInput, now: Date): Promise<Booking> {
  const row = await queryOneRow<BookingRow>(
    transaction,
    `insert into bookings (booking_kind, source, status, guest_name, room_type_id, rooms_count, check_in_date, check_out_date,
                           event_space_id, event_date, event_slot, guest_count, total_rupees, notes, confirmed_at)
     values ($1, $2, 'confirmed', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     returning *`,
    [
      input.bookingKind,
      input.source,
      input.guestName,
      input.roomTypeId,
      input.roomsCount,
      input.checkInDate,
      input.checkOutDate,
      input.eventSpaceId,
      input.eventDate,
      input.eventSlot,
      input.guestCount,
      input.totalRupees,
      input.notes,
      now,
    ],
  );
  return mapBookingRow(row);
}

// ---------------------------------------------------------------- descriptions

export function describeQuoteForAgent(quote: Quote, names: { roomTypeName?: string; eventSpaceName?: string; cateringPackageName?: string }): string {
  if (quote.quoteKind === "room_stay") {
    const nights = daysBetween(quote.checkInDate!, quote.checkOutDate!);
    return `Quote #${quote.id} (room stay): ${names.roomTypeName ?? "room"} × ${quote.roomsCount}, ${formatDateForGuests(quote.checkInDate!)} to ${formatDateForGuests(quote.checkOutDate!)} (${nights} night${nights === 1 ? "" : "s"}), ${quote.adults} adult(s), ${quote.children} child(ren). List ${formatRupees(quote.listTotalRupees)}, current offer ${formatRupees(quote.offeredTotalRupees)}.`;
  }
  return `Quote #${quote.id} (event): ${names.eventSpaceName ?? "venue"}, ${describeEventSlot(quote.eventSlot!)} on ${formatDateForGuests(quote.eventDate!)}, ${quote.guestCount} guests, ${names.cateringPackageName ?? "catering"}. List ${formatRupees(quote.listTotalRupees)}, current offer ${formatRupees(quote.offeredTotalRupees)}.`;
}

export function describeBookingForAgent(booking: Booking, names: { roomTypeName?: string; eventSpaceName?: string }): string {
  const what =
    booking.bookingKind === "room_stay"
      ? `${names.roomTypeName ?? "room"} × ${booking.roomsCount}, ${formatDateForGuests(booking.checkInDate!)} to ${formatDateForGuests(booking.checkOutDate!)}`
      : `${names.eventSpaceName ?? "venue"}, ${describeEventSlot(booking.eventSlot!)} on ${formatDateForGuests(booking.eventDate!)}`;
  const statusText: Record<BookingStatus, string> = {
    held: `HELD until ${booking.holdExpiresAt ? formatInstantForGuests(booking.holdExpiresAt) : "?"}, waiting for the ${formatRupees(booking.advanceRupees)} advance`,
    payment_received:
      booking.bookingKind === "event"
        ? `token of ${formatRupees(booking.advanceRupees)} RECEIVED. Date blocked, the team still has to confirm`
        : `advance RECEIVED, the team is checking availability`,
    confirmed: `CONFIRMED (advance ${formatRupees(booking.advanceRupees)} paid)`,
    cancelled: "CANCELLED",
    expired: "hold EXPIRED without payment",
  };
  return `Booking #${booking.id} for ${booking.guestName}: ${what}, total ${formatRupees(booking.totalRupees)}. Status: ${statusText[booking.status]}.${booking.perksPromised.length > 0 ? ` Perks promised: ${booking.perksPromised.join(", ")}.` : ""}`;
}
