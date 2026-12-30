/**
 * Structured logger contract — never emit raw secrets, raw user inputs, or plaintext credentials.
 * Log metadata only (ids, lengths, latencyMs, counts, fingerprinted previews).
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface KernelLogger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function createJsonLogger(opts?: {
  minLevel?: LogLevel;
  write?: (line: string) => void;
}): KernelLogger {
  const minRank = LEVEL_RANK[opts?.minLevel ?? "info"];
  const write = opts?.write ?? ((line: string) => { process.stderr.write(`${line}\n`); });

  const emit = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_RANK[level] < minRank) return;
    const payload = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields ?? {}),
    };
    write(JSON.stringify(payload));
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}

export const noopLogger: KernelLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};
