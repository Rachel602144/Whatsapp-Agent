/**
 * npm run ai:check
 *
 * Sends one tiny request to the main AI service and to the fallback, and reports whether each one
 * answered with a tool call (the bot can't work without tool calling). Uses one request per service.
 */
import { loadDotEnvFileIfPresent, parseConfig, type AiProviderName } from "../config.js";
import { API_KEY_VARIABLE_NAMES, aiProviderLabel, buildAiProviderClient } from "./llmClientFactory.js";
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

async function checkService(role: "Main" | "Fallback", provider: AiProviderName): Promise<boolean> {
  loadDotEnvFileIfPresent();
  const config = parseConfig(process.env);
  const label = aiProviderLabel(config, provider);
  const service = buildAiProviderClient(config, provider);
  if (!service) {
    console.log(`${role}: ${label}: SKIPPED, ${API_KEY_VARIABLE_NAMES[provider]} is not set`);
    return false;
  }
  const startedAt = Date.now();
  try {
    const response = await service.client.createMessage(connectionTestRequest(config.anthropic.model));
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    const calledTool = response.content.some((block) => block.type === "tool_use" && block.name === "confirm_connection");
    if (calledTool) {
      console.log(`${role}: ${label}: OK, tool calling works (${seconds} s)`);
      return true;
    }
    console.log(`${role}: ${label}: PROBLEM, it answered (${seconds} s) but did not call the tool. The bot needs tool calling, so pick another model.`);
    return false;
  } catch (error) {
    console.log(`${role}: ${label}: FAILED, ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function main(): Promise<void> {
  loadDotEnvFileIfPresent();
  const config = parseConfig(process.env);
  const mainWorks = await checkService("Main", config.ai.provider);
  if (config.ai.fallbackProvider) {
    await checkService("Fallback", config.ai.fallbackProvider);
  } else {
    console.log("Fallback: none (AI_FALLBACK_PROVIDER is not set)");
  }
  process.exit(mainWorks ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
