import type { Database } from "./database.js";
import { createDefaultSettings } from "../domain/settings.js";

/**
 * Seeds V2 Paradise demo data on first start, so the simulator works out of the box.
 * Every price here is a PLACEHOLDER. The resort's real prices aren't public, so the owner
 * must enter them in Settings before going live. Settings.setup.usingDemoData stays true
 * until they do, and on a live number that keeps the bot in draft-only mode.
 */
export async function seedDemoDataIfEmpty(database: Database): Promise<boolean> {
  const existing = await database.query("select 1 from app_settings where id = 1");
  if (existing.rows.length > 0) return false;

  await database.withTransaction(async (transaction) => {
    await transaction.query("insert into app_settings (id, config) values (1, $1)", [JSON.stringify(createDefaultSettings())]);

    await transaction.query(
      `insert into room_types (name, description, total_rooms, base_occupancy_adults, max_adults, max_children,
         weekday_rate_rupees, weekend_rate_rupees, extra_adult_rate_rupees, extra_child_rate_rupees, sort_order)
       values
         ('Luxury Room', 'DEMO: air-conditioned luxury room with breakfast included.', 6, 2, 3, 2, 4500, 5500, 1200, 600, 1),
         ('Pool Villa', 'DEMO: private villa next to the pool with breakfast included.', 2, 2, 4, 2, 9000, 11000, 1500, 800, 2)`,
    );

    await transaction.query(
      `insert into event_spaces (name, description, seating_capacity, floating_capacity, full_day_rental_rupees, half_day_rental_rupees, sort_order)
       values
         ('Outdoor Lawn', 'Open lawn for weddings, mehendi, sangeet and receptions (capacity per WedMeGood). DEMO rental prices.', 500, 700, 150000, 90000, 1),
         ('Indoor Banquet Hall', 'Air-conditioned hall for receptions, sangeet and corporate events. DEMO capacity and prices.', 150, 250, 75000, 45000, 2)`,
    );

    await transaction.query(
      `insert into catering_packages (name, description, per_guest_rate_rupees, minimum_guests, sort_order)
       values
         ('Veg Standard Buffet', 'DEMO: welcome drink, 2 starters, 4 main course dishes, breads, rice, 2 desserts.', 900, 100, 1),
         ('Veg Premium Buffet', 'DEMO: live counters, 4 starters, 6 main course dishes, 3 desserts.', 1250, 100, 2),
         ('Day Outing Package', 'DEMO: pool access 10 AM to 6 PM, lunch buffet and hi-tea, for corporate and group outings.', 1100, 20, 3)`,
    );

    await transaction.query(
      `insert into price_overrides (label, applies_to, start_date, end_date_exclusive, rate_multiplier, allow_discount)
       values ('New Year''s Eve special rate', 'all', '2026-12-31', '2027-01-01', 1.5, false)`,
    );
  });
  return true;
}
