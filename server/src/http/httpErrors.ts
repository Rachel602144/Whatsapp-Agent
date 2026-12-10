import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import type { Logger } from "../logger.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function parseRequestBody<Schema extends z.ZodType>(schema: Schema, body: unknown): z.infer<Schema> {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new HttpError(400, result.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join(" | "));
  }
  return result.data;
}

export function parseIdParameter(value: string | string[] | undefined): number {
  const text = Array.isArray(value) ? value[0] : value;
  if (!text || !/^\d+$/.test(text)) throw new HttpError(400, "Invalid id");
  return Number(text);
}

export function createErrorHandler(logger: Logger) {
  return function handleError(error: unknown, _request: Request, response: Response, _next: NextFunction): void {
    if (error instanceof HttpError) {
      response.status(error.status).json({ error: error.message });
      return;
    }
    const bodyParserError = error as { type?: string; status?: number };
    if (bodyParserError?.type === "entity.parse.failed") {
      response.status(400).json({ error: "Malformed JSON" });
      return;
    }
    logger.error("Unhandled request error", { error });
    response.status(500).json({ error: "Something went wrong. Check the server logs." });
  };
}
