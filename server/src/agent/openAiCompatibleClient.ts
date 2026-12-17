import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import type { LlmClient, LlmRequest, LlmResponse } from "./llmClient.js";

/**
 * A client for services that speak the OpenAI "chat completions" format (Groq, OpenRouter).
 *
 * The rest of the bot is written against Claude's message format, so this file translates in both
 * directions: Claude-style request -> chat completions request, and chat completions response ->
 * Claude-style response. runAgentTurn does not need to know which service answered.
 */

export interface OpenAiCompatibleProviderSettings {
  /** Short name used in logs and error messages, for example "groq". */
  providerName: string;
  /** Base URL without the trailing path, for example https://api.groq.com/openai/v1 */
  baseUrl: string;
  apiKey: string;
  /** The model this service should use. The model named in the request is ignored. */
  model: string;
  /** Groq expects max_completion_tokens, OpenRouter expects max_tokens. */
  outputTokenLimitField: "max_completion_tokens" | "max_tokens";
  /** Upper bound for output tokens per call. Keeps requests inside free-plan per-minute token limits. */
  maximumOutputTokens: number;
  /** Extra fields added to every request body, for example reasoning_effort or provider routing. */
  extraRequestFields?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  timeoutMilliseconds?: number;
  /**
   * Total time one call may spend waiting out "too many requests" answers, retrying with growing pauses.
   * Free plans have per-minute token limits that a multi-step reply can hit. A wait hint longer than this
   * (for example a daily limit) fails straight away so the fallback can answer. 0 = never wait.
   */
  maximumRateLimitWaitMilliseconds?: number;
  /** Tests pass a fake. Production uses the global fetch. */
  fetchImplementation?: typeof fetch;
  /** Tests pass a fake clock. Production waits for real. */
  sleep?: (milliseconds: number) => Promise<void>;
}

/** A failed call to one AI service. The message never contains the API key. */
export class LlmProviderError extends Error {
  constructor(
    readonly providerName: string,
    readonly httpStatus: number | null,
    detail: string,
  ) {
    super(`${providerName}${httpStatus !== null ? ` (HTTP ${httpStatus})` : ""}: ${detail}`);
    this.name = "LlmProviderError";
  }
}

interface ChatToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: unknown };
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ChatTool {
  type: "function";
  function: { name: string; description?: string; parameters: unknown };
}

interface ChatCompletionChoice {
  message?: { content?: unknown; tool_calls?: ChatToolCall[] | null } | null;
  finish_reason?: string | null;
  error?: { message?: unknown; code?: unknown } | null;
}

interface ChatCompletionResponseBody {
  id?: unknown;
  model?: unknown;
  choices?: ChatCompletionChoice[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
  error?: { message?: unknown; code?: unknown } | null;
}

const DEFAULT_TIMEOUT_MILLISECONDS = 60_000;
const MAXIMUM_ERROR_DETAIL_LENGTH = 300;

function textFromBlocks(blocks: ReadonlyArray<{ type: string; text?: unknown }>): string {
  return blocks
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n\n");
}

function systemPromptText(system: LlmRequest["system"]): string {
  if (system === undefined) return "";
  if (typeof system === "string") return system;
  return textFromBlocks(system);
}

function toolResultText(content: Anthropic.Messages.ToolResultBlockParam["content"]): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return textFromBlocks(content as ReadonlyArray<{ type: string; text?: unknown }>);
}

