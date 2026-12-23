import { z } from "zod";
import type { AppContext } from "../appContext.js";
import {
  applyNegotiationStep,
  createBookingHoldFromQuote,
  createEventQuote,
  createRoomStayQuote,
  findQuoteForContact,
  getEventSpaceAvailability,
  getRoomAvailability,
} from "../domain/bookings.js";
import type { Catalog } from "../domain/catalog.js";
import { describeEventSlot } from "../domain/catalog.js";
import type { Contact } from "../domain/contacts.js";
import { advanceLeadStage, describeContactForStaff, openHandoff, setDisplayName } from "../domain/contacts.js";
import {
  daysBetween,
  formatDateForGuests,
  formatInstantForGuests,
  isValidDateString,
  minutesSinceResortMidnight,
  parseResortLocalDateTime,
  todayInResortTimeZone,
} from "../domain/dates.js";
import { formatRupees } from "../domain/money.js";
import type { NegotiationOutcome, NegotiationPolicy } from "../domain/negotiation.js";
import { computeAdvanceAmount, findApplicableOverrides, MAXIMUM_NIGHTS_PER_STAY, priceRoomStay } from "../domain/pricing.js";
import type { ResortSettings } from "../domain/settings.js";
import { createSiteVisit } from "../domain/siteVisits.js";
import { raiseTeamAlert } from "../domain/teamAlerts.js";
import { enqueueJob } from "../jobs/jobQueue.js";
import { createPaymentRequestForBooking, scheduleHoldExpiry } from "../payments/paymentService.js";
import type { OutboundMessageBody } from "../whatsapp/outboundMessages.js";
import { buildImageMessage, buildLocationMessage } from "../whatsapp/outboundMessages.js";
import type { SideEffectToolName } from "./toolDefinitions.js";
import { isSideEffectTool } from "./toolDefinitions.js";

export interface QueuedGuestMessage {
  body: OutboundMessageBody;
  metadata: Record<string, unknown>;
}

export interface PendingAction {
  toolName: SideEffectToolName;
  input: unknown;
}

export interface ToolExecutionContext {
  app: AppContext;
  settings: ResortSettings;
  catalog: Catalog;
  contact: Contact;
  /** "queue_for_approval" in suggestive mode: actions the guest would see wait for staff approval. */
  executionMode: "execute" | "queue_for_approval";
  queuedGuestMessages: QueuedGuestMessage[];
  pendingActions: PendingAction[];
  /** Quotes created or re-priced during this reply. Their facts are added to the reply by code, not by the AI. */
  quotesTouched?: number[];
  /** Quotes this reply holds for booking (now or after staff approval). Their fact line also shows the advance. */
  quotesBeingBooked?: number[];
  /**
   * Negotiation results already decided for this reply, by quote. A second call for the same quote returns
   * the same answer, so one guest message can never trigger two concessions.
   */
  negotiationResultsByQuoteId?: Map<number, ToolResult>;
}

export interface ToolResult {
  content: string;
  isError: boolean;
}

class ToolInputError extends Error {}

function success(result: Record<string, unknown>): ToolResult {
  return { content: JSON.stringify(result), isError: false };
}

function failure(message: string): ToolResult {
  return { content: JSON.stringify({ error: message }), isError: true };
}

function negotiationPolicy(settings: ResortSettings): NegotiationPolicy {
  return {
    maxDiscountPercent: settings.negotiation.maxDiscountPercent,
    firstCounterShareOfDiscount: settings.negotiation.firstCounterShareOfDiscount,
    roundToRupees: settings.negotiation.roundToRupees,
  };
}

function requireFutureDate(label: string, value: string, today: string): void {
  if (!isValidDateString(value)) throw new ToolInputError(`${label} "${value}" is not a valid YYYY-MM-DD date.`);
  if (value < today) throw new ToolInputError(`${label} ${value} is in the past. Today is ${today}. Confirm the date with the guest.`);
}

function validateStayDates(checkInDate: string, checkOutDate: string, today: string): number {
  requireFutureDate("Check-in", checkInDate, today);
  if (!isValidDateString(checkOutDate)) throw new ToolInputError(`Check-out "${checkOutDate}" is not a valid date.`);
  const nights = daysBetween(checkInDate, checkOutDate);
  if (nights < 1) throw new ToolInputError("Check-out must be at least one day after check-in.");
  if (nights > MAXIMUM_NIGHTS_PER_STAY) throw new ToolInputError(`Stays over ${MAXIMUM_NIGHTS_PER_STAY} nights need the team. Hand off.`);
  return nights;
}

