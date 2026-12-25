import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFallbackLlmClient } from "../../src/agent/fallbackLlmClient.js";
import { createOpenAiCompatibleLlmClient, type OpenAiCompatibleProviderSettings } from "../../src/agent/openAiCompatibleClient.js";
import { silentLogger } from "../../src/logger.js";
import { createTestHarness, sentTexts, type TestHarness } from "./harness.js";

interface RecordedRequest {
  path: string;
  authorization: string | undefined;
  body: {
    model: string;
    messages: Array<{ role: string; content: string | null; tool_calls?: Array<{ id: string; function: { name: string } }>; tool_call_id?: string }>;
    tools?: Array<{ type: string; function: { name: string } }>;
    [field: string]: unknown;
  };
}

interface ScriptedReply {
  status: number;
  body: unknown;
}

/** A local stand-in for Groq and OpenRouter: scripted replies per path, every request recorded. */
interface FakeChatServer {
  baseUrl: string;
  requests: RecordedRequest[];
  enqueue(path: string, ...replies: ScriptedReply[]): void;
  close(): Promise<void>;
}

async function startFakeChatServer(): Promise<FakeChatServer> {
  const queues = new Map<string, ScriptedReply[]>();
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((request, response) => {
    let rawBody = "";
    request.on("data", (chunk: Buffer) => {
      rawBody += chunk.toString("utf8");
    });
    request.on("end", () => {
      const path = request.url ?? "";
      requests.push({ path, authorization: request.headers.authorization, body: JSON.parse(rawBody) as RecordedRequest["body"] });
      const reply = queues.get(path)?.shift() ?? { status: 500, body: { error: { message: `no scripted reply for ${path}` } } };
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    enqueue(path, ...replies) {
      queues.set(path, [...(queues.get(path) ?? []), ...replies]);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const GUEST_PHONE = "919800000001";

function groqSettings(baseUrl: string): OpenAiCompatibleProviderSettings {
  return {
    providerName: "groq",
    baseUrl: `${baseUrl}/groq/v1`,
    apiKey: "gsk_fake_key",
    model: "openai/gpt-oss-120b",
    outputTokenLimitField: "max_completion_tokens",
    maximumOutputTokens: 1536,
    extraRequestFields: { reasoning_effort: "low" },
  };
}

function openRouterSettings(baseUrl: string): OpenAiCompatibleProviderSettings {
  return {
    providerName: "openrouter",
    baseUrl: `${baseUrl}/openrouter/v1`,
    apiKey: "sk-or-fake-key",
    model: "google/gemma-4-31b-it:free",
    outputTokenLimitField: "max_tokens",
    maximumOutputTokens: 2048,
    extraRequestFields: { provider: { data_collection: "deny" } },
  };
}

describe("agent running on an OpenAI-compatible service (Groq / OpenRouter)", () => {
  let harness: TestHarness;
  let fake: FakeChatServer;

  beforeEach(async () => {
    harness = await createTestHarness();
    fake = await startFakeChatServer();
  });

  afterEach(async () => {
    await fake.close();
    await harness.close();
  });

  it("runs a real tool round trip and sends the final reply to the guest", async () => {
    harness.app.llmClient = createOpenAiCompatibleLlmClient(groqSettings(fake.baseUrl));
    fake.enqueue(
      "/groq/v1/chat/completions",
      {
        status: 200,
        body: {
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "call_abc",
                    type: "function",
                    function: {
                      name: "check_room_availability",
                      arguments: JSON.stringify({ check_in_date: "2026-12-20", check_out_date: "2026-12-21", adults: 2, chargeable_children: 0 }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        },
      },
      {
        status: 200,
        body: { choices: [{ message: { content: "<think>rooms are free</think>Haan ji! 20 Dec ke liye Luxury Room available hai." }, finish_reason: "stop" }] },
      },
    );

    await harness.guestSends(GUEST_PHONE, "Hi, room for 2 adults on 20 Dec for 1 night?");
    await harness.runDueJobs();

    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual(["Haan ji! 20 Dec ke liye Luxury Room available hai."]);
    expect(fake.requests).toHaveLength(2);

    const [firstCall, secondCall] = fake.requests;
    expect(firstCall!.authorization).toBe("Bearer gsk_fake_key");
    expect(firstCall!.body.model).toBe("openai/gpt-oss-120b");
    expect(firstCall!.body.reasoning_effort).toBe("low");
    expect(firstCall!.body.max_completion_tokens).toBe(1536);
    expect(firstCall!.body.messages[0]!.role).toBe("system");
    expect(firstCall!.body.messages[0]!.content).toContain("V2 Paradise");
    expect(firstCall!.body.tools?.map((tool) => tool.function.name)).toContain("check_room_availability");
    expect(firstCall!.body.tools).toHaveLength(11);
    expect(firstCall!.body.messages.at(-1)).toEqual({ role: "user", content: "Hi, room for 2 adults on 20 Dec for 1 night?" });

    // The second call carries the model's tool call and the real result from the database.
    const assistantTurn = secondCall!.body.messages.find((message) => message.role === "assistant");
    expect(assistantTurn?.tool_calls?.[0]).toMatchObject({ id: "call_abc", function: { name: "check_room_availability" } });
    const toolTurn = secondCall!.body.messages.find((message) => message.role === "tool");
    expect(toolTurn?.tool_call_id).toBe("call_abc");
    expect(toolTurn?.content).toContain("Luxury Room");
    expect(() => JSON.parse(toolTurn!.content!.replace(/^ERROR: /, ""))).not.toThrow();
  });

  it("answers through OpenRouter when Groq is rate limited", async () => {
    harness.app.llmClient = createFallbackLlmClient(
      [
        { label: "groq (openai/gpt-oss-120b)", client: createOpenAiCompatibleLlmClient(groqSettings(fake.baseUrl)) },
        { label: "openrouter (google/gemma-4-31b-it:free)", client: createOpenAiCompatibleLlmClient(openRouterSettings(fake.baseUrl)) },
      ],
      silentLogger,
    );
    fake.enqueue("/groq/v1/chat/completions", { status: 429, body: { error: { message: "Rate limit reached for model openai/gpt-oss-120b", type: "tokens" } } });
    fake.enqueue("/openrouter/v1/chat/completions", { status: 200, body: { choices: [{ message: { content: "Namaste! Main kaise madad karun?" }, finish_reason: "stop" }] } });

    await harness.guestSends(GUEST_PHONE, "Namaste");
    await harness.runDueJobs();

    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual(["Namaste! Main kaise madad karun?"]);
    expect(fake.requests.map((request) => request.path)).toEqual(["/groq/v1/chat/completions", "/openrouter/v1/chat/completions"]);
    const openRouterCall = fake.requests[1]!;
    expect(openRouterCall.authorization).toBe("Bearer sk-or-fake-key");
    expect(openRouterCall.body).toMatchObject({ model: "google/gemma-4-31b-it:free", max_tokens: 2048, provider: { data_collection: "deny" } });
  });

  it("hands the guest to the team when both services keep failing", async () => {
    harness.app.llmClient = createFallbackLlmClient(
      [
        { label: "groq (openai/gpt-oss-120b)", client: createOpenAiCompatibleLlmClient(groqSettings(fake.baseUrl)) },
        { label: "openrouter (google/gemma-4-31b-it:free)", client: createOpenAiCompatibleLlmClient(openRouterSettings(fake.baseUrl)) },
      ],
      silentLogger,
    );
    const rateLimited = { status: 429, body: { error: { message: "Rate limit reached" } } };
    fake.enqueue("/groq/v1/chat/completions", rateLimited, rateLimited, rateLimited);
    fake.enqueue("/openrouter/v1/chat/completions", rateLimited, rateLimited, rateLimited);

    await harness.guestSends(GUEST_PHONE, "Room available kal?");
    await harness.runDueJobs();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      harness.advanceMinutes(5);
      await harness.runDueJobs();
    }

    const contact = await harness.database.query<{ handoff_open: boolean }>("select handoff_open from contacts where phone_number = $1", [GUEST_PHONE]);
    expect(contact.rows[0]?.handoff_open).toBe(true);
    const alerts = await harness.database.query<{ title: string; details: string }>("select title, details from team_alerts where alert_type = 'handoff'");
    expect(alerts.rows.at(-1)?.details).toContain("All AI services failed");
    expect(sentTexts(harness.transport, GUEST_PHONE)).toEqual([]);
  });
});
