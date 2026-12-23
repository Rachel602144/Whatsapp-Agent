export type LeadStage = "new" | "engaged" | "quoted" | "negotiating" | "payment_pending" | "booked" | "lost";
export const LEAD_STAGES: LeadStage[] = ["new", "engaged", "quoted", "negotiating", "payment_pending", "booked", "lost"];

export interface Contact {
  id: number;
  whatsAppUserId: string | null;
  phoneNumber: string | null;
  username: string | null;
  profileName: string | null;
  displayName: string | null;
  isStaff: boolean;
  botPaused: boolean;
  handoffOpen: boolean;
  handoffReason: string | null;
  leadStage: LeadStage;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  followUpsSent: number;
  createdAt: string;
}

export interface ConversationListItem {
  id: number;
  phone_number: string | null;
  username: string | null;
  profile_name: string | null;
  display_name: string | null;
  lead_stage: LeadStage;
  bot_paused: boolean;
  handoff_open: boolean;
  handoff_reason: string | null;
  last_inbound_at: string | null;
  last_message_text: string | null;
  last_message_direction: "inbound" | "outbound" | null;
  last_message_at: string | null;
  pending_drafts: number;
}

export interface StoredMessage {
  id: number;
  contactId: number;
  direction: "inbound" | "outbound";
  author: "customer" | "bot" | "staff" | "system";
  messageType: string;
  bodyText: string;
  payload: unknown;
  whatsAppMessageId: string | null;
  deliveryStatus: "received" | "pending" | "sent" | "delivered" | "read" | "failed";
  errorDetail: string | null;
  createdAt: string;
}

export interface Draft {
  id: number;
  contactId: number;
  kind: "reply" | "follow_up";
  bodyText: string;
  status: "pending" | "sent" | "discarded" | "superseded";
  createdAt: string;
  pendingActionDescriptions: string[];
}

export interface Quote {
  id: number;
  quoteKind: "room_stay" | "event";
  checkInDate: string | null;
  checkOutDate: string | null;
  eventDate: string | null;
  eventSlot: string | null;
  guestCount: number | null;
  roomsCount: number | null;
  listTotalRupees: number;
  offeredTotalRupees: number;
  floorTotalRupees: number;
  concessionsMade: number;
  createdAt: string;
}

export type BookingStatus = "held" | "payment_received" | "confirmed" | "cancelled" | "expired";

export interface Payment {
  id: number;
  provider: "razorpay_link" | "whatsapp_native" | "manual";
  referenceId: string;
  amountRupees: number;
  status: "created" | "paid" | "failed" | "expired" | "cancelled";
  paymentUrl: string | null;
  paidAt: string | null;
}

export interface Booking {
  id: number;
  contactId: number | null;
  bookingKind: "room_stay" | "event";
  source: "whatsapp_agent" | "staff" | "blocked";
  status: BookingStatus;
  guestName: string;
  roomTypeId: number | null;
  roomsCount: number | null;
  checkInDate: string | null;
  checkOutDate: string | null;
  eventSpaceId: number | null;
  eventDate: string | null;
  eventSlot: "full_day" | "morning" | "evening" | null;
  guestCount: number | null;
  totalRupees: number;
  advanceRupees: number;
  perksPromised: string[];
  notes: string;
  holdExpiresAt: string | null;
  createdAt: string;
  contactName?: string | null;
  contactPhone?: string | null;
  roomTypeName?: string | null;
  eventSpaceName?: string | null;
  cateringPackageName?: string | null;
  payments?: Payment[];
}

export interface SiteVisit {
  id: number;
  contactId: number;
  visitType: "site_visit" | "phone_call";
  scheduledFor: string;
  notes: string;
  status: "scheduled" | "confirmed" | "reschedule_requested" | "completed" | "cancelled";
  guestName?: string | null;
}

export interface TeamAlert {
  id: number;
  alertType: string;
  title: string;
  details: string;
  contactId: number | null;
  deliverySummary: string;
  createdAt: string;
}

export interface ConversationDetail {
  contact: Contact;
  withinCustomerServiceWindow: boolean;
  messages: StoredMessage[];
  drafts: Draft[];
  quotes: Quote[];
  bookings: Booking[];
  visits: SiteVisit[];
}