function minutesSinceMidnight(time: string): number {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  return hours * 60 + minutes;
}

const negotiationGuidance: Record<NegotiationOutcome, (offer: string) => string> = {
  accepted_guest_price: (offer) => `The guest's price ${offer} is accepted. Confirm it warmly and move to booking (ask their name if you don't know it).`,
  counter_offer: (offer) => `Offer ${offer} as a special price for them. Do not go lower in this reply, and do not offer any perk or freebie yet.`,
  final_offer_reached: (offer) =>
    `${offer} is the best possible price. Hold firm politely. You may offer one perk from the list instead of more discount.`,
  no_discount_allowed: (offer) =>
    `No discount is possible for these dates (special pricing). The price stays ${offer}. Explain politely. You may offer one perk.`,
  guest_price_not_lower: (offer) => `The guest's number is not below the current offer of ${offer}. Just confirm ${offer}.`,
};

// ------------------------------------------------------------------ input schemas

const roomAvailabilitySchema = z.object({
  check_in_date: z.string(),
  check_out_date: z.string(),
  adults: z.number().int().min(1).max(200),
  chargeable_children: z.number().int().min(0).max(100),
});
const roomQuoteSchema = roomAvailabilitySchema.extend({
  room_type_id: z.number().int(),
  rooms_count: z.number().int().min(1).max(100),
});
const eventAvailabilitySchema = z.object({ event_date: z.string() });
const eventQuoteSchema = z.object({
  event_space_id: z.number().int(),
  event_date: z.string(),
  event_slot: z.enum(["full_day", "morning", "evening"]),
  guest_count: z.number().int().min(1).max(10000),
  catering_package_id: z.number().int(),
});
const negotiationSchema = z.object({
  quote_id: z.number().int(),
  guest_requested_total_rupees: z.number().int().min(1).optional(),
});
const bookingHoldSchema = z.object({
  quote_id: z.number().int(),
  guest_name: z.string().trim().min(2).max(120),
  perks_promised: z.array(z.string()).max(5),
});
const visitSchema = z.object({
  visit_type: z.enum(["site_visit", "phone_call"]),
  date_time: z.string(),
  notes: z.string().max(500),
});
const photosSchema = z.object({ subject: z.enum(["room_type", "event_space"]), id: z.number().int() });
const guestNameSchema = z.object({ name: z.string().trim().min(2).max(80) });
const handoffSchema = z.object({ reason: z.string().trim().min(3).max(500), pause_bot: z.boolean() });

// ------------------------------------------------------------------ tools

async function checkRoomAvailability(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = roomAvailabilitySchema.parse(rawInput);
  const now = context.app.clock();
  const nights = validateStayDates(input.check_in_date, input.check_out_date, todayInResortTimeZone(now));
  const availability = await getRoomAvailability(context.app.database, input.check_in_date, input.check_out_date, now);

  const options = context.catalog.roomTypes.map((roomType) => {
    const availableRooms = availability.find((entry) => entry.roomTypeId === roomType.id)?.availableRooms ?? 0;
    const roomsForAdults = Math.ceil(input.adults / roomType.maxAdults);
    const roomsForChildren =
      input.chargeable_children === 0 ? 0 : roomType.maxChildren === 0 ? Number.POSITIVE_INFINITY : Math.ceil(input.chargeable_children / roomType.maxChildren);
    const roomsNeeded = Math.max(1, roomsForAdults, roomsForChildren);
    if (!Number.isFinite(roomsNeeded)) {
      return { room_type_id: roomType.id, name: roomType.name, available_rooms: availableRooms, fits_party: false, note: "Does not take chargeable children." };
    }
    const fitsParty = roomsNeeded <= availableRooms;
    let estimatedTotalRupees: number | null = null;
    let notes: string[] = [];
    if (fitsParty) {
      const priced = priceRoomStay({
        roomType,
        checkInDate: input.check_in_date,
        checkOutDate: input.check_out_date,
        roomsCount: roomsNeeded,
        adults: input.adults,
        chargeableChildren: input.chargeable_children,
        weekendNights: context.settings.pricing.weekendNights,
        overrides: context.catalog.priceOverrides,
      });
      if (priced.ok) {
        estimatedTotalRupees = priced.quote.listTotalRupees;
        notes = priced.quote.notes;
      }
    }
    return {
      room_type_id: roomType.id,
      name: roomType.name,
      available_rooms: availableRooms,
      rooms_needed_for_party: roomsNeeded,
      fits_party: fitsParty,
      estimated_total_rupees: estimatedTotalRupees,
      notes,
    };
  });

  return success({
    stay: `${formatDateForGuests(input.check_in_date)} to ${formatDateForGuests(input.check_out_date)}, ${nights} night(s)`,
    room_options: options,
    next_step: "Recommend a fitting option and call create_room_quote before stating an exact price.",
  });
}

