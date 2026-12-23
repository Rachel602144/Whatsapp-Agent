import type { Database } from "./database.js";

export interface Migration {
  name: string;
  sql: string;
}

/**
 * Migrations live in code (not .sql files) so the compiled build needs no copy step.
 * Never edit a migration that has run in production. Add a new one instead.
 */
export const migrations: Migration[] = [
  {
    name: "001_initial_schema",
    sql: `
create table app_settings (
  id smallint primary key default 1 check (id = 1),
  config jsonb not null,
  updated_at timestamptz not null default now()
);

create table room_types (
  id serial primary key,
  name text not null unique,
  description text not null default '',
  total_rooms integer not null check (total_rooms >= 0),
  base_occupancy_adults integer not null check (base_occupancy_adults >= 1),
  max_adults integer not null,
  max_children integer not null default 0 check (max_children >= 0),
  weekday_rate_rupees integer not null check (weekday_rate_rupees > 0),
  weekend_rate_rupees integer not null check (weekend_rate_rupees > 0),
  extra_adult_rate_rupees integer not null default 0 check (extra_adult_rate_rupees >= 0),
  extra_child_rate_rupees integer not null default 0 check (extra_child_rate_rupees >= 0),
  photo_urls text[] not null default '{}',
  is_active boolean not null default true,
  sort_order integer not null default 0,
  check (max_adults >= base_occupancy_adults)
);

create table event_spaces (
  id serial primary key,
  name text not null unique,
  description text not null default '',
  seating_capacity integer not null check (seating_capacity > 0),
  floating_capacity integer not null,
  full_day_rental_rupees integer not null check (full_day_rental_rupees >= 0),
  half_day_rental_rupees integer not null check (half_day_rental_rupees >= 0),
  photo_urls text[] not null default '{}',
  is_active boolean not null default true,
  sort_order integer not null default 0,
  check (floating_capacity >= seating_capacity)
);

create table catering_packages (
  id serial primary key,
  name text not null unique,
  description text not null default '',
  per_guest_rate_rupees integer not null check (per_guest_rate_rupees > 0),
  minimum_guests integer not null default 1 check (minimum_guests >= 1),
  is_active boolean not null default true,
  sort_order integer not null default 0
);

create table price_overrides (
  id serial primary key,
  label text not null,
  applies_to text not null check (applies_to in ('rooms', 'event_spaces', 'all')),
  start_date date not null,
  end_date_exclusive date not null,
  rate_multiplier numeric(6, 3) not null check (rate_multiplier > 0),
  allow_discount boolean not null default true,
  check (end_date_exclusive > start_date)
);

create table contacts (
  id serial primary key,
  whatsapp_user_id text unique,
  phone_number text unique,
  username text,
  profile_name text,
  display_name text,
  is_staff boolean not null default false,
  bot_paused boolean not null default false,
  handoff_open boolean not null default false,
  handoff_reason text,
  lead_stage text not null default 'new'
    check (lead_stage in ('new', 'engaged', 'quoted', 'negotiating', 'payment_pending', 'booked', 'lost')),
  last_inbound_at timestamptz,
  last_outbound_at timestamptz,
  follow_ups_sent integer not null default 0,
  created_at timestamptz not null default now(),
  check (whatsapp_user_id is not null or phone_number is not null)
);

create table messages (
  id bigserial primary key,
  contact_id integer not null references contacts (id) on delete cascade,
  direction text not null check (direction in ('inbound', 'outbound')),
  author text not null check (author in ('customer', 'bot', 'staff', 'system')),
  message_type text not null,
  body_text text not null default '',
  payload jsonb,
  whatsapp_message_id text unique,
  delivery_status text not null default 'pending'
    check (delivery_status in ('received', 'pending', 'sent', 'delivered', 'read', 'failed')),
  error_detail text,
  created_at timestamptz not null default now()
);
create index messages_by_contact_and_time on messages (contact_id, created_at, id);

create table drafts (
  id serial primary key,
  contact_id integer not null references contacts (id) on delete cascade,
  kind text not null check (kind in ('reply', 'follow_up')),
  body_text text not null,
  pending_actions jsonb not null default '[]',
  status text not null default 'pending' check (status in ('pending', 'sent', 'discarded', 'superseded')),
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index drafts_pending_by_contact on drafts (contact_id) where status = 'pending';

create table quotes (
  id serial primary key,
  contact_id integer not null references contacts (id) on delete cascade,
  quote_kind text not null check (quote_kind in ('room_stay', 'event')),
  room_type_id integer references room_types (id),
  rooms_count integer,
  check_in_date date,
  check_out_date date,
  adults integer,
  children integer,
  event_space_id integer references event_spaces (id),
  event_date date,
  event_slot text check (event_slot in ('full_day', 'morning', 'evening')),
  guest_count integer,
  catering_package_id integer references catering_packages (id),
  line_items jsonb not null,
  list_total_rupees integer not null check (list_total_rupees > 0),
  floor_total_rupees integer not null check (floor_total_rupees > 0),
  offered_total_rupees integer not null check (offered_total_rupees > 0),
  discount_allowed boolean not null,
  concessions_made integer not null default 0,
  created_at timestamptz not null default now(),
  check (floor_total_rupees <= list_total_rupees),
  check (offered_total_rupees between floor_total_rupees and list_total_rupees),
  check (
    (quote_kind = 'room_stay' and room_type_id is not null and rooms_count >= 1
      and check_in_date is not null and check_out_date > check_in_date and adults >= 1 and children >= 0)
    or
    (quote_kind = 'event' and event_space_id is not null and event_date is not null
      and event_slot is not null and guest_count >= 1 and catering_package_id is not null)
  )
);
create index quotes_by_contact on quotes (contact_id, created_at desc);

create table bookings (
  id serial primary key,
  contact_id integer references contacts (id) on delete set null,
  quote_id integer references quotes (id),
  booking_kind text not null check (booking_kind in ('room_stay', 'event')),
  source text not null check (source in ('whatsapp_agent', 'staff', 'blocked')),
  status text not null check (status in ('held', 'payment_received', 'confirmed', 'cancelled', 'expired')),
  guest_name text not null,
  room_type_id integer references room_types (id),
  rooms_count integer,
  check_in_date date,
  check_out_date date,
  adults integer,
  children integer,
  event_space_id integer references event_spaces (id),
  event_date date,
  event_slot text check (event_slot in ('full_day', 'morning', 'evening')),
  guest_count integer,
  catering_package_id integer references catering_packages (id),
  total_rupees integer not null default 0 check (total_rupees >= 0),
  advance_rupees integer not null default 0 check (advance_rupees >= 0),
  perks_promised text[] not null default '{}',
  notes text not null default '',
  hold_expires_at timestamptz,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  check (advance_rupees <= total_rupees),
  check (status <> 'held' or hold_expires_at is not null),
  check (
    (booking_kind = 'room_stay' and room_type_id is not null and rooms_count >= 1
      and check_in_date is not null and check_out_date > check_in_date)
    or
    (booking_kind = 'event' and event_space_id is not null and event_date is not null and event_slot is not null)
  )
);
create index bookings_rooms_by_dates on bookings (room_type_id, check_in_date, check_out_date)
  where booking_kind = 'room_stay' and status in ('held', 'payment_received', 'confirmed');
create index bookings_events_by_date on bookings (event_space_id, event_date)
  where booking_kind = 'event' and status in ('held', 'payment_received', 'confirmed');

create table payments (
  id serial primary key,
  booking_id integer not null references bookings (id) on delete cascade,
  provider text not null check (provider in ('razorpay_link', 'whatsapp_native', 'manual')),
  reference_id text not null unique,
  provider_object_id text,
  amount_rupees integer not null check (amount_rupees > 0),
  status text not null check (status in ('created', 'paid', 'failed', 'expired', 'cancelled')),
  payment_url text,
  raw_last_event jsonb,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index payments_by_booking on payments (booking_id);
create index payments_by_provider_object on payments (provider_object_id);

create table site_visits (
  id serial primary key,
  contact_id integer not null references contacts (id) on delete cascade,
  visit_type text not null check (visit_type in ('site_visit', 'phone_call')),
  scheduled_for timestamptz not null,
  notes text not null default '',
  status text not null check (status in ('scheduled', 'confirmed', 'reschedule_requested', 'completed', 'cancelled')),
  created_at timestamptz not null default now()
);

create table team_alerts (
  id serial primary key,
  alert_type text not null,
  title text not null,
  details text not null,
  contact_id integer references contacts (id) on delete set null,
  delivery_summary text not null default '',
  created_at timestamptz not null default now()
);

create table scheduled_jobs (
  id bigserial primary key,
  job_type text not null
    check (job_type in ('agent_reply', 'follow_up', 'hold_expiry', 'check_in_reminder', 'visit_reminder')),
  contact_id integer references contacts (id) on delete cascade,
  reference_id integer,
  run_at timestamptz not null,
  payload jsonb not null default '{}',
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed', 'cancelled')),
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index scheduled_jobs_due on scheduled_jobs (run_at) where status = 'pending';
create unique index one_pending_agent_reply_per_contact on scheduled_jobs (contact_id)
  where job_type = 'agent_reply' and status = 'pending';

create table processed_webhook_events (
  provider text not null,
  event_id text not null,
  received_at timestamptz not null default now(),
  primary key (provider, event_id)
);
`,
  },
  {
    name: "002_minimum_rooms_for_discount",
    sql: `
alter table price_overrides
  add column min_rooms_for_discount integer not null default 1 check (min_rooms_for_discount >= 1);
`,
  },
  {
    name: "003_offers_the_guest_has_seen",
    sql: `
alter table quotes
  add column sent_offer_rupees integer,
  add column sent_concessions integer not null default 0;
update quotes set sent_offer_rupees = offered_total_rupees, sent_concessions = concessions_made;
`,
  },
];

export async function runMigrations(database: Database): Promise<string[]> {
  await database.query(`
    create table if not exists schema_migrations (
      name text primary key,
      applied_at timestamptz not null default now()
    )`);
  const appliedRows = await database.query<{ name: string }>("select name from schema_migrations");
  const alreadyApplied = new Set(appliedRows.rows.map((row) => row.name));
  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (alreadyApplied.has(migration.name)) continue;
    await database.withTransaction(async (transaction) => {
      await transaction.query(migration.sql);
      await transaction.query("insert into schema_migrations (name) values ($1)", [migration.name]);
    });
    newlyApplied.push(migration.name);
  }
  return newlyApplied;
}
