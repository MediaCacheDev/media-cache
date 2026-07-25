/* eslint-disable no-console -- This is the console sink; writing to the console is its entire job. */
/**
 * The two reference sinks. Anything else — pino, winston, Sentry — is roughly
 * ten lines in an app and belongs in the docs rather than in our dependencies.
 */
import type { EmittableLevel, LogContext, Logger } from "./types.js";

/** Discards everything. For tests, and for embedders who want absolute silence. */
export const noopLogger: Logger = { log: () => {} };

export interface ConsoleLoggerOptions {
  /** Prefix on every line, so records are attributable in a shared console. */
  prefix?: string;
}

/**
 * Writes to the host console, one record per line: the event name, then the
 * context as an object so browser and RN devtools render it inspectable rather
 * than stringified.
 *
 * `trace` and `debug` both go to `console.debug`, which devtools hide behind
 * their "verbose" filter — the right home for high-volume records.
 */
export function createConsoleLogger(options: ConsoleLoggerOptions = {}): Logger {
  const prefix = options.prefix ?? "[MediaCache]";

  return {
    log(level: EmittableLevel, event: string, context?: LogContext) {
      const message = context?.message;
      const label = typeof message === "string" ? `${prefix} ${event} — ${message}` : `${prefix} ${event}`;
      const write = methodFor(level);
      if (context === undefined) write(label);
      else write(label, context);
    },
  };
}

function methodFor(level: EmittableLevel): (...args: unknown[]) => void {
  switch (level) {
    case "trace":
    case "debug":
      // Not every runtime has console.debug (older RN release builds).
      return (console.debug ?? console.log).bind(console);
    case "info":
      return (console.info ?? console.log).bind(console);
    case "warn":
      return console.warn.bind(console);
    case "error":
      return console.error.bind(console);
  }
}

/** The default sink: console output, used when an app supplies none of its own. */
export const consoleLogger: Logger = createConsoleLogger();