async function createRoomQuoteTool(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = roomQuoteSchema.parse(rawInput);
  const now = context.app.clock();
  validateStayDates(input.check_in_date, input.check_out_date, todayInResortTimeZone(now));
  const roomType = context.catalog.roomTypes.find((candidate) => candidate.id === input.room_type_id);
  if (!roomType) return failure(`Room type ${input.room_type_id} does not exist. Use an id from check_room_availability.`);

  const availability = await getRoomAvailability(context.app.database, input.check_in_date, input.check_out_date, now);
  const free = availability.find((entry) => entry.roomTypeId === roomType.id)?.availableRooms ?? 0;
  if (free < input.rooms_count) return failure(`Only ${free} ${roomType.name} room(s) are free for those dates.`);

  const created = await createRoomStayQuote(context.app.database, {
    contactId: context.contact.id,
    roomType,
    checkInDate: input.check_in_date,
    checkOutDate: input.check_out_date,
    roomsCount: input.rooms_count,
    adults: input.adults,
    chargeableChildren: input.chargeable_children,
    weekendNights: context.settings.pricing.weekendNights,
    overrides: context.catalog.priceOverrides,
    negotiationPolicy: negotiationPolicy(context.settings),
  });
  if (!created.ok) return failure(created.reason);
  context.quotesTouched?.push(created.quote.id);
  await advanceLeadStage(context.app.database, context.contact.id, "quoted");
  const advance = computeAdvanceAmount("room_stay", created.quote.offeredTotalRupees, context.settings.payments);
  return success({
    quote_id: created.quote.id,
    total_rupees: created.quote.listTotalRupees,
    total_formatted: formatRupees(created.quote.listTotalRupees),
    breakdown: created.quote.lineItems.map((item) => `${item.label}: ${formatRupees(item.amountRupees)}`),
    notes: created.notes,
    taxes: context.settings.pricing.taxNote,
    advance_to_confirm_rupees: advance,
  });
}

async function checkEventDateAvailability(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = eventAvailabilitySchema.parse(rawInput);
  const now = context.app.clock();
  requireFutureDate("Event date", input.event_date, todayInResortTimeZone(now));
  const availability = await getEventSpaceAvailability(context.app.database, input.event_date, now);
  const specialPricing = findApplicableOverrides(context.catalog.priceOverrides, input.event_date, "event_spaces").map((override) => override.label);
  return success({
    date: formatDateForGuests(input.event_date),
    spaces: context.catalog.eventSpaces.map((space) => ({
      event_space_id: space.id,
      name: space.name,
      seating_capacity: space.seatingCapacity,
      max_guests: space.floatingCapacity,
      available_slots: availability.find((entry) => entry.eventSpaceId === space.id)?.availableSlots ?? [],
    })),
    catering_packages: context.catalog.cateringPackages.map((pack) => ({
      catering_package_id: pack.id,
      name: pack.name,
      minimum_guests: pack.minimumGuests,
    })),
    special_pricing_on_this_date: specialPricing,
  });
}

