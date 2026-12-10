import { randomUUID } from "node:crypto";
import type { AppContext } from "../../src/appContext.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../../src/agent/llmClient.js";
import { parseConfig } from "../../src/config.js";
import type { Database } from "../../src/db/database.js";
import { createDatabase } from "../../src/db/database.js";
import { runMigrations } from "../../src/db/migrations.js";
import { seedDemoDataIfEmpty } from "../../src/db/seedDemoData.js";
import type { ResortSettings } from "../../src/domain/settings.js";
import { loadSettings, saveSettings } from "../../src/domain/settings.js";
import type { JobScheduler } from "../../src/jobs/scheduler.js";
import { createJobScheduler } from "../../src/jobs/scheduler.js";
import { silentLogger } from "../../src/logger.js";
import { createFakeRazorpayPaymentLinkClient } from "../../src/payments/razorpayPaymentLinks.js";
import { processWhatsAppWebhookPayload } from "../../src/whatsapp/inboundProcessor.js";
import type { SimulatorTransport } from "../../src/whatsapp/transport.js";
import { createSimulatorTransport } from "../../src/whatsapp/transport.js";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://postgres@127.0.0.1:5433/resort_agent_test";

type ScriptStep = LlmResponse | ((request: LlmRequest) => LlmResponse);

/** A fake Claude: returns scripted responses in order and records every request it got. */
export class ScriptedLlmClient implements LlmClient {
  readonly requests: LlmRequest[] = [];
  private readonly steps: ScriptStep[] = [];

  enqueue(...steps: ScriptStep[]): void {
    this.steps.push(...steps);
  }

  get remainingSteps(): number {
    return this.steps.length;
  }

  async createMessage(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(request));
    const step = this.steps.shift();
    if (!step) throw new Error("The scripted LLM ran out of responses");
    return typeof step === "function" ? step(request) : step;
  }
}

let toolUseCounter = 0;

