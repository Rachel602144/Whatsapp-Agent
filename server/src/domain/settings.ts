import { z } from "zod";
import type { DatabaseExecutor } from "../db/database.js";

const timeOfDayPattern = /^([01]\d|2[0-3]):[0-5]\d$/;
const phoneDigitsPattern = /^\d{8,15}$/;

export const resortSettingsSchema = z.object({
  setup: z.object({
    /** True while the seeded demo prices, policies and location are still in place. */
    usingDemoData: z.boolean(),
  }),
  automation: z.object({
    mode: z.enum(["off", "suggestive", "autopilot"]),
    /** The bot waits this long after the guest's last message, so it answers a burst of messages once. */
    replyDelaySeconds: z.number().int().min(0).max(600),
    followUps: z.object({
      enabled: z.boolean(),
      afterHours: z.number().min(0.5).max(22),
      maxCount: z.number().int().min(0).max(3),
    }),
    checkInReminder: z.object({
      enabled: z.boolean(),
      /** India-time hour, on the day before check-in. */
      sendAtHour: z.number().int().min(6).max(21),
    }),
    visitReminder: z.object({
      enabled: z.boolean(),
      minutesBefore: z.number().int().min(15).max(24 * 60),
    }),
    visitingHours: z.object({
      start: z.string().regex(timeOfDayPattern),
      end: z.string().regex(timeOfDayPattern),
    }),
    templates: z.object({
      /** Names of approved WhatsApp templates. Empty means "not set up yet". */
      checkInReminder: z.string(),
      visitReminder: z.string(),
      teamAlert: z.string(),
      followUp: z.string(),
      languageCode: z.string().min(2),
    }),
  }),
  resortProfile: z.object({
    name: z.string().min(1),
    shortDescription: z.string(),
    address: z.string(),
    googleMapsUrl: z.string(),
    location: z
      .object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) })
      .nullable(),
    checkInTime: z.string(),
    checkOutTime: z.string(),
    amenities: z.array(z.string()),
    policies: z.string(),
    frequentlyAskedQuestions: z.string(),
    childPolicy: z.string(),
    staffContactName: z.string(),
  }),
  pricing: z.object({
    /** Nights that get the weekend rate. 0 = Sunday night ... 6 = Saturday night. */
    weekendNights: z.array(z.number().int().min(0).max(6)),
    pricesIncludeTaxes: z.boolean(),
    taxNote: z.string(),
  }),
  negotiation: z.object({
    maxDiscountPercent: z.number().min(0).max(50),
    /** Share of the allowed discount given on the first counter offer (0.5 = half). */
    firstCounterShareOfDiscount: z.number().min(0.1).max(1),
    roundToRupees: z.number().int().min(1).max(10000),
    perksBotMayOffer: z.array(z.string().min(1)),
    payTodayPerk: z.string(),
  }),
  payments: z.object({
    mode: z.enum(["off", "razorpay_link", "whatsapp_native", "native_with_link_fallback"]),
    roomAdvancePercent: z.number().int().min(1).max(100),
    /** How an event date is blocked: a share of the event total, or a fixed token amount. */
    eventAdvanceKind: z.enum(["percent", "fixed_token"]),
    eventAdvancePercent: z.number().int().min(1).max(100),
    eventTokenAmountRupees: z.number().int().min(1),
    /** Must stay at 20+ minutes: Razorpay links need an expiry at least 15 minutes ahead. */
    holdMinutes: z.number().int().min(20).max(24 * 60),
    whatsAppPaymentConfigurationName: z.string(),
    /** Merchant address. WhatsApp order cards need it for items sold without a product catalog. */
    merchantAddress: z.object({
      addressLine1: z.string().min(1),
      city: z.string().min(1),
      stateCode: z.string().min(2).max(3),
      postalCode: z.string().regex(/^\d{6}$/, "Indian PIN codes have 6 digits"),
    }),
  }),
  team: z.object({
    alertPhoneNumbers: z.array(z.string().regex(phoneDigitsPattern, "Use digits only, with country code, e.g. 919876543210")),
    alertsEnabled: z.object({
      newLead: z.boolean(),
      paymentReceived: z.boolean(),
      visitBooked: z.boolean(),
      handoff: z.boolean(),
    }),
  }),
});

export type ResortSettings = z.infer<typeof resortSettingsSchema>;

