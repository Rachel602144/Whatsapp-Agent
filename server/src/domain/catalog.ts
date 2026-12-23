import type { DatabaseExecutor } from "../db/database.js";

export type EventSlot = "full_day" | "morning" | "evening";
export const EVENT_SLOTS: readonly EventSlot[] = ["full_day", "morning", "evening"];

export interface RoomType {
  id: number;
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
  id: number;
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
  id: number;
  name: string;
  description: string;
  perGuestRateRupees: number;
  minimumGuests: number;
  isActive: boolean;
  sortOrder: number;
}

export interface PriceOverride {
  id: number;
  label: string;
  appliesTo: "rooms" | "event_spaces" | "all";
  startDate: string;
  endDateExclusive: string;
  rateMultiplier: number;
  allowDiscount: boolean;
  /** Room stays on these dates can only be discounted when booking at least this many rooms. 1 means no limit. */
  minRoomsForDiscount: number;
}

export interface Catalog {
  roomTypes: RoomType[];
  eventSpaces: EventSpace[];
  cateringPackages: CateringPackage[];
  priceOverrides: PriceOverride[];
}

interface RoomTypeRow {
  id: number;
  name: string;
  description: string;
  total_rooms: number;
  base_occupancy_adults: number;
  max_adults: number;
  max_children: number;
  weekday_rate_rupees: number;
  weekend_rate_rupees: number;
  extra_adult_rate_rupees: number;
  extra_child_rate_rupees: number;
  photo_urls: string[];
  is_active: boolean;
  sort_order: number;
}

interface EventSpaceRow {
  id: number;
  name: string;
  description: string;
  seating_capacity: number;
  floating_capacity: number;
  full_day_rental_rupees: number;
  half_day_rental_rupees: number;
  photo_urls: string[];
  is_active: boolean;
  sort_order: number;
}

interface CateringPackageRow {
  id: number;
  name: string;
  description: string;
  per_guest_rate_rupees: number;
  minimum_guests: number;
  is_active: boolean;
  sort_order: number;
}

interface PriceOverrideRow {
  id: number;
  label: string;
  applies_to: "rooms" | "event_spaces" | "all";
  start_date: string;
  end_date_exclusive: string;
  rate_multiplier: number;
  allow_discount: boolean;
  min_rooms_for_discount: number;
}

export function mapRoomTypeRow(row: RoomTypeRow): RoomType {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    totalRooms: row.total_rooms,
    baseOccupancyAdults: row.base_occupancy_adults,
    maxAdults: row.max_adults,
    maxChildren: row.max_children,
    weekdayRateRupees: row.weekday_rate_rupees,
    weekendRateRupees: row.weekend_rate_rupees,
    extraAdultRateRupees: row.extra_adult_rate_rupees,
    extraChildRateRupees: row.extra_child_rate_rupees,
    photoUrls: row.photo_urls,
    isActive: row.is_active,
    sortOrder: row.sort_order,
  };
}

export function mapEventSpaceRow(row: EventSpaceRow): EventSpace {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    seatingCapacity: row.seating_capacity,
    floatingCapacity: row.floating_capacity,
    fullDayRentalRupees: row.full_day_rental_rupees,
    halfDayRentalRupees: row.half_day_rental_rupees,
    photoUrls: row.photo_urls,
    isActive: row.is_active,
    sortOrder: row.sort_order,
  };
}

export function mapCateringPackageRow(row: CateringPackageRow): CateringPackage {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    perGuestRateRupees: row.per_guest_rate_rupees,
    minimumGuests: row.minimum_guests,
    isActive: row.is_active,
    sortOrder: row.sort_order,
  };
}

export function mapPriceOverrideRow(row: PriceOverrideRow): PriceOverride {
  return {
    id: row.id,
    label: row.label,
    appliesTo: row.applies_to,
    startDate: row.start_date,
    endDateExclusive: row.end_date_exclusive,
    rateMultiplier: row.rate_multiplier,
    allowDiscount: row.allow_discount,
    minRoomsForDiscount: row.min_rooms_for_discount,
  };
}

export async function loadCatalog(database: DatabaseExecutor, options: { activeOnly: boolean }): Promise<Catalog> {
  const activeFilter = options.activeOnly ? "where is_active" : "";
  const [roomTypes, eventSpaces, cateringPackages, priceOverrides] = await Promise.all([
    database.query<RoomTypeRow>(`select * from room_types ${activeFilter} order by sort_order, id`),
    database.query<EventSpaceRow>(`select * from event_spaces ${activeFilter} order by sort_order, id`),
    database.query<CateringPackageRow>(`select * from catering_packages ${activeFilter} order by sort_order, id`),
    database.query<PriceOverrideRow>("select * from price_overrides order by start_date, id"),
  ]);
  return {
    roomTypes: roomTypes.rows.map(mapRoomTypeRow),
    eventSpaces: eventSpaces.rows.map(mapEventSpaceRow),
    cateringPackages: cateringPackages.rows.map(mapCateringPackageRow),
    priceOverrides: priceOverrides.rows.map(mapPriceOverrideRow),
  };
}

export async function findRoomType(database: DatabaseExecutor, roomTypeId: number): Promise<RoomType | null> {
  const result = await database.query<RoomTypeRow>("select * from room_types where id = $1", [roomTypeId]);
  const row = result.rows[0];
  return row ? mapRoomTypeRow(row) : null;
}

export async function findEventSpace(database: DatabaseExecutor, eventSpaceId: number): Promise<EventSpace | null> {
  const result = await database.query<EventSpaceRow>("select * from event_spaces where id = $1", [eventSpaceId]);
  const row = result.rows[0];
  return row ? mapEventSpaceRow(row) : null;
}

export async function findCateringPackage(database: DatabaseExecutor, packageId: number): Promise<CateringPackage | null> {
  const result = await database.query<CateringPackageRow>("select * from catering_packages where id = $1", [packageId]);
  const row = result.rows[0];
  return row ? mapCateringPackageRow(row) : null;
}

export function describeEventSlot(slot: EventSlot): string {
  switch (slot) {
    case "full_day":
      return "full day";
    case "morning":
      return "morning slot";
    case "evening":
      return "evening slot";
  }
}
