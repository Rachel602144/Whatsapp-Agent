import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../appContext.js";
import { approveDraft, describePendingAction, discardDraft, listDraftsForContact } from "../agent/drafts.js";
import {
  createManualBooking,
  getEventSpaceAvailability,
  getRoomAvailability,
  listBookingsForContact,
  listRecentQuotesForContact,
  mapBookingRow,
  updateBookingStatus,
} from "../domain/bookings.js";
import { loadCatalog } from "../domain/catalog.js";
import type { LeadStage } from "../domain/contacts.js";
import { findContactById, requireContact, resolveHandoff, setBotPaused, setLeadStage } from "../domain/contacts.js";
import { isValidDateString, isWithinCustomerServiceWindow } from "../domain/dates.js";
import { listRecentMessages } from "../domain/messages.js";
import { effectiveAutomationMode, loadSettings, resortSettingsSchema, saveSettings } from "../domain/settings.js";
import { listOpenVisitsForContact, listUpcomingVisits, updateSiteVisitStatus } from "../domain/siteVisits.js";
import { listTeamAlerts, raiseTeamAlert } from "../domain/teamAlerts.js";
import { confirmBookingByStaff, listPaymentsForBooking, recordManualPayment } from "../payments/paymentService.js";
import { sendTextToContact } from "../whatsapp/sender.js";
import { describeAiConfiguration } from "../agent/llmClientFactory.js";
import { HttpError, parseIdParameter, parseRequestBody } from "./httpErrors.js";

const leadStages: [LeadStage, ...LeadStage[]] = ["new", "engaged", "quoted", "negotiating", "payment_pending", "booked", "lost"];
const dateString = z.string().refine(isValidDateString, "must be a valid YYYY-MM-DD date");

const roomTypeInput = z
  .object({
    id: z.number().int().optional(),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(500),
    totalRooms: z.number().int().min(0).max(500),
    baseOccupancyAdults: z.number().int().min(1).max(20),
    maxAdults: z.number().int().min(1).max(20),
    maxChildren: z.number().int().min(0).max(20),
    weekdayRateRupees: z.number().int().min(1),
    weekendRateRupees: z.number().int().min(1),
    extraAdultRateRupees: z.number().int().min(0),
    extraChildRateRupees: z.number().int().min(0),
    photoUrls: z.array(z.string().url().startsWith("https://")).max(10),
    isActive: z.boolean(),
    sortOrder: z.number().int(),
  })
  .refine((room) => room.maxAdults >= room.baseOccupancyAdults, "maxAdults must be at least baseOccupancyAdults");

const eventSpaceInput = z
  .object({
    id: z.number().int().optional(),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(500),
    seatingCapacity: z.number().int().min(1),
    floatingCapacity: z.number().int().min(1),
    fullDayRentalRupees: z.number().int().min(0),
    halfDayRentalRupees: z.number().int().min(0),
    photoUrls: z.array(z.string().url().startsWith("https://")).max(10),
    isActive: z.boolean(),
    sortOrder: z.number().int(),
  })
  .refine((space) => space.floatingCapacity >= space.seatingCapacity, "floatingCapacity must be at least seatingCapacity");

const cateringPackageInput = z.object({
  id: z.number().int().optional(),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500),
  perGuestRateRupees: z.number().int().min(1),
  minimumGuests: z.number().int().min(1),
  isActive: z.boolean(),
  sortOrder: z.number().int(),
});

const priceOverrideInput = z
  .object({
    label: z.string().trim().min(1).max(80),
    appliesTo: z.enum(["rooms", "event_spaces", "all"]),
    startDate: dateString,
    endDateExclusive: dateString,
    rateMultiplier: z.number().gt(0).max(10),
    allowDiscount: z.boolean(),
    minRoomsForDiscount: z.number().int().min(1).max(100).default(1),
  })
  .refine((override) => override.endDateExclusive > override.startDate, "endDateExclusive must be after startDate");

const catalogInput = z.object({
  roomTypes: z.array(roomTypeInput).max(50),
  eventSpaces: z.array(eventSpaceInput).max(20),
  cateringPackages: z.array(cateringPackageInput).max(30),
  priceOverrides: z.array(priceOverrideInput).max(100),
});