/** Tool call IDs are reused in later requests, so keep them to characters every service accepts. */
export function sanitizeToolCallId(rawId: unknown): string {
  const cleaned = typeof rawId === "string" ? rawId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) : "";
  return cleaned.length > 0 ? cleaned : `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/** Claude-style conversation -> chat completions messages. Tool results become role "tool" messages. */
export function toChatMessages(request: LlmRequest): ChatMessage[] {
  const chatMessages: ChatMessage[] = [];
  const systemText = systemPromptText(request.system);
  if (systemText.trim()) chatMessages.push({ role: "system", content: systemText });

  for (const message of request.messages) {
    if (typeof message.content === "string") {
      chatMessages.push(message.role === "assistant" ? { role: "assistant", content: message.content } : { role: "user", content: message.content });
      continue;
    }

    if (message.role === "assistant") {
      const text = textFromBlocks(message.content as ReadonlyArray<{ type: string; text?: unknown }>);
      const toolCalls = message.content
        .filter((block): block is Anthropic.Messages.ToolUseBlockParam => block.type === "tool_use")
        .map((block) => ({
          id: block.id,
          type: "function" as const,
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        }));
      // Other block types (for example Claude's thinking blocks) mean nothing to these services and are dropped.
      if (toolCalls.length > 0) {
        chatMessages.push({ role: "assistant", content: text || null, tool_calls: toolCalls });
      } else if (text) {
        chatMessages.push({ role: "assistant", content: text });
      }
      continue;
    }

    // A user turn can carry tool results and text. Tool results must come straight after the assistant's tool calls.
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      const resultText = toolResultText(block.content);
      chatMessages.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content: block.is_error ? `ERROR: ${resultText}` : resultText,
      });
    }
    const userText = textFromBlocks(message.content as ReadonlyArray<{ type: string; text?: unknown }>);
    if (userText) chatMessages.push({ role: "user", content: userText });
  }
  return chatMessages;
}

export function toChatTools(tools: LlmRequest["tools"]): ChatTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  const chatTools: ChatTool[] = [];
  for (const tool of tools) {
    if (!("input_schema" in tool)) continue; // Claude's built-in server tools have no equivalent here.
    chatTools.push({
      type: "function",
      function: {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.input_schema,
      },
    });
  }
  return chatTools.length > 0 ? chatTools : undefined;
}

export function buildChatCompletionRequestBody(request: LlmRequest, settings: OpenAiCompatibleProviderSettings): Record<string, unknown> {
  const tools = toChatTools(request.tools);
  const forbidToolCalls = request.tool_choice?.type === "none";
  return {
    model: settings.model,
    messages: toChatMessages(request),
    ...(tools ? { tools } : {}),
    ...(tools && forbidToolCalls ? { tool_choice: "none" } : {}),
    [settings.outputTokenLimitField]: Math.min(request.max_tokens, settings.maximumOutputTokens),
    ...(settings.extraRequestFields ?? {}),
  };
}

/** Some models write their private reasoning inside <think> tags. Guests must never see it. */
export function removeReasoningText(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/i, "")
    .trim();
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

/** Tool arguments arrive as a JSON string. Unreadable arguments are passed on so the tool reports a clear error to the model. */
export function parseToolArguments(rawArguments: unknown): Record<string, unknown> {
  if (rawArguments && typeof rawArguments === "object" && !Array.isArray(rawArguments)) {
    return rawArguments as Record<string, unknown>;
  }
  if (typeof rawArguments !== "string" || rawArguments.trim() === "") return {};
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  return { unreadable_arguments: rawArguments.slice(0, 500) };
}

function errorDetail(error: { message?: unknown; code?: unknown } | null | undefined): string {
  const message = typeof error?.message === "string" ? error.message : "unknown error";
  const code = typeof error?.code === "string" || typeof error?.code === "number" ? ` [${error.code}]` : "";
  return `${message}${code}`.slice(0, MAXIMUM_ERROR_DETAIL_LENGTH);
}

/** Chat completions response -> Claude-style response. Throws when the service reported an error or said nothing. */
export function fromChatCompletionResponse(body: ChatCompletionResponseBody, settings: Pick<OpenAiCompatibleProviderSettings, "providerName" | "model">): LlmResponse {
  if (body.error) throw new LlmProviderError(settings.providerName, null, errorDetail(body.error));
  const choice = body.choices?.[0];
  if (!choice) throw new LlmProviderError(settings.providerName, null, "the response had no choices");
  if (choice.error) throw new LlmProviderError(settings.providerName, null, errorDetail(choice.error));
  if (choice.finish_reason === "error") throw new LlmProviderError(settings.providerName, null, "the model stopped with an error");

  const text = removeReasoningText(contentText(choice.message?.content));
  const toolCalls = (choice.message?.tool_calls ?? []).filter((call) => typeof call.function?.name === "string" && call.function.name !== "");

  const content: unknown[] = [];
  if (text) content.push({ type: "text", text, citations: null });
  for (const call of toolCalls) {
    content.push({
      type: "tool_use",
      id: sanitizeToolCallId(call.id),
      name: call.function!.name,
      input: parseToolArguments(call.function!.arguments),
    });
  }

  if (content.length === 0) {
    const reason = choice.finish_reason === "length" ? "ran out of output tokens before answering" : "returned an empty reply";
    throw new LlmProviderError(settings.providerName, null, reason);
  }

  const stopReason =
    toolCalls.length > 0
      ? "tool_use"
      : choice.finish_reason === "length"
        ? "max_tokens"
        : choice.finish_reason === "content_filter"
          ? "refusal"
          : "end_turn";

  const promptTokens = typeof body.usage?.prompt_tokens === "number" ? body.usage.prompt_tokens : 0;
  const completionTokens = typeof body.usage?.completion_tokens === "number" ? body.usage.completion_tokens : 0;

  // Only the fields runAgentTurn reads are meaningful. The cast mirrors the scripted client used in tests.
  return {
    id: typeof body.id === "string" ? body.id : `chatcmpl_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model: typeof body.model === "string" ? body.model : settings.model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: promptTokens, output_tokens: completionTokens },
  } as unknown as LlmResponse;
}

