import { describe, expect, it } from "vitest";
import { correctWeekdayNames, detectGuestLanguage, toWhatsAppFormatting } from "../../src/agent/guestText.js";

describe("toWhatsAppFormatting", () => {
  it("turns Markdown bold into WhatsApp bold", () => {
    expect(toWhatsAppFormatting("Total **₹5,500**.")).toBe("Total *₹5,500*.");
  });

  it("leaves WhatsApp bold and plain asterisks alone", () => {
    expect(toWhatsAppFormatting("*Sat 12 Dec* for 2 * 1 night")).toBe("*Sat 12 Dec* for 2 * 1 night");
  });

  it("removes Markdown headings and double-underscore italics", () => {
    expect(toWhatsAppFormatting("## Your stay\n__lovely__ view")).toBe("Your stay\n_lovely_ view");
  });
});

describe("detectGuestLanguage", () => {
  it("spots English", () => {
    expect(detectGuestLanguage("Hi, is a room available for 2 adults from 12 Dec to 13 Dec?")).toBe("english");
    expect(detectGuestLanguage("Can you do it for the weekend?")).toBe("english");
  });

  it("spots Hinglish", () => {
    expect(detectGuestLanguage("12 Dec ke liye room milega?")).toBe("hinglish");
    expect(detectGuestLanguage("Thoda kam karo bhai")).toBe("hinglish");
  });

  it("spots Hindi script", () => {
    expect(detectGuestLanguage("क्या 12 दिसंबर को कमरा मिलेगा?")).toBe("hindi");
  });

  it("does not guess from very short messages", () => {
    expect(detectGuestLanguage("ok")).toBeNull();
    expect(detectGuestLanguage("👍")).toBeNull();
  });
});

describe("correctWeekdayNames", () => {
  const today = "2026-12-17";

  it("fixes a wrong weekday in front of a date", () => {
    expect(correctWeekdayNames("full-day wedding on *Wed 25 Jan 2027*", today)).toBe("full-day wedding on *Mon 25 Jan 2027*");
    expect(correctWeekdayNames("Wednesday, 25 January 2027", today)).toBe("Monday, 25 January 2027");
  });

  it("leaves correct weekdays alone", () => {
    expect(correctWeekdayNames("*Thu 31 Dec → Fri 1 Jan*", today)).toBe("*Thu 31 Dec → Fri 1 Jan*");
    expect(correctWeekdayNames("Sat, 12 Dec, 2026", today)).toBe("Sat, 12 Dec, 2026");
  });

  it("takes a date without a year as its next occurrence", () => {
    expect(correctWeekdayNames("Sat 20 Jan", today)).toBe("Wed 20 Jan");
    expect(correctWeekdayNames("Mon 19 Dec", today)).toBe("Sat 19 Dec");
  });

  it("ignores impossible dates and text without dates", () => {
    expect(correctWeekdayNames("Mon 31 Feb 2027", today)).toBe("Mon 31 Feb 2027");
    expect(correctWeekdayNames("Monday is busy", today)).toBe("Monday is busy");
  });
});