function baseMessage(content: unknown[], stopReason: string): LlmResponse {
  return {
    id: `msg_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model: "scripted-test-model",
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  } as unknown as LlmResponse;
}

export function textResponse(text: string): LlmResponse {
  return baseMessage([{ type: "text", text }], "end_turn");
}

export function toolCallResponse(calls: Array<{ name: string; input: Record<string, unknown> }>, text?: string): LlmResponse {
  const content: unknown[] = text ? [{ type: "text", text }] : [];
  for (const call of calls) {
    toolUseCounter += 1;
    content.push({ type: "tool_use", id: `toolu_${toolUseCounter}`, name: call.name, input: call.input });
  }
  return baseMessage(content, "tool_use");
}

/** Reads the JSON result of the most recent tool call that the agent sent back to the model. */
export function latestToolResult(request: LlmRequest): Record<string, unknown> {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = request.messages[index]!;
    if (message.role !== "user" || typeof message.content === "string") continue;
    const results = message.content.filter((block) => block.type === "tool_result");
    const last = results.at(-1);
    if (last && last.type === "tool_result" && typeof last.content === "string") return JSON.parse(last.content) as Record<string, unknown>;
  }
  throw new Error("No tool result in the request");
}

export interface TestHarness {
  app: AppContext;
  database: Database;
  transport: SimulatorTransport;
  razorpay: ReturnType<typeof createFakeRazorpayPaymentLinkClient>;
  llm: ScriptedLlmClient;
  scheduler: JobScheduler;
  now(): Date;
  setNow(iso: string): void;
  advanceMinutes(minutes: number): void;
  updateSettings(change: (settings: ResortSettings) => void): Promise<void>;
  guestSends(phoneNumber: string, text: string, profileName?: string): Promise<void>;
  guestTapsButton(phoneNumber: string, buttonId: string, buttonTitle: string): Promise<void>;
  runDueJobs(): Promise<number>;
  close(): Promise<void>;
}

/** A fresh database with the demo seed, a simulator WhatsApp, a fake Razorpay, a scripted LLM and a controllable clock. */
export async function createTestHarness(): Promise<TestHarness> {
  const database = createDatabase(TEST_DATABASE_URL);
  await database.query("drop schema public cascade");
  await database.query("create schema public");
  await runMigrations(database);
  await seedDemoDataIfEmpty(database);

  let currentTime = new Date("2026-12-10T14:30:00Z"); // 8:00 PM India time, Thu 10 Dec 2026
  const transport = createSimulatorTransport();
  const razorpay = createFakeRazorpayPaymentLinkClient();
  const llm = new ScriptedLlmClient();
  const config = parseConfig({
    NODE_ENV: "test",
    DATABASE_URL: TEST_DATABASE_URL,
    ADMIN_PASSWORD: "test-admin-password",
    SESSION_SECRET: "s".repeat(48),
    WHATSAPP_APP_SECRET: "test-app-secret",
    WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-me",
    RAZORPAY_KEY_ID: "rzp_test_key",
    RAZORPAY_KEY_SECRET: "rzp_test_secret",
    RAZORPAY_WEBHOOK_SECRET: "rzp-webhook-secret",
  });

  const app: AppContext = {
    config,
    database,
    transport,
    llmClient: llm,
    razorpayClient: razorpay,
    clock: () => new Date(currentTime),
    logger: silentLogger,
    requestImmediateJobProcessing: () => undefined,
  };
  const scheduler = createJobScheduler(app, 60_000);

  const settings = await loadSettings(database);
  settings.automation.mode = "autopilot";
  settings.automation.replyDelaySeconds = 0;
  await saveSettings(database, settings);

  async function deliverWebhook(phoneNumber: string, profileName: string, message: Record<string, unknown>): Promise<void> {
    await processWhatsAppWebhookPayload(app, {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "TEST",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "TEST", phone_number_id: "TEST" },
                contacts: [{ profile: { name: profileName }, wa_id: phoneNumber, user_id: `IN.T${phoneNumber}` }],
                messages: [
                  {
                    from: phoneNumber,
                    from_user_id: `IN.T${phoneNumber}`,
                    id: `wamid.TEST.${randomUUID()}`,
                    timestamp: String(Math.floor(currentTime.getTime() / 1000)),
                    ...message,
                  },
                ],
              },
            },
          ],
        },
      ],
    });
  }

  return {
    app,
    database,
    transport,
    razorpay,
    llm,
    scheduler,
    now: () => new Date(currentTime),
    setNow(iso) {
      currentTime = new Date(iso);
    },
    advanceMinutes(minutes) {
      currentTime = new Date(currentTime.getTime() + minutes * 60_000);
    },
    async updateSettings(change) {
      const current = await loadSettings(database);
      change(current);
      await saveSettings(database, current);
    },
    guestSends(phoneNumber, text, profileName = "Rahul") {
      return deliverWebhook(phoneNumber, profileName, { type: "text", text: { body: text } });
    },
    guestTapsButton(phoneNumber, buttonId, buttonTitle) {
      return deliverWebhook(phoneNumber, "Rahul", { type: "interactive", interactive: { type: "button_reply", button_reply: { id: buttonId, title: buttonTitle } } });
    },
    async runDueJobs() {
      let total = 0;
      for (let pass = 0; pass < 20; pass += 1) {
        const handled = await scheduler.runOnce();
        total += handled;
        if (handled === 0) break;
      }
      return total;
    },
    async close() {
      await scheduler.stop();
      await database.close();
    },
  };
}

/** Text of every message the simulator "sent" to a phone number. */
export function sentTexts(transport: SimulatorTransport, phoneNumber: string): string[] {
  return transport.sentMessages
    .filter((message) => message.recipient.phoneNumber === phoneNumber)
    .map((message) => {
      const body = message.body;
      if (body.type === "text") return body.text.body;
      if (body.type === "interactive") return `[interactive:${body.interactive.type}] ${body.interactive.body.text}`;
      return `[${body.type}]`;
    });
}