export function createDefaultSettings(): ResortSettings {
  return {
    setup: { usingDemoData: true },
    automation: {
      mode: "suggestive",
      replyDelaySeconds: 15,
      followUps: { enabled: true, afterHours: 4, maxCount: 2 },
      checkInReminder: { enabled: true, sendAtHour: 10 },
      visitReminder: { enabled: true, minutesBefore: 120 },
      visitingHours: { start: "10:00", end: "19:00" },
      templates: { checkInReminder: "", visitReminder: "", teamAlert: "", followUp: "", languageCode: "en" },
    },
    resortProfile: {
      name: "V2 Paradise Resort and Villas",
      shortDescription:
        "Resort, wedding and events venue in Mansarovar, Jaipur with an outdoor lawn, an indoor banquet hall, a swimming pool and luxury rooms and villas.",
      address: "Near Mansarovar Metro Station, Pillar No. 1, Mansarovar, Jaipur, Rajasthan 302020 (DEMO: confirm exact address)",
      googleMapsUrl: "",
      location: { latitude: 26.8793309, longitude: 75.7426374 },
      checkInTime: "12:00 PM (DEMO)",
      checkOutTime: "11:00 AM (DEMO)",
      amenities: [
        "Swimming pool",
        "Outdoor lawn for weddings and events (about 500 seated / 700 floating guests)",
        "Indoor banquet hall",
        "Luxury rooms and villas",
        "Buffet catering",
      ],
      policies:
        "DEMO POLICIES. Replace before going live. Valid photo ID required for all adult guests at check-in. Advance is non-refundable within 7 days of the stay or event. Outside catering and music after 10 PM need prior approval from the team.",
      frequentlyAskedQuestions:
        "DEMO FAQ. Replace before going live. Parking: ask the team. Decoration and DJ for events: arranged through the team, quoted separately.",
      childPolicy: "DEMO: Children below 5 stay free without an extra bed. Children 5 to 12 are charged the extra child rate.",
      staffContactName: "the V2 Paradise team",
    },
    pricing: { weekendNights: [5, 6], pricesIncludeTaxes: true, taxNote: "All prices include taxes (DEMO: confirm GST treatment)." },
    negotiation: {
      maxDiscountPercent: 12,
      firstCounterShareOfDiscount: 0.5,
      roundToRupees: 100,
      perksBotMayOffer: [
        "Complimentary breakfast for room guests",
        "Late checkout till 1 PM, subject to availability",
        "Welcome drinks for all guests",
      ],
      payTodayPerk: "Welcome drinks for all guests if the advance is paid today",
    },
    payments: {
      mode: "razorpay_link",
      roomAdvancePercent: 50,
      eventAdvanceKind: "percent",
      eventAdvancePercent: 50,
      eventTokenAmountRupees: 21000,
      holdMinutes: 60,
      whatsAppPaymentConfigurationName: "",
      merchantAddress: {
        addressLine1: "Near Mansarovar Metro Station Pillar No. 1, Mansarovar",
        city: "Jaipur",
        stateCode: "RJ",
        postalCode: "302020",
      },
    },
    team: {
      alertPhoneNumbers: [],
      alertsEnabled: { newLead: true, paymentReceived: true, visitBooked: true, handoff: true },
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fills keys missing from stored settings (for example after an upgrade adds a new setting). */
function mergeWithDefaults(defaults: unknown, stored: unknown): unknown {
  if (isPlainObject(defaults) && isPlainObject(stored)) {
    const merged: Record<string, unknown> = { ...defaults };
    for (const [key, storedValue] of Object.entries(stored)) {
      merged[key] = key in defaults ? mergeWithDefaults(defaults[key], storedValue) : storedValue;
    }
    return merged;
  }
  return stored === undefined ? defaults : stored;
}

export async function loadSettings(database: DatabaseExecutor): Promise<ResortSettings> {
  const result = await database.query<{ config: unknown }>("select config from app_settings where id = 1");
  const stored = result.rows[0]?.config;
  if (stored === undefined) return createDefaultSettings();
  const parsed = resortSettingsSchema.safeParse(mergeWithDefaults(createDefaultSettings(), stored));
  if (!parsed.success) {
    throw new Error(`Stored settings are invalid: ${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}`);
  }
  return parsed.data;
}

export async function saveSettings(database: DatabaseExecutor, settings: ResortSettings): Promise<ResortSettings> {
  const validated = resortSettingsSchema.parse(settings);
  await database.query(
    `insert into app_settings (id, config, updated_at) values (1, $1, now())
     on conflict (id) do update set config = excluded.config, updated_at = now()`,
    [JSON.stringify(validated)],
  );
  return validated;
}

/**
 * The mode the bot actually runs in. While demo data is still in place on a live WhatsApp
 * number, the bot only drafts replies, so no guest ever gets a placeholder price.
 */
export function effectiveAutomationMode(settings: ResortSettings, whatsAppMode: "simulator" | "cloud_api"): "off" | "suggestive" | "autopilot" {
  if (settings.automation.mode === "autopilot" && settings.setup.usingDemoData && whatsAppMode === "cloud_api") {
    return "suggestive";
  }
  return settings.automation.mode;
}
