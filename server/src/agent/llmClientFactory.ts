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
const GROQ_EXTRA_MODEL_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS = 10_000;
const OPENROUTER_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS = 10_000;

/** Groq models that accept reasoning_effort low / medium / high. Any other model rejects it with a 400. */
function groqModelAcceptsReasoningEffort(model: string): boolean {
  return model.startsWith("openai/gpt-oss") || model === "qwen/qwen3.8-27b";
}

function groqReasoningFields(config: AppConfig, model: string): Record<string, unknown> {
  if (!groqModelAcceptsReasoningEffort(model)) return {};
  // "low" saves tokens but made gpt-oss-120b skip quotes and ignore the rules in testing. "medium" is Groq's default.
  const effort = { reasoning_effort: config.groq.reasoningEffort };
  // Qwen needs hidden or parsed reasoning when it calls tools. gpt-oss rejects this field.
  return model.startsWith("qwen/") ? { ...effort, reasoning_format: "hidden" } : effort;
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

function buildGroqClient(config: AppConfig, model: string, maximumWait: number, options: ProviderClientOptions): NamedLlmClient | null {
  if (!config.groq.apiKey) return null;
  return {
    label: `groq (${model})`,
    client: createOpenAiCompatibleLlmClient({
      providerName: "groq",
      baseUrl: GROQ_BASE_URL,
      apiKey: config.groq.apiKey,
      model,
      outputTokenLimitField: "max_completion_tokens",
      maximumOutputTokens: GROQ_MAXIMUM_OUTPUT_TOKENS,
      maximumRateLimitWaitMilliseconds: maximumWait,
      extraRequestFields: groqReasoningFields(config, model),
      fetchImplementation: options.fetchImplementation,
    }),
  };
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

  if (provider === "groq") return buildGroqClient(config, config.groq.model, GROQ_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS, options);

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

/**
 * Every AI service that has a key, in the order they are tried: the main one, Groq's extra models, then the fallback.
 * When Groq itself is the fallback, its extra models come after it.
 */
export function buildAiServices(config: AppConfig, options: ProviderClientOptions = {}): NamedLlmClient[] {
  const providers = [config.ai.provider, ...(config.ai.fallbackProvider ? [config.ai.fallbackProvider] : [])];
  return providers.flatMap((provider) => {
    const service = buildAiProviderClient(config, provider, options);
    if (!service) return [];
    if (provider !== "groq") return [service];
    const extras = config.groq.extraModels.flatMap(
      (model) => buildGroqClient(config, model, GROQ_EXTRA_MODEL_MAXIMUM_RATE_LIMIT_WAIT_MILLISECONDS, options) ?? [],
    );
    return [service, ...extras];
  });
}

/** One line for logs and the dashboard, for example "groq (openai/gpt-oss-120b), fallback openrouter (...)". */
export function describeAiConfiguration(config: AppConfig): string {
  const labels = buildAiServices(config).map((service) => service.label);
  if (labels.length === 0) return "none";
  const [first, ...fallbacks] = labels;
  const description = fallbacks.length > 0 ? `${first}, fallback ${fallbacks.join(", ")}` : first!;
  return isAiProviderConfigured(config, config.ai.provider) ? description : `${description} only (the main service has no key)`;
}

export interface AiSetup {
  llmClient: LlmClient | null;
  description: string;
  /** Problems worth a log line at startup, for example a missing key. */
  warnings: string[];
}

export function createLlmClientFromConfig(config: AppConfig, logger: Logger, options: ProviderClientOptions = {}): AiSetup {
  const warnings: string[] = [];
  const { provider, fallbackProvider } = config.ai;
  if (!isAiProviderConfigured(config, provider)) {
    warnings.push(`${API_KEY_VARIABLE_NAMES[provider]} is not set, so the main AI service (${provider}) can't be used.`);
  }
  if (fallbackProvider && !isAiProviderConfigured(config, fallbackProvider)) {
    warnings.push(`${API_KEY_VARIABLE_NAMES[fallbackProvider]} is not set, so ${fallbackProvider} can't be used as the fallback AI service.`);
  }
  const usesOpenRouter = [provider, fallbackProvider].includes("openrouter") && isAiProviderConfigured(config, "openrouter");
  if (usesOpenRouter && config.openRouter.dataCollection === "allow") {
    warnings.push("OPENROUTER_DATA_COLLECTION=allow: OpenRouter may send chats to providers that store or train on them. Use this for testing only.");
  }

  const services = buildAiServices(config, options);
  const llmClient = services.length > 1 ? createFallbackLlmClient(services, logger) : (services[0]?.client ?? null);
  return { llmClient, description: describeAiConfiguration(config), warnings };
}