async function createEventQuoteTool(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = eventQuoteSchema.parse(rawInput);
  const now = context.app.clock();
  requireFutureDate("Event date", input.event_date, todayInResortTimeZone(now));
  const space = context.catalog.eventSpaces.find((candidate) => candidate.id === input.event_space_id);
  if (!space) return failure(`Event space ${input.event_space_id} does not exist.`);
  const cateringPackage = context.catalog.cateringPackages.find((candidate) => candidate.id === input.catering_package_id);
  if (!cateringPackage) return failure(`Catering package ${input.catering_package_id} does not exist.`);

  const availability = await getEventSpaceAvailability(context.app.database, input.event_date, now);
  const freeSlots = availability.find((entry) => entry.eventSpaceId === space.id)?.availableSlots ?? [];
  if (!freeSlots.includes(input.event_slot)) {
    return failure(
      `${space.name} is not free for the ${describeEventSlot(input.event_slot)} on ${formatDateForGuests(input.event_date)}. Free slots: ${freeSlots.length > 0 ? freeSlots.join(", ") : "none"}.`,
    );
  }

  const created = await createEventQuote(context.app.database, {
    contactId: context.contact.id,
    space,
    slot: input.event_slot,
    eventDate: input.event_date,
    guestCount: input.guest_count,
    cateringPackage,
    overrides: context.catalog.priceOverrides,
    negotiationPolicy: negotiationPolicy(context.settings),
  });
  if (!created.ok) return failure(created.reason);
  context.quotesTouched?.push(created.quote.id);
  await advanceLeadStage(context.app.database, context.contact.id, "quoted");
  return success({
    quote_id: created.quote.id,
    total_rupees: created.quote.listTotalRupees,
    total_formatted: formatRupees(created.quote.listTotalRupees),
    breakdown: created.quote.lineItems.map((item) => `${item.label}: ${formatRupees(item.amountRupees)}`),
    notes: created.notes,
    taxes: context.settings.pricing.taxNote,
    advance_to_block_date_rupees: computeAdvanceAmount("event", created.quote.offeredTotalRupees, context.settings.payments),
    reminder: "Decoration, DJ and extras are not included in this quote. The team quotes them separately.",
  });
}

async function respondToPriceNegotiation(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = negotiationSchema.parse(rawInput);
  const alreadyDecided = context.negotiationResultsByQuoteId?.get(input.quote_id);
  if (alreadyDecided) return alreadyDecided;

  const result = await context.app.database.withTransaction((transaction) =>
    applyNegotiationStep(transaction, input.quote_id, context.contact.id, negotiationPolicy(context.settings), input.guest_requested_total_rupees),
  );
  if (!result) return failure(`Quote ${input.quote_id} was not found for this guest.`);
  await advanceLeadStage(context.app.database, context.contact.id, "negotiating");
  const offer = formatRupees(result.decision.newOfferedTotalRupees);
  // Perks are what the bot gives instead of more discount, so they only come out once the price can't move.
  const perksAllowedNow = result.decision.outcome === "final_offer_reached" || result.decision.outcome === "no_discount_allowed";
  const perks = perksAllowedNow ? context.settings.negotiation.perksBotMayOffer : [];
  const toolResult = success({
    outcome: result.decision.outcome,
    offer_total_rupees: result.decision.newOfferedTotalRupees,
    offer_formatted: offer,
    original_total_rupees: result.quote.listTotalRupees,
    guidance: negotiationGuidance[result.decision.outcome](offer),
    perks_you_may_offer: perks,
    pay_today_perk: perksAllowedNow ? context.settings.negotiation.payTodayPerk || null : null,
  });
  context.negotiationResultsByQuoteId?.set(input.quote_id, toolResult);
  context.quotesTouched?.push(input.quote_id);
  return toolResult;
}

