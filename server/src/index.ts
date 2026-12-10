import path from "node:path";
import type { AppContext } from "./appContext.js";
import { createLlmClientFromConfig } from "./agent/llmClientFactory.js";
import { loadDotEnvFileIfPresent, parseConfig } from "./config.js";
import { createDatabase } from "./db/database.js";
import { runMigrations } from "./db/migrations.js";
import { seedDemoDataIfEmpty } from "./db/seedDemoData.js";
import { createHttpApp } from "./http/createApp.js";
import { startJobScheduler } from "./jobs/scheduler.js";
import { createConsoleLogger } from "./logger.js";
import { createFakeRazorpayPaymentLinkClient, createRazorpayPaymentLinkClient } from "./payments/razorpayPaymentLinks.js";
import { createCloudApiTransport, createSimulatorTransport } from "./whatsapp/transport.js";

async function main(): Promise<void> {
  loadDotEnvFileIfPresent();
  const config = parseConfig(process.env);
  const logger = createConsoleLogger(config.environment === "development" ? "debug" : "info");

  const database = createDatabase(config.databaseUrl);
  const applied = await runMigrations(database);
  if (applied.length > 0) logger.info("Applied database migrations", { applied });
  if (await seedDemoDataIfEmpty(database)) logger.warn("Seeded DEMO data. Replace the placeholder prices in Settings before going live.");

  const transport =
    config.whatsApp.mode === "cloud_api"
      ? createCloudApiTransport({
          accessToken: config.whatsApp.accessToken!,
          phoneNumberId: config.whatsApp.phoneNumberId!,
          graphApiVersion: config.whatsApp.graphApiVersion,
        })
      : createSimulatorTransport();

  const razorpayClient =
    config.razorpay.keyId && config.razorpay.keySecret
      ? createRazorpayPaymentLinkClient({ keyId: config.razorpay.keyId, keySecret: config.razorpay.keySecret })
      : config.whatsApp.mode === "simulator"
        ? createFakeRazorpayPaymentLinkClient()
        : null;

  const aiSetup = createLlmClientFromConfig(config, logger);
  for (const warning of aiSetup.warnings) logger.warn(warning);

  let wakeScheduler: () => void = () => undefined;
  const app: AppContext = {
    config,
    database,
    transport,
    llmClient: aiSetup.llmClient,
    razorpayClient,
    clock: () => new Date(),
    logger,
    requestImmediateJobProcessing: () => wakeScheduler(),
  };
  if (!app.llmClient) logger.warn("No AI service has a key, so the bot will store messages but cannot reply.");
  if (!razorpayClient) logger.warn("Razorpay is not configured. Payment links cannot be created.");

  const scheduler = await startJobScheduler(app, config.schedulerPollIntervalMilliseconds);
  wakeScheduler = () => scheduler.wake();

  const dashboardDistPath = process.env.DASHBOARD_DIST_PATH ?? path.resolve(process.cwd(), "../dashboard/dist");
  const httpServer = createHttpApp(app, { dashboardDistPath }).listen(config.port, () => {
    logger.info("Server listening", { port: config.port, whatsAppMode: config.whatsApp.mode, ai: aiSetup.description });
  });

  const shutdown = async (signal: string) => {
    logger.info("Shutting down", { signal });
    httpServer.close();
    await scheduler.stop();
    await database.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
