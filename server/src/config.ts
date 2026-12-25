import { existsSync } from "node:fs";
import { z } from "zod";

/** Treats empty strings from .env files as "not set". */
function emptyToUndefined(value: unknown): unknown {
  return typeof value === "string" && value.trim() === "" ? undefined : value;
}

const optionalNonEmptyString = z.preprocess(emptyToUndefined, z.string().optional());

/** The AI services the bot can use. Groq and OpenRouter speak the OpenAI chat format, Anthropic is Claude. */
export const AI_PROVIDERS = ["anthropic", "groq", "openrouter"] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

const environmentSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  PUBLIC_BASE_URL: optionalNonEmptyString,
  ADMIN_PASSWORD: z.string().min(10, "ADMIN_PASSWORD must be at least 10 characters"),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),

  WHATSAPP_MODE: z.enum(["simulator", "cloud_api"]).default("simulator"),
  WHATSAPP_ACCESS_TOKEN: optionalNonEmptyString,
  WHATSAPP_PHONE_NUMBER_ID: optionalNonEmptyString,
  WHATSAPP_APP_SECRET: optionalNonEmptyString,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: optionalNonEmptyString,
  WHATSAPP_GRAPH_API_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/, "WHATSAPP_GRAPH_API_VERSION must look like v25.0")
    .default("v25.0"),

  AI_PROVIDER: z.preprocess(emptyToUndefined, z.enum(AI_PROVIDERS).default("anthropic")),
  AI_FALLBACK_PROVIDER: z.preprocess(emptyToUndefined, z.enum([...AI_PROVIDERS, "none"]).default("none")),

  ANTHROPIC_API_KEY: optionalNonEmptyString,
  ANTHROPIC_MODEL: z.string().min(1).default("claude-sonnet-5-5"),
  ANTHROPIC_EFFORT: z.enum(["low", "medium", "high"]).default("medium"),

  GROQ_API_KEY: optionalNonEmptyString,
  GROQ_MODEL: z.preprocess(emptyToUndefined, z.string().min(1).default("openai/gpt-oss-120b")),
  GROQ_EXTRA_MODELS: z.preprocess(emptyToUndefined, z.string().default("qwen/qwen3.8-27b,openai/gpt-oss-20b")),
  GROQ_REASONING_EFFORT: z.preprocess(emptyToUndefined, z.enum(["low", "medium", "high"]).default("medium")),

  OPENROUTER_API_KEY: optionalNonEmptyString,
  OPENROUTER_MODEL: z.preprocess(emptyToUndefined, z.string().min(1).default("google/gemma-4-31b-it:free")),
  OPENROUTER_DATA_COLLECTION: z.preprocess(emptyToUndefined, z.enum(["deny", "allow"]).default("deny")),

  RAZORPAY_KEY_ID: optionalNonEmptyString,
  RAZORPAY_KEY_SECRET: optionalNonEmptyString,
  RAZORPAY_WEBHOOK_SECRET: optionalNonEmptyString,

  SCHEDULER_POLL_INTERVAL_MS: z.coerce.number().int().min(250).default(2000),
});

export interface AppConfig {
  environment: "development" | "production" | "test";
  port: number;
  databaseUrl: string;
  publicBaseUrl: string | null;
  adminPassword: string;
  sessionSecret: string;
  whatsApp: {
    mode: "simulator" | "cloud_api";
    accessToken: string | null;
    phoneNumberId: string | null;
    appSecret: string | null;
    webhookVerifyToken: string | null;
    graphApiVersion: string;
  };
  ai: {
    provider: AiProviderName;
    fallbackProvider: AiProviderName | null;
  };
  anthropic: {
    apiKey: string | null;
    model: string;
    effort: "low" | "medium" | "high";
  };
  groq: {
    apiKey: string | null;
    model: string;
    /** Tried in this order when the main model fails. Groq limits each model separately, so each one adds its own free quota. */
    extraModels: string[];
    /** How much the model thinks before answering. Higher follows rules better but uses more tokens and time. */
    reasoningEffort: "low" | "medium" | "high";
  };
  openRouter: {
    apiKey: string | null;
    model: string;
    dataCollection: "deny" | "allow";
  };
  razorpay: {
    keyId: string | null;
    keySecret: string | null;
    webhookSecret: string | null;
  };
  schedulerPollIntervalMilliseconds: number;
}

export class ConfigurationError extends Error {}

