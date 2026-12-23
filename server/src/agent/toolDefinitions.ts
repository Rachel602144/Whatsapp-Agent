import type Anthropic from "@anthropic-ai/sdk";

const dateField = { type: "string", description: "Date as YYYY-MM-DD (India time)." } as const;

export const SIDE_EFFECT_TOOL_NAMES = [
  "create_booking_hold_and_request_payment",
  "book_site_visit_or_call",
  "send_resort_location",
  "send_photos",
] as const;
export type SideEffectToolName = (typeof SIDE_EFFECT_TOOL_NAMES)[number];

export function isSideEffectTool(name: string): name is SideEffectToolName {
  return (SIDE_EFFECT_TOOL_NAMES as readonly string[]).includes(name);
}

export const agentTools: Anthropic.Messages.Tool[] = [
  {
    name: "check_room_availability",
    description:
      "Checks which room types are free for a stay and estimates the price for the smallest number of rooms that fits the party. Call this before quoting a stay, and again whenever dates or guest counts change.",
    input_schema: {
      type: "object",
      properties: {
        check_in_date: dateField,
        check_out_date: { ...dateField, description: "Check-out date as YYYY-MM-DD. Must be after check-in." },
        adults: { type: "integer", minimum: 1 },
        chargeable_children: {
          type: "integer",
          minimum: 0,
          description: "Children at or above the free age in the child policy. Younger children are not counted.",
        },
      },
      required: ["check_in_date", "check_out_date", "adults", "chargeable_children"],
      additionalProperties: false,
    },
  },
  {
    name: "create_room_quote",
    description:
      "Creates a priced quote for a specific room type, dates and party. Returns a quote_id and the exact total to tell the guest. Use the quote_id for negotiation and booking.",
    input_schema: {
      type: "object",
      properties: {
        room_type_id: { type: "integer" },
        check_in_date: dateField,
        check_out_date: dateField,
        rooms_count: { type: "integer", minimum: 1 },
        adults: { type: "integer", minimum: 1 },
        chargeable_children: { type: "integer", minimum: 0 },
      },
      required: ["room_type_id", "check_in_date", "check_out_date", "rooms_count", "adults", "chargeable_children"],
      additionalProperties: false,
    },
  },
  {
    name: "check_event_date_availability",
    description: "Shows which event spaces and slots (full day, morning, evening) are free on a date.",
    input_schema: {
      type: "object",
      properties: { event_date: dateField },
      required: ["event_date"],
      additionalProperties: false,
    },
  },
  {
    name: "create_event_quote",
    description:
      "Creates a priced quote for an event: venue rental for the slot plus catering for the guests. Returns a quote_id and the exact total.",
    input_schema: {
      type: "object",
      properties: {
        event_space_id: { type: "integer" },
        event_date: dateField,
        event_slot: { type: "string", enum: ["full_day", "morning", "evening"] },
        guest_count: { type: "integer", minimum: 1 },
        catering_package_id: { type: "integer" },
      },
      required: ["event_space_id", "event_date", "event_slot", "guest_count", "catering_package_id"],
      additionalProperties: false,
    },
  },
  {
    name: "respond_to_price_negotiation",
    description:
      "Call this whenever the guest asks for a lower price, says it is too expensive, or names their own price. It decides the counter offer within the owner's limits. Tell the guest exactly the offer it returns, never a lower one.",
    input_schema: {
      type: "object",
      properties: {
        quote_id: { type: "integer" },
        guest_requested_total_rupees: {
          type: "integer",
          minimum: 1,
          description: "The total the guest asked for, if they named a number. Omit if they only asked for a discount.",
        },
      },
      required: ["quote_id"],
      additionalProperties: false,
    },
  },
  {
    name: "create_booking_hold_and_request_payment",
    description:
      "Use only after the guest clearly agrees to the current offer on a quote. Holds the rooms or date for a limited time and starts collecting the advance. The result says whether the guest gets a payment request right after your reply or the team collects it.",
    input_schema: {
      type: "object",
      properties: {
        quote_id: { type: "integer" },
        guest_name: { type: "string", minLength: 2, description: "The guest's name for the booking." },
        perks_promised: {
          type: "array",
          items: { type: "string" },
          description: "Perks you promised, copied exactly from the perks list a tool gave you. Empty if none.",
        },
      },
      required: ["quote_id", "guest_name", "perks_promised"],
      additionalProperties: false,
    },
  },
  {
    name: "book_site_visit_or_call",
    description: "Books a site visit at the resort or a phone call from the team, and alerts the team.",
    input_schema: {
      type: "object",
      properties: {
        visit_type: { type: "string", enum: ["site_visit", "phone_call"] },
        date_time: { type: "string", description: "India time as YYYY-MM-DDTHH:mm, e.g. 2026-12-14T11:00." },
        notes: { type: "string", description: "What the guest wants to discuss, e.g. wedding on 14 Feb for 400 guests." },
      },
      required: ["visit_type", "date_time", "notes"],
      additionalProperties: false,
    },
  },
  {
    name: "send_resort_location",
    description: "Sends the resort's location pin on WhatsApp. Use when the guest asks for the address or directions.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "send_photos",
    description: "Sends up to 3 photos of a room type or event space, if photos are set up.",
    input_schema: {
      type: "object",
      properties: {
        subject: { type: "string", enum: ["room_type", "event_space"] },
        id: { type: "integer" },
      },
      required: ["subject", "id"],
      additionalProperties: false,
    },
  },
  {
    name: "save_guest_name",
    description: "Saves the guest's name when they tell you, so the team and future replies use it.",
    input_schema: {
      type: "object",
      properties: { name: { type: "string", minLength: 2 } },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "request_human_handoff",
    description:
      "Alerts the human team to take over. Use for complaints, refunds, cancellations, changes to bookings, special requests, a guest asking for a person, or whenever you are unsure.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Short summary for the team." },
        pause_bot: { type: "boolean", description: "True to stop the bot replying to this guest until the team resolves it." },
      },
      required: ["reason", "pause_bot"],
      additionalProperties: false,
    },
  },
];