async function createBookingHoldAndRequestPayment(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = bookingHoldSchema.parse(rawInput);
  const allowedPerks = [...context.settings.negotiation.perksBotMayOffer, context.settings.negotiation.payTodayPerk].filter(Boolean);
  const unknownPerks = input.perks_promised.filter((perk) => !allowedPerks.includes(perk));
  if (unknownPerks.length > 0) {
    return failure(`These perks are not on the allowed list: ${unknownPerks.join(" | ")}. Allowed perks, copy exactly: ${allowedPerks.join(" | ")}`);
  }
  const quote = await findQuoteForContact(context.app.database, input.quote_id, context.contact.id);
  if (!quote) return failure(`Quote ${input.quote_id} was not found for this guest.`);

  const teamCollectsAdvance = context.settings.payments.mode === "off";
  const advance = computeAdvanceAmount(quote.quoteKind, quote.offeredTotalRupees, context.settings.payments);
  if (context.executionMode === "queue_for_approval") {
    context.pendingActions.push({ toolName: "create_booking_hold_and_request_payment", input });
    context.quotesTouched?.push(quote.id);
    context.quotesBeingBooked?.push(quote.id);
    return success({
      status: "queued_for_staff_approval",
      agreed_total_rupees: quote.offeredTotalRupees,
      advance_rupees: advance,
      note: teamCollectsAdvance
        ? "A staff member reviews your reply first. When they approve it, the hold is created and the team is told to collect the advance. Tell the guest the team will share the payment details shortly. Do not promise a payment request or link."
        : "A staff member reviews your reply first. When they approve it, the hold is created and the payment request is sent after your message. Write your reply as if you are sending the payment request now.",
    });
  }

  const now = context.app.clock();
  const hold = await context.app.database.withTransaction((transaction) =>
    createBookingHoldFromQuote(transaction, {
      quoteId: quote.id,
      contactId: context.contact.id,
      guestName: input.guest_name,
      perksPromised: input.perks_promised,
      holdMinutes: context.settings.payments.holdMinutes,
      paymentsPolicy: context.settings.payments,
      now,
    }),
  );
  if (!hold.ok) return failure(hold.reason);
  context.quotesTouched?.push(quote.id);
  context.quotesBeingBooked?.push(quote.id);
  if (!context.contact.displayName) await setDisplayName(context.app.database, context.contact.id, input.guest_name);

  if (hold.alreadyExisted) {
    return success({
      booking_id: hold.booking.id,
      status: hold.booking.status,
      note: teamCollectsAdvance
        ? "This quote is already booked or held, and the team was already told to collect the advance. Do not promise a payment request or link."
        : "This quote is already booked or held, and its payment request was already sent. Ask the guest to use that one. Do not promise a new link.",
    });
  }

  await scheduleHoldExpiry(context.app, hold.booking);
  const payment = await createPaymentRequestForBooking(context.app, context.settings, hold.booking, context.contact);
  context.queuedGuestMessages.push(...payment.messages);
  await advanceLeadStage(context.app.database, context.contact.id, "payment_pending");
  return success({
    booking_id: hold.booking.id,
    status: "held",
    total_rupees: hold.booking.totalRupees,
    advance_rupees: hold.booking.advanceRupees,
    held_until: hold.booking.holdExpiresAt ? formatInstantForGuests(hold.booking.holdExpiresAt) : null,
    payment: payment.summaryForAgent,
    after_payment:
      quote.quoteKind === "room_stay"
        ? "The booking confirms automatically when the advance is paid."
        : "The date is blocked when the token is paid, and the team then confirms the final details.",
  });
}

async function bookSiteVisitOrCall(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = visitSchema.parse(rawInput);
  const now = context.app.clock();
  const scheduledFor = parseResortLocalDateTime(input.date_time);
  if (!scheduledFor) return failure(`"${input.date_time}" is not a valid India-time date and time (YYYY-MM-DDTHH:mm).`);
  if (scheduledFor.getTime() < now.getTime() + 30 * 60_000) return failure("Pick a time at least 30 minutes from now.");
  if (scheduledFor.getTime() > now.getTime() + 90 * 24 * 60 * 60_000) return failure("Visits can be booked up to 90 days ahead.");
  const { start, end } = context.settings.automation.visitingHours;
  const clockMinutes = minutesSinceResortMidnight(scheduledFor);
  if (clockMinutes < minutesSinceMidnight(start) || clockMinutes > minutesSinceMidnight(end)) {
    return failure(`Visits and calls happen between ${start} and ${end} India time. Suggest a time in that window.`);
  }

  if (context.executionMode === "queue_for_approval") {
    context.pendingActions.push({ toolName: "book_site_visit_or_call", input });
    return success({ status: "queued_for_staff_approval", when: formatInstantForGuests(scheduledFor), note: "Staff approve it together with your reply." });
  }

  const visit = await createSiteVisit(context.app.database, {
    contactId: context.contact.id,
    visitType: input.visit_type,
    scheduledFor,
    notes: input.notes,
  });
  const reminderSettings = context.settings.automation.visitReminder;
  if (reminderSettings.enabled) {
    const runAt = new Date(scheduledFor.getTime() - reminderSettings.minutesBefore * 60_000);
    if (runAt.getTime() > now.getTime()) {
      await enqueueJob(context.app.database, { jobType: "visit_reminder", contactId: context.contact.id, referenceId: visit.id, runAt });
    }
  }
  const label = input.visit_type === "site_visit" ? "Site visit" : "Call";
  await raiseTeamAlert(context.app, context.settings, {
    alertType: "visit_booked",
    title: `📅 ${label} booked: ${formatInstantForGuests(scheduledFor)}`,
    details: `${describeContactForStaff(context.contact)}. ${input.notes}`,
    contactId: context.contact.id,
  });
  return success({ visit_id: visit.id, when: formatInstantForGuests(scheduledFor), status: "booked", team_alerted: true });
}

