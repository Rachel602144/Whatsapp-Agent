/**
 * npm run ai:check
 *
 * Sends one tiny request to every AI model the bot is set up to use, and reports whether each one
 * answered with a tool call (the bot can't work without tool calling). Uses one request per model.
 */
import { loadDotEnvFileIfPresent, parseConfig } from "../config.js";
import { silentLogger } from "../logger.js";
import type { NamedLlmClient } from "./fallbackLlmClient.js";
import { buildAiServices, createLlmClientFromConfig } from "./llmClientFactory.js";
import type { LlmRequest } from "./llmClient.js";

const connectionTestRequest = (model: string): LlmRequest => ({
  model,
  max_tokens: 512,
  system: 'You are a connection test. Call the confirm_connection tool exactly once with status set to "ok". Do not write anything else.',
  tools: [
    {
      name: "confirm_connection",
      description: "Confirms that the AI service is reachable and can call tools.",
      input_schema: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
    },
  ],
  messages: [{ role: "user", content: "Run the connection test." }],
});

async function checkService(service: NamedLlmClient, model: string): Promise<boolean> {
  const startedAt = Date.now();
  try {
    const response = await service.client.createMessage(connectionTestRequest(model));
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    const calledTool = response.content.some((block) => block.type === "tool_use" && block.name === "confirm_connection");
    if (calledTool) {
      console.log(`${service.label}: OK, tool calling works (${seconds} s)`);
      return true;
    }
    console.log(`${service.label}: PROBLEM, it answered (${seconds} s) but did not call the tool. The bot needs tool calling, so pick another model.`);
    return false;
  } catch (error) {
    console.log(`${service.label}: FAILED, ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function main(): Promise<void> {
  loadDotEnvFileIfPresent();
  const config = parseConfig(process.env);
  createLlmClientFromConfig(config, silentLogger).warnings.forEach((warning) => console.log(`WARNING: ${warning}`));
  const services = buildAiServices(config);
  const results: boolean[] = [];
  for (const service of services) results.push(await checkService(service, config.anthropic.model));
  console.log(`${results.filter(Boolean).length} of ${services.length} AI models work. The bot tries them in this order.`);
  process.exit(results[0] ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
