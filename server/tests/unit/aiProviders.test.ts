import { describe, expect, it } from "vitest";
import { createFallbackLlmClient } from "../../src/agent/fallbackLlmClient.js";
import type { LlmClient, LlmRequest, LlmResponse } from "../../src/agent/llmClient.js";
import { createLlmClientFromConfig, describeAiConfiguration } from "../../src/agent/llmClientFactory.js";
import {
  buildChatCompletionRequestBody,
  createOpenAiCompatibleLlmClient,
  fromChatCompletionResponse,
  LlmProviderError,
  parseToolArguments,
  rateLimitWaitMilliseconds,
  removeReasoningText,
  sanitizeToolCallId,
  toChatMessages,
  toChatTools,
  type OpenAiCompatibleProviderSettings,
} from "../../src/agent/openAiCompatibleClient.js";
import { ConfigurationError, parseConfig } from "../../src/config.js";
import { silentLogger } from "../../src/logger.js";

const baseEnvironment = {
  DATABASE_URL: "postgres://localhost/test",
  ADMIN_PASSWORD: "a-long-admin-password",
  SESSION_SECRET: "x".repeat(40),
};

const providerSettings: OpenAiCompatibleProviderSettings = {
  providerName: "groq",
  baseUrl: "https://example.test/openai/v1",
  apiKey: "gsk_test_key",
  model: "openai/gpt-oss-120b",
  outputTokenLimitField: "max_completion_tokens",
  maximumOutputTokens: 1536,
};

const tools: LlmRequest["tools"] = [
  {
    name: "check_room_availability",
    description: "Checks rooms.",
    input_schema: { type: "object", properties: { adults: { type: "integer" } }, required: ["adults"] },
  },
];

function conversationRequest(): LlmRequest {
  return {
    model: "claude-sonnet-5-5",
    max_tokens: 4096,
    system: [
      { type: "text", text: "Stable rules.", cache_control: { type: "ephemeral" } },
      { type: "text", text: "Today is Friday." },
    ],
    tools,
    messages: [
      { role: "user", content: "Room for 2 on 20 Dec?" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private", signature: "sig" },
          { type: "text", text: "Let me check." },
          { type: "tool_use", id: "call_1", name: "check_room_availability", input: { adults: 2 } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: '{"available":true}' },
          { type: "text", text: "Also, is breakfast included?" },
        ],
      },
    ],
    output_config: { effort: "medium" },
  } as LlmRequest;
}

describe("Claude-style request to chat completions", () => {
  it("joins the system blocks, keeps turn order and turns tool results into tool messages", () => {
    const messages = toChatMessages(conversationRequest());
    expect(messages).toEqual([
      { role: "system", content: "Stable rules.\n\nToday is Friday." },
      { role: "user", content: "Room for 2 on 20 Dec?" },
      {
        role: "assistant",
        content: "Let me check.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "check_room_availability", arguments: '{"adults":2}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"available":true}' },
      { role: "user", content: "Also, is breakfast included?" },
    ]);
  });

  it("marks failed tool results and reads array tool content", () => {
    const request = conversationRequest();
    request.messages[2] = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "call_1", is_error: true, content: [{ type: "text", text: '{"error":"bad date"}' }] }],
    };
    const toolMessage = toChatMessages(request).find((message) => message.role === "tool");
    expect(toolMessage).toEqual({ role: "tool", tool_call_id: "call_1", content: 'ERROR: {"error":"bad date"}' });
  });

  it("sends null content when the assistant only called tools", () => {
    const request = conversationRequest();
    request.messages[1] = { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "check_room_availability", input: {} }] };
    const assistant = toChatMessages(request).find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({ role: "assistant", content: null });
  });

  it("maps tools to functions and builds the body with the service's model and token cap", () => {
    expect(toChatTools(tools)).toEqual([
      {
        type: "function",
        function: {
          name: "check_room_availability",
          description: "Checks rooms.",
          parameters: { type: "object", properties: { adults: { type: "integer" } }, required: ["adults"] },
        },
      },
    ]);
    expect(toChatTools([])).toBeUndefined();

    const body = buildChatCompletionRequestBody(conversationRequest(), { ...providerSettings, extraRequestFields: { reasoning_effort: "low" } });
    expect(body.model).toBe("openai/gpt-oss-120b");
    expect(body.max_completion_tokens).toBe(1536);
    expect(body).not.toHaveProperty("max_tokens");
    expect(body.reasoning_effort).toBe("low");
    expect(body).not.toHaveProperty("output_config");
    expect(JSON.stringify(body)).not.toContain("cache_control");

    const smallRequest = { ...conversationRequest(), max_tokens: 300 };
    expect(buildChatCompletionRequestBody(smallRequest, { ...providerSettings, outputTokenLimitField: "max_tokens" }).max_tokens).toBe(300);
  });

  it("passes on a ban on tool calls, so a final answer can be forced", () => {
    expect(buildChatCompletionRequestBody(conversationRequest(), providerSettings)).not.toHaveProperty("tool_choice");
    const noMoreTools = { ...conversationRequest(), tool_choice: { type: "none" as const } };
    expect(buildChatCompletionRequestBody(noMoreTools, providerSettings).tool_choice).toBe("none");
  });
});

