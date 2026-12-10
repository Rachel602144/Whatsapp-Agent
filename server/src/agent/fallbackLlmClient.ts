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
 * Tries the main AI service first. If that call fails for any reason (rate limit, outage, bad reply),
 * the same request goes to the fallback service. Each call is independent, so a conversation can
 * switch services between tool rounds without losing anything.
 */
export function createFallbackLlmClient(primary: NamedLlmClient, fallback: NamedLlmClient, logger: Logger): LlmClient {
  return {
    async createMessage(request) {
      try {
        return await primary.client.createMessage(request);
      } catch (primaryError) {
        logger.warn("Main AI service failed, trying the fallback", {
          mainService: primary.label,
          fallbackService: fallback.label,
          reason: describeFailure(primaryError),
        });
        try {
          return await fallback.client.createMessage(request);
        } catch (fallbackError) {
          throw new Error(
            `Both AI services failed. ${primary.label}: ${describeFailure(primaryError)} | ${fallback.label}: ${describeFailure(fallbackError)}`,
          );
        }
      }
    },
  };
}