const manualBookingInput = z
  .object({
    bookingKind: z.enum(["room_stay", "event"]),
    source: z.enum(["staff", "blocked"]),
    guestName: z.string().trim().min(1).max(120),
    roomTypeId: z.number().int().nullable(),
    roomsCount: z.number().int().min(1).nullable(),
    checkInDate: dateString.nullable(),
    checkOutDate: dateString.nullable(),
    eventSpaceId: z.number().int().nullable(),
    eventDate: dateString.nullable(),
    eventSlot: z.enum(["full_day", "morning", "evening"]).nullable(),
    guestCount: z.number().int().min(1).nullable(),
    totalRupees: z.number().int().min(0),
    notes: z.string().max(1000),
    allowOverbooking: z.boolean().default(false),
  })
  .refine(
    (booking) =>
      booking.bookingKind === "room_stay"
        ? booking.roomTypeId !== null && booking.roomsCount !== null && booking.checkInDate !== null && booking.checkOutDate !== null && booking.checkOutDate > booking.checkInDate
        : booking.eventSpaceId !== null && booking.eventDate !== null && booking.eventSlot !== null,
    "Fill in the room type, rooms and dates for a stay, or the space, date and slot for an event",
  );

export function createAdminRouter(app: AppContext): Router {
  const router = Router();

  router.get("/status", async (_request, response) => {
    const settings = await loadSettings(app.database);
    response.json({
      whatsAppMode: app.config.whatsApp.mode,
      llmConfigured: app.llmClient !== null,
      model: describeAiConfiguration(app.config),
      razorpayConfigured: app.config.razorpay.keyId !== null,
      paymentsMode: settings.payments.mode,
      settingsMode: settings.automation.mode,
      effectiveMode: effectiveAutomationMode(settings, app.config.whatsApp.mode),
      usingDemoData: settings.setup.usingDemoData,
      publicBaseUrl: app.config.publicBaseUrl,
      webhookPaths: { whatsApp: "/webhooks/whatsapp", razorpay: "/webhooks/razorpay" },
    });
  });

  router.get("/overview", async (_request, response) => {
    const now = app.clock();
    const result = await app.database.query<{
      conversations_today: number;
      pending_drafts: number;
      open_handoffs: number;
      awaiting_confirmation: number;
      held_bookings: number;
      upcoming_visits: number;
    }>(
      `select
         (select count(distinct contact_id) from messages where direction = 'inbound' and created_at > $1::timestamptz - interval '24 hours')::integer as conversations_today,
         (select count(*) from drafts where status = 'pending')::integer as pending_drafts,
         (select count(*) from contacts where handoff_open)::integer as open_handoffs,
         (select count(*) from bookings where status = 'payment_received')::integer as awaiting_confirmation,
         (select count(*) from bookings where status = 'held' and hold_expires_at > $1)::integer as held_bookings,
         (select count(*) from site_visits where status in ('scheduled', 'confirmed', 'reschedule_requested') and scheduled_for > $1)::integer as upcoming_visits`,
      [now],
    );
    response.json(result.rows[0]);
  });

  router.get("/conversations", async (_request, response) => {
    const result = await app.database.query(
      `select c.id, c.phone_number, c.username, c.profile_name, c.display_name, c.lead_stage, c.bot_paused, c.handoff_open,
              c.handoff_reason, c.last_inbound_at,
              last_message.body_text as last_message_text, last_message.direction as last_message_direction,
              last_message.created_at as last_message_at,
              (select count(*) from drafts d where d.contact_id = c.id and d.status = 'pending')::integer as pending_drafts
       from contacts c
       left join lateral (
         select body_text, direction, created_at from messages m where m.contact_id = c.id order by created_at desc, id desc limit 1
       ) last_message on true
       where not c.is_staff
       order by coalesce(last_message.created_at, c.created_at) desc
       limit 300`,
    );
    response.json(result.rows);
  });

  router.get("/conversations/:contactId", async (request, response) => {
    const contactId = parseIdParameter(request.params.contactId);
    const contact = await findContactById(app.database, contactId);
    if (!contact) throw new HttpError(404, "Conversation not found");
    const [messages, drafts, quotes, bookings, visits] = await Promise.all([
      listRecentMessages(app.database, contactId, 300),
      listDraftsForContact(app, contactId),
      listRecentQuotesForContact(app.database, contactId, 10),
      listBookingsForContact(app.database, contactId),
      listOpenVisitsForContact(app.database, contactId, app.clock()),
    ]);
    response.json({
      contact,
      withinCustomerServiceWindow: isWithinCustomerServiceWindow(contact.lastInboundAt, app.clock()),
      messages,
      drafts: drafts.map((draft) => ({ ...draft, pendingActionDescriptions: draft.pendingActions.map(describePendingAction) })),
      quotes,
      bookings,
      visits,
    });
  });

  router.post("/conversations/:contactId/reply", async (request, response) => {
    const contactId = parseIdParameter(request.params.contactId);
    const { text } = parseRequestBody(z.object({ text: z.string().trim().min(1).max(4000) }), request.body);
    const contact = await requireContact(app.database, contactId);
    const results = await sendTextToContact(app, contact, text, { author: "staff" });
    const failure = results.find((result) => !result.ok);
    if (failure && !failure.ok) throw new HttpError(failure.reason === "outside_customer_service_window" ? 409 : 502, failure.errorDetail);
    response.json({ ok: true });
  });

  router.post("/conversations/:contactId/bot", async (request, response) => {
    const contactId = parseIdParameter(request.params.contactId);
    const { paused } = parseRequestBody(z.object({ paused: z.boolean() }), request.body);
    await setBotPaused(app.database, contactId, paused);
    response.json({ ok: true });
  });

  router.post("/conversations/:contactId/resolve-handoff", async (request, response) => {
    await resolveHandoff(app.database, parseIdParameter(request.params.contactId));
    response.json({ ok: true });
  });

  router.post("/conversations/:contactId/lead-stage", async (request, response) => {
    const { stage } = parseRequestBody(z.object({ stage: z.enum(leadStages) }), request.body);
    await setLeadStage(app.database, parseIdParameter(request.params.contactId), stage);
    response.json({ ok: true });
  });

  router.post("/drafts/:draftId/approve", async (request, response) => {
    const { text } = parseRequestBody(z.object({ text: z.string().max(4000).nullable().default(null) }), request.body ?? {});
    const result = await approveDraft(app, parseIdParameter(request.params.draftId), text);
    if (!result.ok) throw new HttpError(409, result.error);
    response.json(result);
  });

  router.post("/drafts/:draftId/discard", async (request, response) => {
    const discarded = await discardDraft(app, parseIdParameter(request.params.draftId));
    if (!discarded) throw new HttpError(409, "This draft was already handled.");
    response.json({ ok: true });
  });

  router.get("/bookings", async (request, response) => {
    const status = typeof request.query.status === "string" && request.query.status !== "all" ? request.query.status : null;
    const result = await app.database.query(
      `select b.*, coalesce(c.display_name, c.profile_name) as contact_name, c.phone_number as contact_phone,
              rt.name as room_type_name, es.name as event_space_name, cp.name as catering_package_name
       from bookings b
       left join contacts c on c.id = b.contact_id
       left join room_types rt on rt.id = b.room_type_id
       left join event_spaces es on es.id = b.event_space_id
       left join catering_packages cp on cp.id = b.catering_package_id
       where ($1::text is null or b.status = $1)
       order by coalesce(b.check_in_date, b.event_date) desc nulls last, b.id desc
       limit 300`,
      [status],
    );
    const bookings = await Promise.all(
      result.rows.map(async (row) => ({
        ...mapBookingRow(row as Parameters<typeof mapBookingRow>[0]),
        contactName: row.contact_name as string | null,
        contactPhone: row.contact_phone as string | null,
        roomTypeName: row.room_type_name as string | null,
        eventSpaceName: row.event_space_name as string | null,
        cateringPackageName: row.catering_package_name as string | null,
        payments: await listPaymentsForBooking(app.database, row.id as number),
      })),
    );
    response.json(bookings);
  });

  router.post("/bookings", async (request, response) => {
    const input = parseRequestBody(manualBookingInput, request.body);
    const now = app.clock();
    const booking = await app.database.withTransaction(async (transaction) => {
      if (!input.allowOverbooking) {
        if (input.bookingKind === "room_stay") {
          await transaction.query("select id from room_types where id = $1 for update", [input.roomTypeId]);
          const free =
            (await getRoomAvailability(transaction, input.checkInDate!, input.checkOutDate!, now)).find((entry) => entry.roomTypeId === input.roomTypeId)
              ?.availableRooms ?? 0;
          if (free < input.roomsCount!) throw new HttpError(409, `Only ${free} room(s) free for those dates. Tick "allow overbooking" to save anyway.`);
        } else {
          await transaction.query("select id from event_spaces where id = $1 for update", [input.eventSpaceId]);
          const slots =
            (await getEventSpaceAvailability(transaction, input.eventDate!, now)).find((entry) => entry.eventSpaceId === input.eventSpaceId)?.availableSlots ?? [];
          if (!slots.includes(input.eventSlot!)) throw new HttpError(409, `That slot is taken. Free slots: ${slots.join(", ") || "none"}.`);
        }
      }
      return createManualBooking(
        transaction,
        {
          bookingKind: input.bookingKind,
          source: input.source,
          guestName: input.guestName,
          roomTypeId: input.bookingKind === "room_stay" ? input.roomTypeId : null,
          roomsCount: input.bookingKind === "room_stay" ? input.roomsCount : null,
          checkInDate: input.bookingKind === "room_stay" ? input.checkInDate : null,
          checkOutDate: input.bookingKind === "room_stay" ? input.checkOutDate : null,
          eventSpaceId: input.bookingKind === "event" ? input.eventSpaceId : null,
          eventDate: input.bookingKind === "event" ? input.eventDate : null,
          eventSlot: input.bookingKind === "event" ? input.eventSlot : null,
          guestCount: input.bookingKind === "event" ? input.guestCount : null,
          totalRupees: input.totalRupees,
          notes: input.notes,
        },
        now,
      );
    });
    response.status(201).json(booking);
  });

  router.post("/bookings/:bookingId/confirm", async (request, response) => {
    const settings = await loadSettings(app.database);
    try {
      response.json(await confirmBookingByStaff(app, settings, parseIdParameter(request.params.bookingId)));
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
  });

  router.post("/bookings/:bookingId/mark-paid", async (request, response) => {
    const settings = await loadSettings(app.database);
    const bookingId = parseIdParameter(request.params.bookingId);
    const outcome = await recordManualPayment(app, settings, bookingId);
    response.json(outcome);
  });

  router.post("/bookings/:bookingId/cancel", async (request, response) => {
    const bookingId = parseIdParameter(request.params.bookingId);
    const settings = await loadSettings(app.database);
    const updated = await app.database.withTransaction(async (transaction) => {
      const current = await transaction.query<{ status: string }>("select status from bookings where id = $1 for update", [bookingId]);
      const status = current.rows[0]?.status;
      if (!status) throw new HttpError(404, "Booking not found");
      if (status === "cancelled") throw new HttpError(409, "Already cancelled");
      await transaction.query("update payments set status = 'cancelled' where booking_id = $1 and status = 'created'", [bookingId]);
      return updateBookingStatus(transaction, bookingId, "cancelled", app.clock());
    });
    const paidPayments = (await listPaymentsForBooking(app.database, bookingId)).filter((payment) => payment.status === "paid");
    if (paidPayments.length > 0) {
      await raiseTeamAlert(app, settings, {
        alertType: "system",
        title: `Booking #${bookingId} cancelled: refund decision needed`,
        details: `It had ${paidPayments.length} paid payment(s). Refunds are not automatic. Handle them in Razorpay per your policy.`,
        contactId: updated.contactId,
      });
    }
    response.json(updated);
  });

  router.get("/site-visits", async (_request, response) => {
    response.json(await listUpcomingVisits(app.database, app.clock(), 200));
  });

  router.post("/site-visits/:visitId/status", async (request, response) => {
    const { status } = parseRequestBody(
      z.object({ status: z.enum(["scheduled", "confirmed", "reschedule_requested", "completed", "cancelled"]) }),
      request.body,
    );
    const visit = await updateSiteVisitStatus(app.database, parseIdParameter(request.params.visitId), status);
    if (!visit) throw new HttpError(404, "Visit not found");
    response.json(visit);
  });

  router.get("/settings", async (_request, response) => {
    const [settings, catalog] = await Promise.all([loadSettings(app.database), loadCatalog(app.database, { activeOnly: false })]);
    response.json({ settings, catalog });
  });

  router.put("/settings", async (request, response) => {
    const settings = parseRequestBody(resortSettingsSchema, request.body);
    response.json(await saveSettings(app.database, settings));
  });

  router.put("/catalog", async (request, response) => {
    const input = parseRequestBody(catalogInput, request.body);
    await app.database.withTransaction(async (transaction) => {
      const keptRoomIds: number[] = [];
      for (const room of input.roomTypes) {
        const values = [
          room.name,
          room.description,
          room.totalRooms,
          room.baseOccupancyAdults,
          room.maxAdults,
          room.maxChildren,
          room.weekdayRateRupees,
          room.weekendRateRupees,
          room.extraAdultRateRupees,
          room.extraChildRateRupees,
          room.photoUrls,
          room.isActive,
          room.sortOrder,
        ];
        const saved = room.id
          ? await transaction.query<{ id: number }>(
              `update room_types set name = $2, description = $3, total_rooms = $4, base_occupancy_adults = $5, max_adults = $6,
                 max_children = $7, weekday_rate_rupees = $8, weekend_rate_rupees = $9, extra_adult_rate_rupees = $10,
                 extra_child_rate_rupees = $11, photo_urls = $12, is_active = $13, sort_order = $14 where id = $1 returning id`,
              [room.id, ...values],
            )
          : await transaction.query<{ id: number }>(
              `insert into room_types (name, description, total_rooms, base_occupancy_adults, max_adults, max_children,
                 weekday_rate_rupees, weekend_rate_rupees, extra_adult_rate_rupees, extra_child_rate_rupees, photo_urls, is_active, sort_order)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
              values,
            );
        if (!saved.rows[0]) throw new HttpError(404, `Room type ${room.id} not found`);
        keptRoomIds.push(saved.rows[0].id);
      }
      // Removed rows are deactivated rather than deleted, because old quotes and bookings still point at them.
      await transaction.query("update room_types set is_active = false where not (id = any($1::integer[]))", [keptRoomIds]);

      const keptSpaceIds: number[] = [];
      for (const space of input.eventSpaces) {
        const values = [
          space.name,
          space.description,
          space.seatingCapacity,
          space.floatingCapacity,
          space.fullDayRentalRupees,
          space.halfDayRentalRupees,
          space.photoUrls,
          space.isActive,
          space.sortOrder,
        ];
        const saved = space.id
          ? await transaction.query<{ id: number }>(
              `update event_spaces set name = $2, description = $3, seating_capacity = $4, floating_capacity = $5,
                 full_day_rental_rupees = $6, half_day_rental_rupees = $7, photo_urls = $8, is_active = $9, sort_order = $10
               where id = $1 returning id`,
              [space.id, ...values],
            )
          : await transaction.query<{ id: number }>(
              `insert into event_spaces (name, description, seating_capacity, floating_capacity, full_day_rental_rupees,
                 half_day_rental_rupees, photo_urls, is_active, sort_order)
               values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
              values,
            );
        if (!saved.rows[0]) throw new HttpError(404, `Event space ${space.id} not found`);
        keptSpaceIds.push(saved.rows[0].id);
      }
      await transaction.query("update event_spaces set is_active = false where not (id = any($1::integer[]))", [keptSpaceIds]);

      const keptPackageIds: number[] = [];
      for (const pack of input.cateringPackages) {
        const values = [pack.name, pack.description, pack.perGuestRateRupees, pack.minimumGuests, pack.isActive, pack.sortOrder];
        const saved = pack.id
          ? await transaction.query<{ id: number }>(
              `update catering_packages set name = $2, description = $3, per_guest_rate_rupees = $4, minimum_guests = $5,
                 is_active = $6, sort_order = $7 where id = $1 returning id`,
              [pack.id, ...values],
            )
          : await transaction.query<{ id: number }>(
              `insert into catering_packages (name, description, per_guest_rate_rupees, minimum_guests, is_active, sort_order)
               values ($1, $2, $3, $4, $5, $6) returning id`,
              values,
            );
        if (!saved.rows[0]) throw new HttpError(404, `Catering package ${pack.id} not found`);
        keptPackageIds.push(saved.rows[0].id);
      }
      await transaction.query("update catering_packages set is_active = false where not (id = any($1::integer[]))", [keptPackageIds]);

      await transaction.query("delete from price_overrides");
      for (const override of input.priceOverrides) {
        await transaction.query(
          `insert into price_overrides (label, applies_to, start_date, end_date_exclusive, rate_multiplier, allow_discount, min_rooms_for_discount)
           values ($1, $2, $3, $4, $5, $6, $7)`,
          [
            override.label,
            override.appliesTo,
            override.startDate,
            override.endDateExclusive,
            override.rateMultiplier,
            override.allowDiscount,
            override.minRoomsForDiscount,
          ],
        );
      }
    });
    response.json(await loadCatalog(app.database, { activeOnly: false }));
  });

  router.get("/alerts", async (_request, response) => {
    response.json(await listTeamAlerts(app, 150));
  });

  router.get("/jobs", async (_request, response) => {
    const result = await app.database.query(
      `select j.id, j.job_type, j.contact_id, j.reference_id, j.run_at, j.status, j.attempts, j.last_error, j.updated_at,
              coalesce(c.display_name, c.profile_name) as contact_name
       from scheduled_jobs j left join contacts c on c.id = j.contact_id
       order by j.updated_at desc limit 100`,
    );
    response.json(result.rows);
  });

  return router;
}