export function loadDotEnvFileIfPresent(filePath = ".env"): void {
  if (existsSync(filePath)) {
    process.loadEnvFile(filePath);
  }
}

/** "a, b" as a list without repeats. "none" means no models. */
function parseModelList(value: string): string[] {
  const models = value.split(",").map((model) => model.trim());
  return [...new Set(models)].filter((model) => model !== "" && model !== "none");
}

export function parseConfig(environment: NodeJS.ProcessEnv): AppConfig {
  const parsed = environmentSchema.safeParse(environment);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
    throw new ConfigurationError(`Invalid environment configuration:\n- ${problems.join("\n- ")}`);
  }
  const values = parsed.data;

  if (values.PUBLIC_BASE_URL !== undefined) {
    try {
      new URL(values.PUBLIC_BASE_URL);
    } catch {
      throw new ConfigurationError("PUBLIC_BASE_URL must be a full URL such as https://bot.example.com");
    }
  }

  if (values.WHATSAPP_MODE === "cloud_api") {
    const missingWhatsAppSettings = (
      [
        "WHATSAPP_ACCESS_TOKEN",
        "WHATSAPP_PHONE_NUMBER_ID",
        "WHATSAPP_APP_SECRET",
        "WHATSAPP_WEBHOOK_VERIFY_TOKEN",
      ] as const
    ).filter((name) => values[name] === undefined);
    if (missingWhatsAppSettings.length > 0) {
      throw new ConfigurationError(
        `WHATSAPP_MODE=cloud_api needs these settings: ${missingWhatsAppSettings.join(", ")}`,
      );
    }
  }

  if (values.AI_FALLBACK_PROVIDER === values.AI_PROVIDER) {
    throw new ConfigurationError(
      `AI_FALLBACK_PROVIDER must be a different service from AI_PROVIDER (both are "${values.AI_PROVIDER}"). Use "none" for no fallback.`,
    );
  }

  const razorpayValues = [values.RAZORPAY_KEY_ID, values.RAZORPAY_KEY_SECRET, values.RAZORPAY_WEBHOOK_SECRET];
  const razorpayValuesSet = razorpayValues.filter((value) => value !== undefined).length;
  if (razorpayValuesSet !== 0 && razorpayValuesSet !== razorpayValues.length) {
    throw new ConfigurationError(
      "Set all three of RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET, or none of them.",
    );
  }

  return {
    environment: values.NODE_ENV,
    port: values.PORT,
    databaseUrl: values.DATABASE_URL,
    publicBaseUrl: values.PUBLIC_BASE_URL ?? null,
    adminPassword: values.ADMIN_PASSWORD,
    sessionSecret: values.SESSION_SECRET,
    whatsApp: {
      mode: values.WHATSAPP_MODE,
      accessToken: values.WHATSAPP_ACCESS_TOKEN ?? null,
      phoneNumberId: values.WHATSAPP_PHONE_NUMBER_ID ?? null,
      appSecret: values.WHATSAPP_APP_SECRET ?? null,
      webhookVerifyToken: values.WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? null,
      graphApiVersion: values.WHATSAPP_GRAPH_API_VERSION,
    },
    ai: {
      provider: values.AI_PROVIDER,
      fallbackProvider: values.AI_FALLBACK_PROVIDER === "none" ? null : values.AI_FALLBACK_PROVIDER,
    },
    anthropic: {
      apiKey: values.ANTHROPIC_API_KEY ?? null,
      model: values.ANTHROPIC_MODEL,
      effort: values.ANTHROPIC_EFFORT,
    },
    groq: {
      apiKey: values.GROQ_API_KEY ?? null,
      model: values.GROQ_MODEL,
      extraModels: parseModelList(values.GROQ_EXTRA_MODELS).filter((model) => model !== values.GROQ_MODEL),
      reasoningEffort: values.GROQ_REASONING_EFFORT,
    },
    openRouter: {
      apiKey: values.OPENROUTER_API_KEY ?? null,
      model: values.OPENROUTER_MODEL,
      dataCollection: values.OPENROUTER_DATA_COLLECTION,
    },
    razorpay: {
      keyId: values.RAZORPAY_KEY_ID ?? null,
      keySecret: values.RAZORPAY_KEY_SECRET ?? null,
      webhookSecret: values.RAZORPAY_WEBHOOK_SECRET ?? null,
    },
    schedulerPollIntervalMilliseconds: values.SCHEDULER_POLL_INTERVAL_MS,
  };
}
