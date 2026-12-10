import Anthropic from "@anthropic-ai/sdk";

export type LlmRequest = Anthropic.Messages.MessageCreateParamsNonStreaming;
export type LlmResponse = Anthropic.Messages.Message;

/** The one call the agent makes. Tests replace it with a scripted fake. */
export interface LlmClient {
  createMessage(request: LlmRequest): Promise<LlmResponse>;
}

export function createAnthropicLlmClient(apiKey: string): LlmClient {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
  return {
    createMessage: (request) => client.messages.create(request),
  };
}