async function sendResortLocation(_rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const profile = context.settings.resortProfile;
  if (!profile.location) return failure("The location pin is not set up. Share the address as text instead.");
  if (context.executionMode === "queue_for_approval") {
    context.pendingActions.push({ toolName: "send_resort_location", input: {} });
    return success({ status: "queued_for_staff_approval" });
  }
  context.queuedGuestMessages.push({
    body: buildLocationMessage(profile.location.latitude, profile.location.longitude, profile.name, profile.address),
    metadata: {},
  });
  return success({ status: "location pin will be sent after your reply" });
}

async function sendPhotos(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = photosSchema.parse(rawInput);
  const item =
    input.subject === "room_type"
      ? context.catalog.roomTypes.find((roomType) => roomType.id === input.id)
      : context.catalog.eventSpaces.find((space) => space.id === input.id);
  if (!item) return failure(`No ${input.subject.replace("_", " ")} with id ${input.id}.`);
  const links = item.photoUrls.filter((url) => url.startsWith("https://")).slice(0, 3);
  if (links.length === 0) return failure(`No photos are set up for ${item.name}. Offer a site visit, or say the team will share photos.`);
  if (context.executionMode === "queue_for_approval") {
    context.pendingActions.push({ toolName: "send_photos", input });
    return success({ status: "queued_for_staff_approval", photos: links.length });
  }
  links.forEach((link, index) => {
    context.queuedGuestMessages.push({ body: buildImageMessage(link, index === 0 ? item.name : undefined), metadata: {} });
  });
  return success({ status: `${links.length} photo(s) will be sent after your reply` });
}

async function saveGuestName(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = guestNameSchema.parse(rawInput);
  await setDisplayName(context.app.database, context.contact.id, input.name);
  return success({ saved: true });
}

async function requestHumanHandoff(rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const input = handoffSchema.parse(rawInput);
  await openHandoff(context.app.database, context.contact.id, input.reason, input.pause_bot);
  await raiseTeamAlert(context.app, context.settings, {
    alertType: "handoff",
    title: `🙋 Guest needs a human: ${describeContactForStaff(context.contact)}`,
    details: input.reason,
    contactId: context.contact.id,
  });
  return success({
    done: true,
    bot_paused: input.pause_bot,
    note: "Tell the guest a team member will get back to them shortly. Don't promise anything the team hasn't confirmed.",
  });
}

const toolHandlers: Record<string, (rawInput: unknown, context: ToolExecutionContext) => Promise<ToolResult>> = {
  check_room_availability: checkRoomAvailability,
  create_room_quote: createRoomQuoteTool,
  check_event_date_availability: checkEventDateAvailability,
  create_event_quote: createEventQuoteTool,
  respond_to_price_negotiation: respondToPriceNegotiation,
  create_booking_hold_and_request_payment: createBookingHoldAndRequestPayment,
  book_site_visit_or_call: bookSiteVisitOrCall,
  send_resort_location: sendResortLocation,
  send_photos: sendPhotos,
  save_guest_name: saveGuestName,
  request_human_handoff: requestHumanHandoff,
};

/** Runs one tool call from the model. Bad input becomes an error result the model can recover from, never a crash. */
export async function executeAgentTool(toolName: string, rawInput: unknown, context: ToolExecutionContext): Promise<ToolResult> {
  const handler = toolHandlers[toolName];
  if (!handler) return failure(`Unknown tool "${toolName}".`);
  try {
    return await handler(rawInput, context);
  } catch (error) {
    if (error instanceof z.ZodError) {
      return failure(`Invalid input: ${error.issues.map((issue) => `${issue.path.join(".") || "input"} ${issue.message}`).join(" | ")}`);
    }
    if (error instanceof ToolInputError) return failure(error.message);
    context.app.logger.error("Agent tool failed", { toolName, contactId: context.contact.id, error });
    return failure("Internal error while running this tool. Apologise briefly and hand off to the team.");
  }
}

export { isSideEffectTool };
