import { describe, expect, it } from "vitest";
import {
  addDays,
  dayOfWeek,
  describeDuration,
  formatDateForGuests,
  isValidDateString,
  isWithinCustomerServiceWindow,
  listNightsOfStay,
  moveOutOfQuietHours,
  parseResortLocalDateTime,
  resortDateAtTime,
  todayInResortTimeZone,
} from "../../src/domain/dates.js";

describe("date helpers", () => {
  it("validates real calendar dates only", () => {
    expect(isValidDateString("2026-12-31")).toBe(true);
    expect(isValidDateString("2027-02-29")).toBe(false);
    expect(isValidDateString("2028-02-29")).toBe(true);
    expect(isValidDateString("2026-13-01")).toBe(false);
    expect(isValidDateString("31-12-2026")).toBe(false);
  });

  it("adds days across month and year boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2027-03-01", -1)).toBe("2027-02-28");
  });

  it("lists the nights of a stay, excluding the check-out date", () => {
    expect(listNightsOfStay("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01"]);
    expect(listNightsOfStay("2026-12-30", "2026-12-30")).toEqual([]);
  });

  it("knows the day of the week", () => {
    expect(dayOfWeek("2026-12-11")).toBe(5); // Friday
    expect(dayOfWeek("2026-12-13")).toBe(0); // Sunday
  });

  it("uses India time for 'today', not UTC", () => {
    // 20:00 UTC on 10 Dec is 01:30 on 11 Dec in India.
    expect(todayInResortTimeZone(new Date("2026-12-10T20:00:00Z"))).toBe("2026-12-11");
    expect(todayInResortTimeZone(new Date("2026-12-10T18:29:00Z"))).toBe("2026-12-10");
  });

  it("parses India local times into exact instants", () => {
    expect(parseResortLocalDateTime("2026-12-14T11:00")?.toISOString()).toBe("2026-12-14T05:30:00.000Z");
    expect(parseResortLocalDateTime("2026-12-14T24:00")).toBeNull();
    expect(parseResortLocalDateTime("2026-02-30T10:00")).toBeNull();
    expect(resortDateAtTime("2026-12-14", 10).toISOString()).toBe("2026-12-14T04:30:00.000Z");
  });

  it("formats dates for guests without shifting the day", () => {
    expect(formatDateForGuests("2027-02-14")).toContain("14");
    expect(formatDateForGuests("2027-02-14")).toContain("Feb");
  });

  it("writes durations the way people say them", () => {
    expect(describeDuration(45)).toBe("45 minutes");
    expect(describeDuration(60)).toBe("1 hour");
    expect(describeDuration(90)).toBe("1 hour 30 minutes");
    expect(describeDuration(1440)).toBe("24 hours");
  });

  it("moves unprompted messages out of night-time quiet hours (9 PM to 9 AM India time)", () => {
    // 1:06 AM India time -> 10:00 AM the same day
    expect(moveOutOfQuietHours(new Date("2026-12-10T19:36:00Z")).toISOString()).toBe("2026-12-11T04:30:00.000Z");
    // 9:30 PM India time -> 10:00 AM the next day
    expect(moveOutOfQuietHours(new Date("2026-12-10T16:00:00Z")).toISOString()).toBe("2026-12-11T04:30:00.000Z");
    // 3:00 PM India time stays
    expect(moveOutOfQuietHours(new Date("2026-12-10T09:30:00Z")).toISOString()).toBe("2026-12-10T09:30:00.000Z");
  });

  it("applies the 24-hour customer service window with a safety margin", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    expect(isWithinCustomerServiceWindow(null, now)).toBe(false);
    expect(isWithinCustomerServiceWindow(new Date("2026-12-09T12:10:00Z"), now)).toBe(true);
    expect(isWithinCustomerServiceWindow(new Date("2026-12-09T12:03:00Z"), now)).toBe(false);
  });
});