export interface AppStatus {
  whatsAppMode: "simulator" | "cloud_api";
  llmConfigured: boolean;
  model: string;
  razorpayConfigured: boolean;
  paymentsMode: string;
  settingsMode: "off" | "suggestive" | "autopilot";
  effectiveMode: "off" | "suggestive" | "autopilot";
  usingDemoData: boolean;
  publicBaseUrl: string | null;
  webhookPaths: { whatsApp: string; razorpay: string };
}

export interface Overview {
  conversations_today: number;
  pending_drafts: number;
  open_handoffs: number;
  awaiting_confirmation: number;
  held_bookings: number;
  upcoming_visits: number;
}

export interface ResortSettings {
  setup: { usingDemoData: boolean };
  automation: {
    mode: "off" | "suggestive" | "autopilot";
    replyDelaySeconds: number;
    followUps: { enabled: boolean; afterHours: number; maxCount: number };
    checkInReminder: { enabled: boolean; sendAtHour: number };
    visitReminder: { enabled: boolean; minutesBefore: number };
    visitingHours: { start: string; end: string };
    templates: { checkInReminder: string; visitReminder: string; teamAlert: string; followUp: string; languageCode: string };
  };
  resortProfile: {
    name: string;
    shortDescription: string;
    address: string;
    googleMapsUrl: string;
    location: { latitude: number; longitude: number } | null;
    checkInTime: string;
    checkOutTime: string;
    amenities: string[];
    policies: string;
    frequentlyAskedQuestions: string;
    childPolicy: string;
    staffContactName: string;
  };
  pricing: { weekendNights: number[]; pricesIncludeTaxes: boolean; taxNote: string };
  negotiation: {
    maxDiscountPercent: number;
    firstCounterShareOfDiscount: number;
    roundToRupees: number;
    perksBotMayOffer: string[];
    payTodayPerk: string;
  };
  payments: {
    mode: "off" | "razorpay_link" | "whatsapp_native" | "native_with_link_fallback";
    roomAdvancePercent: number;
    eventAdvanceKind: "percent" | "fixed_token";
    eventAdvancePercent: number;
    eventTokenAmountRupees: number;
    holdMinutes: number;
    whatsAppPaymentConfigurationName: string;
    merchantAddress: { addressLine1: string; city: string; stateCode: string; postalCode: string };
  };
  team: {
    alertPhoneNumbers: string[];
    alertsEnabled: { newLead: boolean; paymentReceived: boolean; visitBooked: boolean; handoff: boolean };
  };
}

export interface RoomType {
  id?: number;
  name: string;
  description: string;
  totalRooms: number;
  baseOccupancyAdults: number;
  maxAdults: number;
  maxChildren: number;
  weekdayRateRupees: number;
  weekendRateRupees: number;
  extraAdultRateRupees: number;
  extraChildRateRupees: number;
  photoUrls: string[];
  isActive: boolean;
  sortOrder: number;
}

export interface EventSpace {
  id?: number;
  name: string;
  description: string;
  seatingCapacity: number;
  floatingCapacity: number;
  fullDayRentalRupees: number;
  halfDayRentalRupees: number;
  photoUrls: string[];
  isActive: boolean;
  sortOrder: number;
}

export interface CateringPackage {
  id?: number;
  name: string;
  description: string;
  perGuestRateRupees: number;
  minimumGuests: number;
  isActive: boolean;
  sortOrder: number;
}

export interface PriceOverride {
  id?: number;
  label: string;
  appliesTo: "rooms" | "event_spaces" | "all";
  startDate: string;
  endDateExclusive: string;
  rateMultiplier: number;
  allowDiscount: boolean;
  minRoomsForDiscount: number;
}

export interface Catalog {
  roomTypes: RoomType[];
  eventSpaces: EventSpace[];
  cateringPackages: CateringPackage[];
  priceOverrides: PriceOverride[];
}

export interface SimulatorConversation {
  contactId: number | null;
  botPaused?: boolean;
  handoffOpen?: boolean;
  pendingDrafts?: number;
  messages: StoredMessage[];
  openPayments: Array<{ id: number; provider: string; amount_rupees: number; payment_url: string | null; booking_id: number }>;
  pendingJobs: Array<{ id: number; job_type: string; run_at: string }>;
}