describe("chat completions response to Claude-style response", () => {
  it("returns plain text as an end_turn text block", () => {
    const response = fromChatCompletionResponse(
      { id: "abc", choices: [{ message: { content: "Haan ji, room available hai." }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      providerSettings,
    );
    expect(response.stop_reason).toBe("end_turn");
    expect(response.content).toEqual([{ type: "text", text: "Haan ji, room available hai.", citations: null }]);
    expect(response.usage.input_tokens).toBe(10);
  });

  it("turns tool calls into tool_use blocks with parsed input", () => {
    const response = fromChatCompletionResponse(
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: "call.9/x", type: "function", function: { name: "check_room_availability", arguments: '{"adults":2}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
      providerSettings,
    );
    expect(response.stop_reason).toBe("tool_use");
    expect(response.content).toEqual([{ type: "tool_use", id: "call_9_x", name: "check_room_availability", input: { adults: 2 } }]);
  });

  it("strips hidden reasoning so guests never see it", () => {
    expect(removeReasoningText("<think>count rooms</think>Yes, available.")).toBe("Yes, available.");
    expect(removeReasoningText("<think>unfinished reasoning")).toBe("");
    const response = fromChatCompletionResponse(
      { choices: [{ message: { content: "<think>hmm</think>  Hello!" }, finish_reason: "stop" }] },
      providerSettings,
    );
    expect(response.content).toEqual([{ type: "text", text: "Hello!", citations: null }]);
  });

  it("maps finish reasons and keeps unreadable tool arguments visible to the tool", () => {
    expect(fromChatCompletionResponse({ choices: [{ message: { content: "Partial" }, finish_reason: "length" }] }, providerSettings).stop_reason).toBe("max_tokens");
    expect(fromChatCompletionResponse({ choices: [{ message: { content: "No" }, finish_reason: "content_filter" }] }, providerSettings).stop_reason).toBe("refusal");
    expect(parseToolArguments('{"adults":')).toEqual({ unreadable_arguments: '{"adults":' });
    expect(parseToolArguments("")).toEqual({});
    expect(parseToolArguments({ adults: 3 })).toEqual({ adults: 3 });
    expect(sanitizeToolCallId(undefined)).toMatch(/^call_[a-f0-9]{24}$/);
  });

  it("throws on errors and empty replies so the fallback can take over", () => {
    expect(() => fromChatCompletionResponse({ error: { message: "Rate limit exceeded", code: 429 } }, providerSettings)).toThrow(/groq: Rate limit exceeded \[429\]/);
    expect(() => fromChatCompletionResponse({ choices: [{ error: { message: "upstream down" } }] }, providerSettings)).toThrow(/upstream down/);
    expect(() => fromChatCompletionResponse({ choices: [{ message: { content: "x" }, finish_reason: "error" }] }, providerSettings)).toThrow(LlmProviderError);
    expect(() => fromChatCompletionResponse({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }, providerSettings)).toThrow(/empty reply/);
    expect(() => fromChatCompletionResponse({ choices: [{ message: { content: "<think>only thinking" }, finish_reason: "length" }] }, providerSettings)).toThrow(/ran out of output tokens/);
    expect(() => fromChatCompletionResponse({ choices: [] }, providerSettings)).toThrow(/no choices/);
  });
});

describe("HTTP client", () => {
  function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const implementation = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return handler(String(url), init ?? {});
    }) as typeof fetch;
    return { implementation, calls };
  }

  it("posts to /chat/completions with the key and extra headers", async () => {
    const fake = fakeFetch(() => Response.json({ choices: [{ message: { content: "OK" }, finish_reason: "stop" }] }));
    const client = createOpenAiCompatibleLlmClient({ ...providerSettings, baseUrl: "https://example.test/v1/", extraHeaders: { "X-OpenRouter-Title": "Test" }, fetchImplementation: fake.implementation });
    const response = await client.createMessage(conversationRequest());
    expect(response.content).toEqual([{ type: "text", text: "OK", citations: null }]);
    expect(fake.calls[0]!.url).toBe("https://example.test/v1/chat/completions");
    const headers = fake.calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer gsk_test_key");
    expect(headers["X-OpenRouter-Title"]).toBe("Test");
    expect(JSON.parse(String(fake.calls[0]!.init.body)).model).toBe("openai/gpt-oss-120b");
  });

  it("reports HTTP errors with the status and the service's message, never the key", async () => {
    const fake = fakeFetch(() => Response.json({ error: { message: "Rate limit reached for model", type: "tokens" } }, { status: 429 }));
    const client = createOpenAiCompatibleLlmClient({ ...providerSettings, fetchImplementation: fake.implementation });
    const failure = await client.createMessage(conversationRequest()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(LlmProviderError);
    expect((failure as LlmProviderError).httpStatus).toBe(429);
    expect((failure as Error).message).toBe("groq (HTTP 429): Rate limit reached for model");
    expect((failure as Error).message).not.toContain("gsk_test_key");
  });

  it("waits and retries once when the service asks for a short pause", async () => {
    let calls = 0;
    const fake = fakeFetch(() => {
      calls += 1;
      return calls === 1
        ? Response.json({ error: { message: "Rate limit reached on tokens per minute" } }, { status: 429, headers: { "retry-after": "2" } })
        : Response.json({ choices: [{ message: { content: "Done after waiting" }, finish_reason: "stop" }] });
    });
    const sleeps: number[] = [];
    const client = createOpenAiCompatibleLlmClient({
      ...providerSettings,
      maximumRateLimitWaitMilliseconds: 30_000,
      fetchImplementation: fake.implementation,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });
    const response = await client.createMessage(conversationRequest());
    expect(response.content[0]).toMatchObject({ text: "Done after waiting" });
    expect(fake.calls).toHaveLength(2);
    expect(sleeps).toEqual([2500]);
    expect(fake.calls[1]!.init.body).toBe(fake.calls[0]!.init.body);
  });

  it("backs off when the service's hint is too optimistic", async () => {
    let calls = 0;
    const fake = fakeFetch(() => {
      calls += 1;
      return calls <= 2
        ? Response.json({ error: { message: "Rate limit reached on tokens per minute (TPM): Limit 8000, Used 4196, Requested 3813. Please try again in 67.499999ms." } }, { status: 429 })
        : Response.json({ choices: [{ message: { content: "Third time lucky" }, finish_reason: "stop" }] });
    });
    const sleeps: number[] = [];
    const client = createOpenAiCompatibleLlmClient({
      ...providerSettings,
      maximumRateLimitWaitMilliseconds: 60_000,
      fetchImplementation: fake.implementation,
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });
    const response = await client.createMessage(conversationRequest());
    expect(response.content[0]).toMatchObject({ text: "Third time lucky" });
    expect(sleeps).toEqual([1000, 2000]);
  });

  it("fails straight away when the wait is too long, and stops retrying when the wait budget runs out", async () => {
    const sleeps: number[] = [];
    const recordSleep = async (milliseconds: number) => {
      sleeps.push(milliseconds);
    };

    const dailyLimit = fakeFetch(() => Response.json({ error: { message: "Rate limit reached on requests per day" } }, { status: 429, headers: { "retry-after": "3600" } }));
    const tooLong = createOpenAiCompatibleLlmClient({ ...providerSettings, maximumRateLimitWaitMilliseconds: 30_000, fetchImplementation: dailyLimit.implementation, sleep: recordSleep });
    await expect(tooLong.createMessage(conversationRequest())).rejects.toThrow("groq (HTTP 429): Rate limit reached on requests per day");
    expect(dailyLimit.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);

    const alwaysLimited = fakeFetch(() => Response.json({ error: { message: "Please try again in 1.5s." } }, { status: 429 }));
    const budgeted = createOpenAiCompatibleLlmClient({ ...providerSettings, maximumRateLimitWaitMilliseconds: 30_000, fetchImplementation: alwaysLimited.implementation, sleep: recordSleep });
    await expect(budgeted.createMessage(conversationRequest())).rejects.toThrow(/HTTP 429/);
    expect(sleeps).toEqual([2000, 2000, 4000, 8000, 14_000]);
    expect(sleeps.reduce((total, pause) => total + pause, 0)).toBe(30_000);
    expect(alwaysLimited.calls).toHaveLength(6);
  });

  it("reads the wait from the retry-after header or from the message", () => {
    expect(rateLimitWaitMilliseconds("7.66", "")).toBe(7660);
    expect(rateLimitWaitMilliseconds(null, "Please try again in 7.66s. Need more tokens?")).toBe(7660);
    expect(rateLimitWaitMilliseconds("", "Please try again in 2m59.56s.")).toBe(179_560);
    expect(rateLimitWaitMilliseconds(null, "try again in 450ms")).toBe(450);
    expect(rateLimitWaitMilliseconds(null, "Rate limit exceeded")).toBeNull();
  });

  it("reports network failures and invalid JSON", async () => {
    const offline = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    await expect(createOpenAiCompatibleLlmClient({ ...providerSettings, fetchImplementation: offline.implementation }).createMessage(conversationRequest())).rejects.toThrow(
      /groq: could not reach the service \(TypeError: fetch failed\)/,
    );
    const garbled = fakeFetch(() => new Response("<html>oops</html>", { status: 200 }));
    await expect(createOpenAiCompatibleLlmClient({ ...providerSettings, fetchImplementation: garbled.implementation }).createMessage(conversationRequest())).rejects.toThrow(
      /not valid JSON/,
    );
  });
});

describe("fallback", () => {
  const okResponse = { content: [{ type: "text", text: "from fallback" }], stop_reason: "end_turn" } as unknown as LlmResponse;
  const failing: LlmClient = { createMessage: async () => Promise.reject(new Error("groq (HTTP 429): Rate limit reached")) };

  it("uses the main service when it works", async () => {
    let fallbackCalls = 0;
    const main: LlmClient = { createMessage: async () => ({ ...okResponse, content: [{ type: "text", text: "from main" }] }) as unknown as LlmResponse };
    const backup: LlmClient = {
      createMessage: async () => {
        fallbackCalls += 1;
        return okResponse;
      },
    };
    const client = createFallbackLlmClient([{ label: "groq", client: main }, { label: "openrouter", client: backup }], silentLogger);
    const response = await client.createMessage(conversationRequest());
    expect(response.content[0]).toMatchObject({ text: "from main" });
    expect(fallbackCalls).toBe(0);
  });

  it("sends the same request to the fallback when the main service fails", async () => {
    const received: LlmRequest[] = [];
    const backup: LlmClient = {
      createMessage: async (request) => {
        received.push(request);
        return okResponse;
      },
    };
    const client = createFallbackLlmClient([{ label: "groq", client: failing }, { label: "openrouter", client: backup }], silentLogger);
    const response = await client.createMessage(conversationRequest());
    expect(response.content[0]).toMatchObject({ text: "from fallback" });
    expect(received[0]!.messages).toHaveLength(3);
  });

  it("names every failure when all services fail", async () => {
    const alsoFailing: LlmClient = { createMessage: async () => Promise.reject(new Error("openrouter (HTTP 503): no endpoints")) };
    const client = createFallbackLlmClient([{ label: "groq (gpt)", client: failing }, { label: "openrouter (gemma)", client: alsoFailing }], silentLogger);
    await expect(client.createMessage(conversationRequest())).rejects.toThrow(
      "All AI services failed. groq (gpt): groq (HTTP 429): Rate limit reached | openrouter (gemma): openrouter (HTTP 503): no endpoints",
    );
  });
});

describe("AI configuration", () => {
  it("defaults to Claude with no fallback and safe OpenRouter settings", () => {
    const config = parseConfig(baseEnvironment);
    expect(config.ai).toEqual({ provider: "anthropic", fallbackProvider: null });
    expect(config.groq.model).toBe("openai/gpt-oss-120b");
    expect(config.openRouter.model).toBe("google/gemma-4-31b-it:free");
    expect(config.openRouter.dataCollection).toBe("deny");
    expect(describeAiConfiguration(config)).toBe("none");
    expect(createLlmClientFromConfig(config, silentLogger).llmClient).toBeNull();
  });

  it("rejects unknown services and a fallback equal to the main service", () => {
    expect(() => parseConfig({ ...baseEnvironment, AI_PROVIDER: "gemini" })).toThrow(ConfigurationError);
    expect(() => parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", AI_FALLBACK_PROVIDER: "groq" })).toThrow(/must be a different service/);
    expect(parseConfig({ ...baseEnvironment, AI_PROVIDER: "", AI_FALLBACK_PROVIDER: "" }).ai).toEqual({ provider: "anthropic", fallbackProvider: null });
  });

  it("builds Groq with OpenRouter as fallback, with the right request fields for each", async () => {
    const config = parseConfig({
      ...baseEnvironment,
      AI_PROVIDER: "groq",
      AI_FALLBACK_PROVIDER: "openrouter",
      GROQ_API_KEY: "gsk_test",
      GROQ_EXTRA_MODELS: "none",
      OPENROUTER_API_KEY: "sk-or-test",
      PUBLIC_BASE_URL: "https://bot.example.com",
    });
    const sentBodies: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    const fetchImplementation = (async (url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown>, headers: init?.headers as Record<string, string> });
      if (String(url).includes("groq")) return Response.json({ error: { message: "Rate limit reached" } }, { status: 429 });
      return Response.json({ choices: [{ message: { content: "Namaste!" }, finish_reason: "stop" }] });
    }) as typeof fetch;

    const setup = createLlmClientFromConfig(config, silentLogger, { fetchImplementation });
    expect(setup.description).toBe("groq (openai/gpt-oss-120b), fallback openrouter (google/gemma-4-31b-it:free)");
    expect(setup.warnings).toEqual([]);

    const response = await setup.llmClient!.createMessage(conversationRequest());
    expect(response.content[0]).toMatchObject({ text: "Namaste!" });

    const [groqCall, openRouterCall] = sentBodies;
    expect(groqCall!.url).toBe("https://api.groq.com/openai/v1/chat/completions");
    expect(groqCall!.body).toMatchObject({ model: "openai/gpt-oss-120b", reasoning_effort: "medium", max_completion_tokens: 2048 });
    expect(openRouterCall!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(openRouterCall!.body).toMatchObject({ model: "google/gemma-4-31b-it:free", max_tokens: 2048, provider: { data_collection: "deny" } });
    expect(openRouterCall!.headers["HTTP-Referer"]).toBe("https://bot.example.com");
  });

  it("tries Groq's extra models, each with its own free quota, before OpenRouter", async () => {
    const config = parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", AI_FALLBACK_PROVIDER: "openrouter", GROQ_API_KEY: "gsk_test", OPENROUTER_API_KEY: "sk-or-test" });
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImplementation = (async (url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (String(url).includes("groq")) return Response.json({ error: { message: "Daily limit reached. Please try again in 3h2m." } }, { status: 429, headers: { "retry-after": "10920" } });
      return Response.json({ choices: [{ message: { content: "Namaste!" }, finish_reason: "stop" }] });
    }) as typeof fetch;
    const setup = createLlmClientFromConfig(config, silentLogger, { fetchImplementation });
    expect(setup.description).toBe("groq (openai/gpt-oss-120b), fallback groq (qwen/qwen3.8-27b), groq (openai/gpt-oss-20b), openrouter (google/gemma-4-31b-it:free)");
    await setup.llmClient!.createMessage(conversationRequest());
    expect(sentBodies.map((body) => body.model)).toEqual(["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b", "google/gemma-4-31b-it:free"]);
    expect(sentBodies.map((body) => body.reasoning_format)).toEqual([undefined, "hidden", undefined, undefined]);
  });

  it("reads the list of extra Groq models and never repeats the main one", () => {
    const extraModels = (value: string) => parseConfig({ ...baseEnvironment, GROQ_EXTRA_MODELS: value }).groq.extraModels;
    expect(extraModels(" a , b,a,openai/gpt-oss-120b ")).toEqual(["a", "b"]);
    expect(extraModels("none")).toEqual([]);
    expect(extraModels("")).toEqual(["qwen/qwen3.8-27b", "openai/gpt-oss-20b"]);
  });

  it("sends the configured reasoning effort to Groq models that accept it", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const fetchImplementation = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ choices: [{ message: { content: "Hi" }, finish_reason: "stop" }] });
    }) as typeof fetch;
    const low = parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", GROQ_API_KEY: "gsk_test", GROQ_REASONING_EFFORT: "low" });
    await createLlmClientFromConfig(low, silentLogger, { fetchImplementation }).llmClient!.createMessage(conversationRequest());
    const qwen = parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", GROQ_API_KEY: "gsk_test", GROQ_MODEL: "qwen/qwen3.8-27b", GROQ_REASONING_EFFORT: "high" });
    await createLlmClientFromConfig(qwen, silentLogger, { fetchImplementation }).llmClient!.createMessage(conversationRequest());
    expect(sentBodies.map((body) => body.reasoning_effort)).toEqual(["low", "high"]);
    expect(() => parseConfig({ ...baseEnvironment, GROQ_REASONING_EFFORT: "max" })).toThrow(ConfigurationError);
    expect(parseConfig(baseEnvironment).groq.reasoningEffort).toBe("medium");
  });

  it("does not send reasoning_effort to Groq models that would reject it", async () => {
    const config = parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", GROQ_API_KEY: "gsk_test", GROQ_MODEL: "llama-3.3-70b-versatile" });
    let sentBody: Record<string, unknown> = {};
    const fetchImplementation = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ choices: [{ message: { content: "Hi" }, finish_reason: "stop" }] });
    }) as typeof fetch;
    await createLlmClientFromConfig(config, silentLogger, { fetchImplementation }).llmClient!.createMessage(conversationRequest());
    expect(sentBody).not.toHaveProperty("reasoning_effort");
  });

  it("warns about missing keys and risky data settings, and still runs on what is available", () => {
    const missingFallbackKey = createLlmClientFromConfig(
      parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", AI_FALLBACK_PROVIDER: "openrouter", GROQ_API_KEY: "gsk_test", GROQ_EXTRA_MODELS: "none" }),
      silentLogger,
    );
    expect(missingFallbackKey.llmClient).not.toBeNull();
    expect(missingFallbackKey.description).toBe("groq (openai/gpt-oss-120b)");
    expect(missingFallbackKey.warnings).toEqual(["OPENROUTER_API_KEY is not set, so openrouter can't be used as the fallback AI service."]);

    const fallbackOnly = createLlmClientFromConfig(
      parseConfig({ ...baseEnvironment, AI_PROVIDER: "groq", AI_FALLBACK_PROVIDER: "openrouter", OPENROUTER_API_KEY: "sk-or", OPENROUTER_DATA_COLLECTION: "allow" }),
      silentLogger,
    );
    expect(fallbackOnly.llmClient).not.toBeNull();
    expect(fallbackOnly.description).toBe("openrouter (google/gemma-4-31b-it:free) only (the main service has no key)");
    expect(fallbackOnly.warnings).toHaveLength(2);
    expect(fallbackOnly.warnings[1]).toMatch(/OPENROUTER_DATA_COLLECTION=allow/);
  });
});
