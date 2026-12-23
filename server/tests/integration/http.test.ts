import { createHmac } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHttpApp } from "../../src/http/createApp.js";
import type { TestHarness } from "./harness.js";
import { createTestHarness, textResponse } from "./harness.js";

describe("HTTP API and webhooks", () => {
  let harness: TestHarness;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    harness = await createTestHarness();
    server = createHttpApp(harness.app, { dashboardDistPath: null }).listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await harness.close();
  });

  async function login(): Promise<string> {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "test-admin-password" }),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("HttpOnly");
    return cookie.split(";")[0]!;
  }

  it("answers Meta's webhook verification handshake only with the right token", async () => {
    const good = await fetch(`${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=12345`);
    expect(good.status).toBe(200);
    expect(await good.text()).toBe("12345");
    const bad = await fetch(`${baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345`);
    expect(bad.status).toBe(403);
  });

  it("rejects unsigned WhatsApp webhooks and accepts signed ones", async () => {
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1",
          changes: [
            {
              field: "messages",
              value: {
                contacts: [{ profile: { name: "Sana" }, wa_id: "919811100000", user_id: "IN.sana" }],
                messages: [{ from: "919811100000", id: "wamid.http.1", timestamp: "1765377000", type: "text", text: { body: "Namaste" } }],
              },
            },
          ],
        },
      ],
    });
    const unsigned = await fetch(`${baseUrl}/webhooks/whatsapp`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    expect(unsigned.status).toBe(401);

    const signature = `sha256=${createHmac("sha256", "test-app-secret").update(body).digest("hex")}`;
    const signed = await fetch(`${baseUrl}/webhooks/whatsapp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": signature },
      body,
    });
    expect(signed.status).toBe(200);
    const stored = await harness.database.query("select body_text from messages");
    expect(stored.rows).toEqual([{ body_text: "Namaste" }]);
  });

  it("rejects badly signed Razorpay webhooks", async () => {
    const body = JSON.stringify({ event: "payment_link.paid", payload: {} });
    const response = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Razorpay-Signature": "deadbeef" },
      body,
    });
    expect(response.status).toBe(401);
    const signature = createHmac("sha256", "rzp-webhook-secret").update(body).digest("hex");
    const signed = await fetch(`${baseUrl}/webhooks/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Razorpay-Signature": signature },
      body,
    });
    expect(signed.status).toBe(200);
  });

  it("protects the dashboard API behind the admin password", async () => {
    expect((await fetch(`${baseUrl}/api/status`)).status).toBe(401);
    const wrong = await fetch(`${baseUrl}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "nope" }) });
    expect(wrong.status).toBe(401);

    const cookie = await login();
    const status = await fetch(`${baseUrl}/api/status`, { headers: { Cookie: cookie } });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ whatsAppMode: "simulator", llmConfigured: true, effectiveMode: "autopilot", usingDemoData: true });
  });

  it("runs a simulated chat end to end through the simulator routes", async () => {
    const cookie = await login();
    const headers = { Cookie: cookie, "Content-Type": "application/json" };
    harness.llm.enqueue(textResponse("Namaste ji! V2 Paradise mein aapka swagat hai 🙏"));
    const sent = await fetch(`${baseUrl}/api/simulator/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ phoneNumber: "919822233344", profileName: "Test Guest", text: "Hello" }),
    });
    expect(sent.status).toBe(200);
    await harness.runDueJobs();

    const conversation = (await (await fetch(`${baseUrl}/api/simulator/conversation?phoneNumber=919822233344`, { headers })).json()) as {
      messages: Array<{ direction: string; bodyText: string }>;
    };
    expect(conversation.messages.map((message) => [message.direction, message.bodyText])).toEqual([
      ["inbound", "Hello"],
      ["outbound", "Namaste ji! V2 Paradise mein aapka swagat hai 🙏"],
    ]);

    const list = (await (await fetch(`${baseUrl}/api/conversations`, { headers })).json()) as Array<{ id: number; last_message_text: string }>;
    expect(list[0]?.last_message_text).toContain("Namaste ji");

    const staffReply = await fetch(`${baseUrl}/api/conversations/${list[0]!.id}/reply`, { method: "POST", headers, body: JSON.stringify({ text: "Main Rohit, manager. Call karun?" }) });
    expect(staffReply.status).toBe(200);

    const reset = await fetch(`${baseUrl}/api/simulator/conversation?phoneNumber=919822233344`, { method: "DELETE", headers });
    expect(reset.status).toBe(200);
    expect((await harness.database.query("select * from contacts where phone_number = '919822233344'")).rows).toHaveLength(0);
  });

  it("validates settings and saves the catalog", async () => {
    const cookie = await login();
    const headers = { Cookie: cookie, "Content-Type": "application/json" };
    const current = (await (await fetch(`${baseUrl}/api/settings`, { headers })).json()) as {
      settings: Record<string, unknown> & { negotiation: { maxDiscountPercent: number } };
      catalog: { roomTypes: Array<Record<string, unknown>>; eventSpaces: unknown[]; cateringPackages: unknown[]; priceOverrides: unknown[] };
    };

    const invalid = await fetch(`${baseUrl}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ ...current.settings, negotiation: { ...current.settings.negotiation, maxDiscountPercent: 90 } }),
    });
    expect(invalid.status).toBe(400);

    const valid = await fetch(`${baseUrl}/api/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ ...current.settings, negotiation: { ...current.settings.negotiation, maxDiscountPercent: 10 } }),
    });
    expect(valid.status).toBe(200);

    const catalog = current.catalog;
    const updatedRooms = catalog.roomTypes.map((room) => (room.name === "Luxury Room" ? { ...room, weekdayRateRupees: 4800 } : room));
    const saved = await fetch(`${baseUrl}/api/catalog`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ ...catalog, roomTypes: [...updatedRooms, { ...updatedRooms[0], id: undefined, name: "Family Suite", sortOrder: 3 }] }),
    });
    expect(saved.status).toBe(200);
    const rooms = await harness.database.query<{ name: string; weekday_rate_rupees: number }>("select name, weekday_rate_rupees from room_types order by id");
    expect(rooms.rows).toEqual([
      { name: "Luxury Room", weekday_rate_rupees: 4800 },
      { name: "Pool Villa", weekday_rate_rupees: 9000 },
      { name: "Family Suite", weekday_rate_rupees: 4800 },
    ]);

    const specialDate = { label: "New Year", appliesTo: "rooms", startDate: "2026-12-31", endDateExclusive: "2027-01-01", rateMultiplier: 2, allowDiscount: true };
    const saveSpecialDate = (fields: Record<string, unknown>) =>
      fetch(`${baseUrl}/api/catalog`, { method: "PUT", headers, body: JSON.stringify({ ...catalog, priceOverrides: [{ ...specialDate, ...fields }] }) });
    const withMinimum = await saveSpecialDate({ minRoomsForDiscount: 4 });
    expect(await withMinimum.json()).toMatchObject({ priceOverrides: [{ allowDiscount: true, minRoomsForDiscount: 4 }] });
    // An older dashboard that doesn't send the field still saves, with no room limit.
    expect(await (await saveSpecialDate({})).json()).toMatchObject({ priceOverrides: [{ minRoomsForDiscount: 1 }] });
    expect((await saveSpecialDate({ minRoomsForDiscount: 0 })).status).toBe(400);
  });
});