/**
 * How long a 429 response asks us to wait, in milliseconds, or null when it doesn't say.
 * Groq sends a retry-after header in seconds. Some services only write "try again in 7.66s" in the message.
 */
export function rateLimitWaitMilliseconds(retryAfterHeader: string | null, errorMessage: string): number | null {
  if (retryAfterHeader !== null && retryAfterHeader.trim() !== "") {
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  }
  const match = /try again in (?:(\d+)m)?(\d+(?:\.\d+)?)(ms|s)\b/i.exec(errorMessage);
  if (!match) return null;
  const minutes = match[1] ? Number(match[1]) : 0;
  const amount = Number(match[2]);
  const unitMilliseconds = match[3]!.toLowerCase() === "ms" ? 1 : 1000;
  return Math.ceil(minutes * 60_000 + amount * unitMilliseconds);
}

const realSleep = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/** fetch hides the real reason (DNS, refused connection, timeout) in error.cause, so include it. */
function describeNetworkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause: unknown = error.cause;
  let causeText = "";
  if (cause && typeof cause === "object") {
    const code = "code" in cause && typeof cause.code === "string" ? cause.code : "";
    const message = "message" in cause && typeof cause.message === "string" ? cause.message : "";
    causeText = code || message ? `, ${[code, message].filter(Boolean).join(" ")}` : "";
  }
  return `${error.name}: ${error.message}${causeText}`;
}

async function readErrorDetail(response: Response): Promise<string> {
  const rawBody = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(rawBody) as { error?: { message?: unknown; code?: unknown } | string; message?: unknown };
    if (typeof parsed.error === "string") return parsed.error.slice(0, MAXIMUM_ERROR_DETAIL_LENGTH);
    if (parsed.error) return errorDetail(parsed.error);
    if (typeof parsed.message === "string") return parsed.message.slice(0, MAXIMUM_ERROR_DETAIL_LENGTH);
  } catch {
    // not JSON
  }
  return (rawBody.trim() || response.statusText || "request failed").slice(0, MAXIMUM_ERROR_DETAIL_LENGTH);
}

/** Extra time added to the service's own wait estimate, so the retry lands after the window has reset. */
const RATE_LIMIT_WAIT_MARGIN_MILLISECONDS = 500;

export function createOpenAiCompatibleLlmClient(settings: OpenAiCompatibleProviderSettings): LlmClient {
  const fetchImplementation = settings.fetchImplementation ?? fetch;
  const sleep = settings.sleep ?? realSleep;
  const maximumWait = settings.maximumRateLimitWaitMilliseconds ?? 0;
  const endpoint = `${settings.baseUrl.replace(/\/+$/, "")}/chat/completions`;

  async function send(requestBody: Record<string, unknown>): Promise<Response> {
    try {
      return await fetchImplementation(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${settings.apiKey}`,
          ...(settings.extraHeaders ?? {}),
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(settings.timeoutMilliseconds ?? DEFAULT_TIMEOUT_MILLISECONDS),
      });
    } catch (error) {
      throw new LlmProviderError(settings.providerName, null, `could not reach the service (${describeNetworkError(error)})`.slice(0, MAXIMUM_ERROR_DETAIL_LENGTH));
    }
  }

  return {
    async createMessage(request) {
      const requestBody = buildChatCompletionRequestBody(request, settings);
      let response = await send(requestBody);

      // Per-minute limits: keep retrying with growing pauses until the minute window frees up.
      // The service's own hint can be optimistic (Groq said "67 ms" and refused again), so each pause
      // is at least 1 s, 2 s, 4 s and so on. A hint longer than the budget means a daily limit: fail now.
      let waitedMilliseconds = 0;
      for (let retry = 0; response.status === 429 && maximumWait > 0; retry += 1) {
        const detail = await readErrorDetail(response);
        const hint = rateLimitWaitMilliseconds(response.headers.get("retry-after"), detail);
        const budgetLeft = maximumWait - waitedMilliseconds;
        if (hint === null || hint > maximumWait || budgetLeft <= 0) {
          throw new LlmProviderError(settings.providerName, 429, detail);
        }
        const pause = Math.min(Math.max(hint + RATE_LIMIT_WAIT_MARGIN_MILLISECONDS, 1000 * 2 ** retry), budgetLeft);
        await sleep(pause);
        waitedMilliseconds += pause;
        response = await send(requestBody);
      }

      if (!response.ok) {
        throw new LlmProviderError(settings.providerName, response.status, await readErrorDetail(response));
      }

      let body: ChatCompletionResponseBody;
      try {
        body = (await response.json()) as ChatCompletionResponseBody;
      } catch {
        throw new LlmProviderError(settings.providerName, response.status, "the response was not valid JSON");
      }
      return fromChatCompletionResponse(body, settings);
    },
  };
}
