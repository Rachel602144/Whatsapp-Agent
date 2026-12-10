type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, details?: Record<string, unknown>): void;
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

function describeError(value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  return value;
}

function writeLogLine(level: LogLevel, message: string, details?: Record<string, unknown>): void {
  const serializableDetails: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details ?? {})) {
    serializableDetails[key] = describeError(value);
  }
  const line = JSON.stringify({ time: new Date().toISOString(), level, message, ...serializableDetails });
  if (level === "error" || level === "warn") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

export function createConsoleLogger(minimumLevel: LogLevel = "info"): Logger {
  const levelOrder: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
  const shouldLog = (level: LogLevel) => levelOrder[level] >= levelOrder[minimumLevel];
  return {
    debug: (message, details) => shouldLog("debug") && writeLogLine("debug", message, details),
    info: (message, details) => shouldLog("info") && writeLogLine("info", message, details),
    warn: (message, details) => shouldLog("warn") && writeLogLine("warn", message, details),
    error: (message, details) => shouldLog("error") && writeLogLine("error", message, details),
  };
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
