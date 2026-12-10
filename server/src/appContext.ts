import type { LlmClient } from "./agent/llmClient.js";
import type { AppConfig } from "./config.js";
import type { Database } from "./db/database.js";
import type { Logger } from "./logger.js";
import type { RazorpayPaymentLinkClient } from "./payments/razorpayPaymentLinks.js";
import type { WhatsAppTransport } from "./whatsapp/transport.js";

/** Everything the app depends on, passed explicitly so tests can swap in fakes. */
export interface AppContext {
  config: AppConfig;
  database: Database;
  transport: WhatsAppTransport;
  llmClient: LlmClient | null;
  razorpayClient: RazorpayPaymentLinkClient | null;
  clock: () => Date;
  logger: Logger;
  /** Asks the job scheduler to check for due jobs now instead of at its next poll. */
  requestImmediateJobProcessing: () => void;
}
