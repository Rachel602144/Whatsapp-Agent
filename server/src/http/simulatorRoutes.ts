import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import type { AppContext } from "../appContext.js";
import { queryOptionalRow } from "../db/database.js";
import { listRecentMessages } from "../domain/messages.js";
import { runPendingJobsNow } from "../jobs/jobQueue.js";
import { findPayment } from "../payments/paymentService.js";
import { processRazorpayPaymentLinkEvent } from "../payments/razorpayWebhookHandler.js";
import { processWhatsAppWebhookPayload } from "../whatsapp/inboundProcessor.js";
import { HttpError, parseIdParameter, parseRequestBody } from "./httpErrors.js";

const SIMULATOR_USER_ID_PREFIX = "IN.SIM";
const phoneNumberSchema = z.string().regex(/^\d{10,15}$/, "Use digits with country code, e.g. 919812345678");

const simulatedMessageInput = z
  .object({
    phoneNumber: phoneNumberSchema,
    profileName: z.string().trim().min(1).max(60),
    text: z.string().trim().min(1).max(4000).optional(),
    buttonReply: z.object({ id: z.string().min(1), title: z.string().min(1) }).optional(),
  })
  .refine((input) => Boolean(input.text) !== Boolean(input.buttonReply), "Send either text or a button reply");

function buildSimulatedWebhook(input: z.infer<typeof simulatedMessageInput>, now: Date): unknown {
  const userId = `${SIMULATOR_USER_ID_PREFIX}${input.phoneNumber}`;
  const message: Record<string, unknown> = {
    from: input.phoneNumber,
    from_user_id: userId,
    id: `wamid.SIM.${randomUUID()}`,
    timestamp: String(Math.floor(now.getTime() / 1000)),
  };
  if (input.text) {
    message.type = "text";
    message.text = { body: input.text };
  } else if (input.buttonReply) {
    message.type = "interactive";
    message.interactive = { type: "button_reply", button_reply: input.buttonReply };
  }
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "SIMULATOR",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "SIMULATOR", phone_number_id: "SIMULATOR" },
              contacts: [{ profile: { name: input.profileName }, wa_id: input.phoneNumber, user_id: userId }],
              messages: [message],
            },
          },
        ],
      },
    ],
  };
}

/** Test routes that pretend to be WhatsApp and Razorpay. Only mounted when WHATSAPP_MODE=simulator. */
export function createSimulatorRouter(app: AppContext): Router {
  const router = Router();

  router.post("/messages", async (request, response) => {
    const input = parseRequestBody(simulatedMessageInput, request.body);
    const result = await processWhatsAppWebhookPayload(app, buildSimulatedWebhook(input, app.clock()));
    app.requestImmediateJobProcessing();
    response.json(result);
  });

  router.get("/conversation", async (request, response) => {
    const phoneNumber = phoneNumberSchema.parse(request.query.phoneNumber);
    const contact = await queryOptionalRow<{ id: number; bot_paused: boolean; handoff_open: boolean }>(
      app.database,
      "select id, bot_paused, handoff_open from contacts where phone_number = $1",
      [phoneNumber],
    );
    if (!contact) {
      response.json({ contactId: null, messages: [], openPayments: [], pendingJobs: [] });
      return;
    }
    const [messages, openPayments, pendingJobs, pendingDrafts] = await Promise.all([
      listRecentMessages(app.database, contact.id, 200),
      app.database.query(
        `select p.id, p.provider, p.amount_rupees, p.payment_url, p.booking_id from payments p
         join bookings b on b.id = p.booking_id where b.contact_id = $1 and p.status = 'created' order by p.id`,
        [contact.id],
      ),
      app.database.query(
        "select id, job_type, run_at from scheduled_jobs where contact_id = $1 and status = 'pending' order by run_at",
        [contact.id],
      ),
      app.database.query("select count(*)::integer as count from drafts where contact_id = $1 and status = 'pending'", [contact.id]),
    ]);
    response.json({
      contactId: contact.id,
      botPaused: contact.bot_paused,
      handoffOpen: contact.handoff_open,
      pendingDrafts: pendingDrafts.rows[0]?.count ?? 0,
      messages,
      openPayments: openPayments.rows,
      pendingJobs: pendingJobs.rows,
    });
  });

  router.post("/payments/:paymentId/pay", async (request, response) => {
    const payment = await findPayment(app.database, parseIdParameter(request.params.paymentId));
    if (!payment) throw new HttpError(404, "Payment not found");
    if (payment.status !== "created") throw new HttpError(409, `Payment is ${payment.status}`);
    const amountPaise = payment.amountRupees * 100;

    if (payment.provider === "razorpay_link") {
      // The same event shape Razorpay sends for payment_link.paid, run through the real handler.
      const rawEvent = {
        entity: "event",
        event: "payment_link.paid",
        contains: ["payment_link", "order", "payment"],
        payload: {
          payment_link: { entity: { id: payment.providerObjectId, reference_id: payment.referenceId, amount_paid: amountPaise, status: "paid" } },
          payment: { entity: { id: `pay_SIM${payment.id}`, amount: amountPaise, status: "captured", method: "upi" } },
        },
      };
      const result = await processRazorpayPaymentLinkEvent(
        app,
        { eventId: `evt_SIM_${randomUUID()}`, event: "payment_link.paid", paymentLinkId: payment.providerObjectId, referenceId: payment.referenceId, amountPaidPaise: amountPaise, paymentId: `pay_SIM${payment.id}` },
        rawEvent,
      );
      response.json({ result });
      return;
    }
    if (payment.provider === "whatsapp_native") {
      // The payment status webhook shape from Meta's India Payments API docs.
      const result = await processWhatsAppWebhookPayload(app, {
        object: "whatsapp_business_account",
        entry: [
          {
            id: "SIMULATOR",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { display_phone_number: "SIMULATOR", phone_number_id: "SIMULATOR" },
                  statuses: [
                    {
                      id: `wamid.SIM.${randomUUID()}`,
                      type: "payment",
                      status: "captured",
                      timestamp: String(Math.floor(app.clock().getTime() / 1000)),
                      payment: {
                        reference_id: payment.referenceId,
                        amount: { value: amountPaise, offset: 100 },
                        currency: "INR",
                        transaction: { id: `order_SIM${payment.id}`, pg_transaction_id: `pay_SIM${payment.id}`, type: "razorpay", status: "success", method: { type: "upi" } },
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      response.json({ result });
      return;
    }
    throw new HttpError(400, "Manual payments are recorded from the Bookings page");
  });

  router.post("/run-jobs-now", async (request, response) => {
    const { contactId } = parseRequestBody(z.object({ contactId: z.number().int().nullable().default(null) }), request.body ?? {});
    const moved = await runPendingJobsNow(app.database, app.clock(), contactId);
    app.requestImmediateJobProcessing();
    response.json({ jobsMovedToNow: moved });
  });

  router.delete("/conversation", async (request, response) => {
    const phoneNumber = phoneNumberSchema.parse(request.query.phoneNumber);
    await app.database.withTransaction(async (transaction) => {
      const contact = await queryOptionalRow<{ id: number }>(
        transaction,
        "select id from contacts where phone_number = $1 and whatsapp_user_id like $2",
        [phoneNumber, `${SIMULATOR_USER_ID_PREFIX}%`],
      );
      if (!contact) return;
      await transaction.query("delete from bookings where contact_id = $1", [contact.id]);
      await transaction.query("delete from contacts where id = $1", [contact.id]);
    });
    response.json({ ok: true });
  });

  return router;
}
