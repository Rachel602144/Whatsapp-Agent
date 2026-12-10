import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const SESSION_COOKIE_NAME = "v2p_admin_session";
const SESSION_LIFETIME_MILLISECONDS = 7 * 24 * 60 * 60 * 1000;

function signExpiry(secret: string, expiresAtMilliseconds: number): string {
  return createHmac("sha256", secret).update(`admin-session:${expiresAtMilliseconds}`).digest("hex");
}

export function createSessionToken(secret: string, now: Date): { token: string; expiresAt: Date } {
  const expiresAtMilliseconds = now.getTime() + SESSION_LIFETIME_MILLISECONDS;
  return { token: `${expiresAtMilliseconds}.${signExpiry(secret, expiresAtMilliseconds)}`, expiresAt: new Date(expiresAtMilliseconds) };
}

export function isValidSessionToken(secret: string, token: string | null, now: Date): boolean {
  if (!token) return false;
  const [expiryText, signature] = token.split(".");
  if (!expiryText || !signature || !/^\d+$/.test(expiryText) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  const expiresAtMilliseconds = Number(expiryText);
  if (expiresAtMilliseconds <= now.getTime()) return false;
  const expected = Buffer.from(signExpiry(secret, expiresAtMilliseconds), "hex");
  const received = Buffer.from(signature, "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

export function readCookie(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) {
      try {
        return decodeURIComponent(part.slice(separator + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function passwordsMatch(expected: string, received: string): boolean {
  // Compare fixed-length digests so the check takes the same time whatever the input length.
  const expectedDigest = createHmac("sha256", "password-compare").update(expected).digest();
  const receivedDigest = createHmac("sha256", "password-compare").update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

/** Allows a few login attempts per IP per window, to slow down password guessing. */
export class LoginRateLimiter {
  private readonly attemptsByClient = new Map<string, { count: number; windowStartedAt: number }>();

  constructor(
    private readonly maximumAttempts = 5,
    private readonly windowMilliseconds = 60_000,
  ) {}

  isAllowed(clientKey: string, now: Date): boolean {
    const entry = this.attemptsByClient.get(clientKey);
    if (!entry || now.getTime() - entry.windowStartedAt > this.windowMilliseconds) {
      this.attemptsByClient.set(clientKey, { count: 1, windowStartedAt: now.getTime() });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.maximumAttempts;
  }
}

export function createRequireAdmin(secret: string, clock: () => Date) {
  return function requireAdmin(request: Request, response: Response, next: NextFunction): void {
    const token = readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
    if (!isValidSessionToken(secret, token, clock())) {
      response.status(401).json({ error: "Please log in." });
      return;
    }
    next();
  };
}
