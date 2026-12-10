import type { AiProviderName, AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { createFallbackLlmClient, type NamedLlmClient } from "./fallbackLlmClient.js";
import { createAnthropicLlmClient, type LlmClient } from "./llmClient.js";
import { createOpenAiCompatibleLlmClient } from "./openAiCompatibleClient.js";

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Output caps per call. Groq's free plan allows 8,000 tokens per minute for openai/gpt-oss-120b,
 * and one bot call already sends about 3,000 to 6,000 tokens of instructions and conversation.
 * A WhatsApp reply needs far less than these caps.
 */
const GROQ_MAXIMUM_OUTPUT_TOKENS = 2048;
const OPENROUTER_MAXIMUM_OUTPUT_TOKENS = 2048;

/**
 * A reply that needs 2 or 3 AI calls can go over Groq's per-minute token limit. Groq then says how
 * many seconds to wait. A per-minute window never needs more than 60 seconds, and waiting is worth it
 * because the fallback's free daily quota is small. Longer waits (daily limit reached) go straight to the fallback.
 */
const GROQ_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS = 60_000;
const OPENROUTER_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS = 10_000;

/** Groq models that accept reasoning_effort low / medium / high. Any other model rejects it with a 400. */
function groqModelAcceptsReasoningEffort(model: string): boolean {
  return model.startsWith("openai/gpt-oss") || model === "qwen/qwen3.8-27b";
}

export const API_KEY_VARIABLE_NAMES: Record<AiProviderName, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

export function isAiProviderConfigured(config: AppConfig, provider: AiProviderName): boolean {
  if (provider === "anthropic") return config.anthropic.apiKey !== null;
  if (provider === "groq") return config.groq.apiKey !== null;
  return config.openRouter.apiKey !== null;
}

export function aiProviderLabel(config: AppConfig, provider: AiProviderName): string {
  if (provider === "anthropic") return `anthropic (${config.anthropic.model})`;
  if (provider === "groq") return `groq (${config.groq.model})`;
  return `openrouter (${config.openRouter.model})`;
}

export interface ProviderClientOptions {
  fetchImplementation?: typeof fetch;
}

/** One service's client, or null when its API key is missing. */
export function buildAiProviderClient(config: AppConfig, provider: AiProviderName, options: ProviderClientOptions = {}): NamedLlmClient | null {
  const label = aiProviderLabel(config, provider);

  if (provider === "anthropic") {
    if (!config.anthropic.apiKey) return null;
    return { label, client: createAnthropicLlmClient(config.anthropic.apiKey) };
  }

  if (provider === "groq") {
    if (!config.groq.apiKey) return null;
    return {
      label,
      client: createOpenAiCompatibleLlmClient({
        providerName: "groq",
        baseUrl: GROQ_BASE_URL,
        apiKey: config.groq.apiKey,
        model: config.groq.model,
        outputTokenLimitField: "max_completion_tokens",
        maximumOutputTokens: GROQ_MAXIMUM_OUTPUT_TOKENS,
        maximumRateLimitWaitMilliseconds: GROQ_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS,
        // "low" saves tokens but made gpt-oss-120b skip quotes and ignore the rules in testing. "medium" is Groq's default.
        extraRequestFields: groqModelAcceptsReasoningEffort(config.groq.model) ? { reasoning_effort: config.groq.reasoningEffort } : {},
        fetchImplementation: options.fetchImplementation,
      }),
    };
  }

  if (!config.openRouter.apiKey) return null;
  return {
    label,
    client: createOpenAiCompatibleLlmClient({
      providerName: "openrouter",
      baseUrl: OPENROUTER_BASE_URL,
      apiKey: config.openRouter.apiKey,
      model: config.openRouter.model,
      outputTokenLimitField: "max_tokens",
      maximumOutputTokens: OPENROUTER_MAXIMUM_OUTPUT_TOKENS,
      maximumRateLimitWaitMilliseconds: OPENROUTER_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS,
      // "deny" = only use providers that don't store or train on the chats.
      extraRequestFields: { provider: { data_collection: config.openRouter.dataCollection } },
      extraHeaders: {
        "X-OpenRouter-Title": "WhatsApp booking agent",
        ...(config.publicBaseUrl ? { "HTTP-Referer": config.publicBaseUrl } : {}),
      },
      fetchImplementation: options.fetchImplementation,
    }),
  };
}

/** One line for logs and the dashboard, for example "groq (openai/gpt-oss-120b), fallback openrouter (...)". */
export function describeAiConfiguration(config: AppConfig): string {
  const mainConfigured = isAiProviderConfigured(config, config.ai.provider);
  const fallbackProvider = config.ai.fallbackProvider;
  const fallbackConfigured = fallbackProvider !== null && isAiProviderConfigured(config, fallbackProvider);
  if (mainConfigured && fallbackConfigured) {
    return `${aiProviderLabel(config, config.ai.provider)}, fallback ${aiProviderLabel(config, fallbackProvider)}`;
  }
  if (mainConfigured) return aiProviderLabel(config, config.ai.provider);
  if (fallbackConfigured) return `${aiProviderLabel(config, fallbackProvider)} only (the main service has no key)`;
  return "none";
}

export interface AiSetup {
  llmClient: LlmClient | null;
  description: string;
  /** Problems worth a log line at startup, for example a missing key. */
  warnings: string[];
}

export function createLlmClientFromConfig(config: AppConfig, logger: Logger, options: ProviderClientOptions = {}): AiSetup {
  const warnings: string[] = [];
  const primary = buildAiProviderClient(config, config.ai.provider, options);
  if (!primary) {
    warnings.push(`${API_KEY_VARIABLE_NAMES[config.ai.provider]} is not set, so the main AI service (${config.ai.provider}) can't be used.`);
  }

  const fallbackProvider = config.ai.fallbackProvider;
  const fallback = fallbackProvider ? buildAiProviderClient(config, fallbackProvider, options) : null;
  if (fallbackProvider && !fallback) {
    warnings.push(`${API_KEY_VARIABLE_NAMES[fallbackProvider]} is not set, so there is no fallback AI service.`);
  }
  if (fallbackProvider === "openrouter" && fallback && config.openRouter.dataCollection === "allow") {
    warnings.push("OPENROUTER_DATA_COLLECTION=allow: OpenRouter may send chats to providers that store or train on them. Use this for testing only.");
  }
  if (config.ai.provider === "openrouter" && primary && config.openRouter.dataCollection === "allow") {
    warnings.push("OPENROUTER_DATA_COLLECTION=allow: OpenRouter may send chats to providers that store or train on them. Use this for testing only.");
  }

  const description = describeAiConfiguration(config);
  if (primary && fallback) return { llmClient: createFallbackLlmClient(primary, fallback, logger), description, warnings };
  if (primary) return { llmClient: primary.client, description, warnings };
  if (fallback) return { llmClient: fallback.client, description, warnings };
  return { llmClient: null, description, warnings };
}
