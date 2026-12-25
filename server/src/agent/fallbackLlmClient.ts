import type { Logger } from "../logger.js";
import type { LlmClient } from "./llmClient.js";

export interface NamedLlmClient {
  /** For example "groq (openai/gpt-oss-120b)". */
  label: string;
  client: LlmClient;
}

function describeFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Tries the AI services in order. If a call fails for any reason (rate limit, outage, bad reply),
 * the same request goes to the next one. Each call is independent, so a conversation can
 * switch services between tool rounds without losing anything.
 */
export function createFallbackLlmClient(services: readonly NamedLlmClient[], logger: Logger): LlmClient {
  return {
    async createMessage(request) {
      const failures: string[] = [];
      for (const [index, service] of services.entries()) {
        try {
          return await service.client.createMessage(request);
        } catch (error) {
          failures.push(`${service.label}: ${describeFailure(error)}`);
          const next = services[index + 1];
          if (next) logger.warn("AI service failed, trying the next one", { failed: service.label, next: next.label, reason: describeFailure(error) });
        }
      }
      throw new Error(`All AI services failed. ${failures.join(" | ")}`);
    },
  };
}
