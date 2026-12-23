/**
 * Date helpers. The resort runs on India Standard Time (UTC+05:30, no daylight saving).
 * Stay and event dates are plain "YYYY-MM-DD" strings and never become local-time Dates,
 * so they can't drift across time zones.
 */

export const RESORT_TIME_ZONE = "Asia/Kolkata";
const INDIA_UTC_OFFSET_MINUTES = 5 * 60 + 30;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOCAL_DATE_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export function isValidDateString(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const asUtc = new Date(Date.UTC(year, month - 1, day));
  return asUtc.getUTCFullYear() === year && asUtc.getUTCMonth() === month - 1 && asUtc.getUTCDate() === day;
}

function dateStringToUtcMilliseconds(dateString: string): number {
  if (!isValidDateString(dateString)) {
    throw new Error(`Invalid date "${dateString}". Expected YYYY-MM-DD.`);
  }
  const [year, month, day] = dateString.split("-").map(Number) as [number, number, number];
  return Date.UTC(year, month - 1, day);
}

function utcMillisecondsToDateString(milliseconds: number): string {
  return new Date(milliseconds).toISOString().slice(0, 10);
}

export function addDays(dateString: string, numberOfDays: number): string {
  return utcMillisecondsToDateString(dateStringToUtcMilliseconds(dateString) + numberOfDays * MILLISECONDS_PER_DAY);
}

export function daysBetween(startDate: string, endDate: string): number {
  return Math.round((dateStringToUtcMilliseconds(endDate) - dateStringToUtcMilliseconds(startDate)) / MILLISECONDS_PER_DAY);
}

/** 0 = Sunday ... 6 = Saturday. */
export function dayOfWeek(dateString: string): number {
  return new Date(dateStringToUtcMilliseconds(dateString)).getUTCDay();
}

/** The nights of a stay: each date from check-in up to, not including, check-out. */
export function listNightsOfStay(checkInDate: string, checkOutDate: string): string[] {
  const numberOfNights = daysBetween(checkInDate, checkOutDate);
  if (numberOfNights <= 0) return [];
  return Array.from({ length: numberOfNights }, (_unused, index) => addDays(checkInDate, index));
}

/** Today's date in India, as YYYY-MM-DD. */
export function todayInResortTimeZone(now: Date): string {
  const shifted = new Date(now.getTime() + INDIA_UTC_OFFSET_MINUTES * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

/** Converts "YYYY-MM-DDTHH:mm" in India time into an exact instant. */
export function parseResortLocalDateTime(value: string): Date | null {
  const match = LOCAL_DATE_TIME_PATTERN.exec(value);
  if (!match) return null;
  const datePart = `${match[1]}-${match[2]}-${match[3]}`;
  const hours = Number(match[4]);
  const minutes = Number(match[5]);
  if (!isValidDateString(datePart) || hours > 23 || minutes > 59) return null;
  const utcMilliseconds =
    dateStringToUtcMilliseconds(datePart) + (hours * 60 + minutes - INDIA_UTC_OFFSET_MINUTES) * 60 * 1000;
  return new Date(utcMilliseconds);
}

/** The instant of a given India-time clock reading on a given date. */
export function resortDateAtTime(dateString: string, hours: number, minutes = 0): Date {
  const padded = `${dateString}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  const instant = parseResortLocalDateTime(padded);
  if (!instant) throw new Error(`Invalid resort date/time ${padded}`);
  return instant;
}

const weekdayDateFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "UTC",
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** "Sat, 14 Feb 2027" for a YYYY-MM-DD date. */
export function formatDateForGuests(dateString: string): string {
  return weekdayDateFormatter.format(new Date(dateStringToUtcMilliseconds(dateString)));
}

const resortDateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: RESORT_TIME_ZONE,
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** "Sat, 14 Feb 2027, 11:00 am" in India time. */
export function formatInstantForGuests(instant: Date): string {
  return resortDateTimeFormatter.format(instant);
}

/** Minutes since midnight, India time, at a given instant. */
export function minutesSinceResortMidnight(instant: Date): number {
  const shifted = new Date(instant.getTime() + INDIA_UTC_OFFSET_MINUTES * 60 * 1000);
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

const QUIET_HOURS_START_MINUTES = 21 * 60;
const QUIET_HOURS_END_MINUTES = 9 * 60;
const QUIET_HOURS_RESUME_HOUR = 10;

/**
 * Unprompted messages (follow-ups) must not land between 9 PM and 9 AM India time.
 * Anything scheduled then moves to 10 AM. Replies to a guest's own message are never delayed.
 */
export function moveOutOfQuietHours(instant: Date): Date {
  const minutes = minutesSinceResortMidnight(instant);
  const today = todayInResortTimeZone(instant);
  if (minutes >= QUIET_HOURS_START_MINUTES) return resortDateAtTime(addDays(today, 1), QUIET_HOURS_RESUME_HOUR);
  if (minutes < QUIET_HOURS_END_MINUTES) return resortDateAtTime(today, QUIET_HOURS_RESUME_HOUR);
  return instant;
}

/** WhatsApp lets businesses send free-form messages for 24 hours after the customer's last message. */
export const CUSTOMER_SERVICE_WINDOW_MILLISECONDS = 24 * 60 * 60 * 1000;

export function isWithinCustomerServiceWindow(lastInboundAt: Date | null, now: Date, safetyMarginMinutes = 5): boolean {
  if (!lastInboundAt) return false;
  const elapsed = now.getTime() - lastInboundAt.getTime();
  return elapsed >= 0 && elapsed < CUSTOMER_SERVICE_WINDOW_MILLISECONDS - safetyMarginMinutes * 60 * 1000;
}

/** "45 minutes", "24 hours", "1 hour 30 minutes". */
export function describeDuration(totalMinutes: number): string {
  const count = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"}`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return count(minutes, "minute");
  return minutes === 0 ? count(hours, "hour") : `${count(hours, "hour")} ${count(minutes, "minute")}`;
}
