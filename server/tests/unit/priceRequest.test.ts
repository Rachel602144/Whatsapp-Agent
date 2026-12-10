import { describe, expect, it } from "vitest";
import { detectPriceRequest } from "../../src/agent/priceRequest.js";

describe("spotting a guest asking for a lower price", () => {
  const roomOffer = 5500;

  it("catches a named price, in the forms guests actually write", () => {
    expect(detectPriceRequest("Thoda kam karo na, 4500 mein?", roomOffer)).toEqual({ requestedTotalRupees: 4500 });
    expect(detectPriceRequest("Rs. 4,800 final?", roomOffer)).toEqual({ requestedTotalRupees: 4800 });
    expect(detectPriceRequest("4.5k chalega?", roomOffer)).toEqual({ requestedTotalRupees: 4500 });
    expect(detectPriceRequest("budget 4500 hai", roomOffer)).toEqual({ requestedTotalRupees: 4500 });
    expect(detectPriceRequest("₹4500/- mein ho jayega?", roomOffer)).toEqual({ requestedTotalRupees: 4500 });
    expect(detectPriceRequest("1.2 lakh mein ho jayega?", 150_000)).toEqual({ requestedTotalRupees: 120_000 });
  });

  it("catches a discount request without a number", () => {
    expect(detectPriceRequest("bahut mehnga hai", roomOffer)).toEqual({ requestedTotalRupees: null });
    expect(detectPriceRequest("discount milega?", roomOffer)).toEqual({ requestedTotalRupees: null });
    expect(detectPriceRequest("Best price kya hai?", roomOffer)).toEqual({ requestedTotalRupees: null });
  });

  it("ignores messages that are not asking for a discount", () => {
    expect(detectPriceRequest("kam se kam 2 rooms chahiye", roomOffer)).toBeNull();
    expect(detectPriceRequest("Hi, 2 adults ke liye is Saturday 1 night room chahiye", roomOffer)).toBeNull();
    expect(detectPriceRequest("5500 theek hai, book karo", roomOffer)).toBeNull();
    expect(detectPriceRequest("6000 mein milega?", roomOffer)).toBeNull();
    expect(detectPriceRequest("Kal 11 baje site visit kar sakte hain?", roomOffer)).toBeNull();
    expect(detectPriceRequest("Location bhejo", roomOffer)).toBeNull();
    expect(detectPriceRequest("₹800 per plate wala package?", 150_000)).toBeNull();
  });
});
