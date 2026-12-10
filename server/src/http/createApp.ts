import { existsSync } from "node:fs";
import path from "node:path";
import express from "express";
import type { Request, Response } from "express";
import { z } from "zod";
import type { AppContext } from "../appContext.js";
import { parseRazorpayWebhook } from "../payments/razorpayPaymentLinks.js";
import { processRazorpayPaymentLinkEvent } from "../payments/razorpayWebhookHandler.js";
import { processWhatsAppWebhookPayload } from "../whatsapp/inboundProcessor.js";
import {
  createRequireAdmin,
  createSessionToken,
  LoginRateLimiter,
  passwordsMatch,
  readCookie,
  isValidSessionToken,
  SESSION_COOKIE_NAME,
} from "./adminAuth.js";
import { createAdminRouter } from "./adminRoutes.js";
import { createErrorHandler, HttpError, parseRequestBody } from "./httpErrors.js";
import { isValidMetaSignature, isValidRazorpaySignature } from "./signatures.js";
import { createSimulatorRouter } from "./simulatorRoutes.js";

declare module "node:http" {
  interface IncomingMessage {
    rawBody?: Buffer;
  }
}

function headerValue(request: Request, name: string): string | undefined {
  const value = request.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function createHttpApp(app: AppContext, options: { dashboardDistPath: string | null }): express.Express {
  const server = express();
  server.disable("x-powered-by");
  server.set("trust proxy", 1);
  // Keep the exact request bytes: webhook signatures are computed over them.
  server.use(
    express.json({
      limit: "2mb",
      verify: (request, _response, buffer) => {
        request.rawBody = Buffer.from(buffer);
      },
    }),
  );

  server.get("/healthz", (_request, response) => {
    response.json({ ok: true });
  });

  // ---- WhatsApp webhook: verification handshake (GET) and events (POST)
  server.get("/webhooks/whatsapp", (request: Request, response: Response) => {
    const mode = request.query["hub.mode"];
    const token = request.query["hub.verify_token"];
    const challenge = request.query["hub.challenge"];
    const expectedToken = app.config.whatsApp.webhookVerifyToken;
    if (mode === "subscribe" && typeof token === "string" && expectedToken && passwordsMatch(expectedToken, token) && typeof challenge === "string") {
      response.status(200).type("text/plain").send(challenge);
      return;
    }
    response.sendStatus(403);
  });

  server.post("/webhooks/whatsapp", async (request: Request, response: Response) => {
    const appSecret = app.config.whatsApp.appSecret;
    if (!appSecret || !request.rawBody || !isValidMetaSignature(request.rawBody, headerValue(request, "x-hub-signature-256"), appSecret)) {
      app.logger.warn("Rejected WhatsApp webhook with a bad or missing signature");
      response.sendStatus(401);
      return;
    }
    try {
      await processWhatsAppWebhookPayload(app, request.body);
      app.requestImmediateJobProcessing();
      response.sendStatus(200);
    } catch (error) {
      // A non-200 makes Meta retry later, which is what we want if the database was briefly down.
      app.logger.error("Failed to process WhatsApp webhook", { error });
      response.sendStatus(500);
    }
  });

  server.post("/webhooks/razorpay", async (request: Request, response: Response) => {
    const secret = app.config.razorpay.webhookSecret;
    if (!secret || !request.rawBody || !isValidRazorpaySignature(request.rawBody, headerValue(request, "x-razorpay-signature"), secret)) {
      app.logger.warn("Rejected Razorpay webhook with a bad or missing signature");
      response.sendStatus(401);
      return;
    }
    const event = parseRazorpayWebhook(request.body, headerValue(request, "x-razorpay-event-id"));
    if (!event) {
      response.sendStatus(200);
      return;
    }
    try {
      const result = await processRazorpayPaymentLinkEvent(app, event, request.body);
      app.logger.info("Razorpay webhook processed", { event: event.event, result });
      response.sendStatus(200);
    } catch (error) {
      app.logger.error("Failed to process Razorpay webhook", { error });
      response.sendStatus(500);
    }
  });

  // ---- Dashboard API
  const loginLimiter = new LoginRateLimiter();
  const secureCookies = app.config.environment === "production";

  server.post("/api/auth/login", (request: Request, response: Response) => {
    if (!loginLimiter.isAllowed(request.ip ?? "unknown", app.clock())) {
      throw new HttpError(429, "Too many attempts. Wait a minute.");
    }
    const { password } = parseRequestBody(z.object({ password: z.string().min(1).max(200) }), request.body);
    if (!passwordsMatch(app.config.adminPassword, password)) throw new HttpError(401, "Wrong password");
    const { token, expiresAt } = createSessionToken(app.config.sessionSecret, app.clock());
    response.cookie(SESSION_COOKIE_NAME, token, { httpOnly: true, sameSite: "strict", secure: secureCookies, expires: expiresAt, path: "/" });
    response.json({ ok: true });
  });

  server.post("/api/auth/logout", (_request: Request, response: Response) => {
    response.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
    response.json({ ok: true });
  });

  server.get("/api/auth/me", (request: Request, response: Response) => {
    const loggedIn = isValidSessionToken(app.config.sessionSecret, readCookie(request.headers.cookie, SESSION_COOKIE_NAME), app.clock());
    response.json({ loggedIn, whatsAppMode: app.config.whatsApp.mode });
  });

  const requireAdmin = createRequireAdmin(app.config.sessionSecret, app.clock);
  if (app.config.whatsApp.mode === "simulator") {
    server.use("/api/simulator", requireAdmin, createSimulatorRouter(app));
  }
  server.use("/api", requireAdmin, createAdminRouter(app));
  server.use("/api", (_request: Request, response: Response) => {
    response.status(404).json({ error: "Not found" });
  });

  // ---- Dashboard single-page app
  if (options.dashboardDistPath && existsSync(path.join(options.dashboardDistPath, "index.html"))) {
    const distPath = options.dashboardDistPath;
    server.use(express.static(distPath, { index: false, maxAge: "1h" }));
    server.get(/^\/(?!api\/|webhooks\/).*/, (_request: Request, response: Response) => {
      response.sendFile(path.join(distPath, "index.html"));
    });
  } else {
    server.get("/", (_request: Request, response: Response) => {
      response.type("text/plain").send("V2 Paradise WhatsApp agent is running. Build the dashboard (cd dashboard && npm run build) to use the web UI.");
    });
  }

  server.use(createErrorHandler(app.logger));
  return server;
}
