import { createHmac, timingSafeEqual } from "node:crypto";

function constantTimeEqualHex(expectedHex: string, receivedHex: string): boolean {
  if (!/^[0-9a-f]+$/i.test(receivedHex)) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const received = Buffer.from(receivedHex, "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * Meta signs every webhook with the app secret: header X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(raw body).
 * The check needs the exact raw bytes, not re-serialized JSON.
 */
export function isValidMetaSignature(rawBody: Buffer, signatureHeader: string | undefined, appSecret: string): boolean {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expectedHex = createHmac("sha256", appSecret).update(rawBody).digest("hex");
  return constantTimeEqualHex(expectedHex, signatureHeader.slice("sha256=".length));
}

/** Razorpay signs webhooks with the webhook secret: header X-Razorpay-Signature = HMAC-SHA256(raw body) in hex. */
export function isValidRazorpaySignature(rawBody: Buffer, signatureHeader: string | undefined, webhookSecret: string): boolean {
  if (!signatureHeader) return false;
  const expectedHex = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  return constantTimeEqualHex(expectedHex, signatureHeader.trim());
}
