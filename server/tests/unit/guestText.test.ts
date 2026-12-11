import { describe, expect, it } from "vitest";
import { detectGuestLanguage, toWhatsAppFormatting } from "../../src/agent/guestText.js";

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
