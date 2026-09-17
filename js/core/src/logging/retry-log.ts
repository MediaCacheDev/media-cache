/**
 * Turns `withRetry`'s event callback into log records.
 *
 * `retry.ts` stays free of logging on purpose: it is a self-contained utility
 * that already reports every transition through `onEvent`, so the caller - which
 * knows the key, the URL and the configured cap - does the translating. This
 * helper is that translation, shared by the fetch paths so all of them report
 * retries the same way instead of each handling the one event kind it
 * remembered.
 *
 * What it deliberately does *not* log is the terminal failure. `withRetry`'s
 * `exhausted` event and the caller's own catch describe the same moment, and the
 * caller's catch is the one that knows whether the error is being surfaced or
 * recovered from (a stale-if-error read swallows it). Logging both would report
 * every give-up twice, at two different levels.
 */
import type { RetryEvent } from "../retry.js";
import type { Log, LogContext } from "./types.js";

export interface RetryLogTarget {
  cacheKey: string;
  url?: string;
  /** The configured cap, so a reader can see "3 of 5" rather than just "3". */
  maxAttempts?: number;
  /** Extra fields merged into every record, e.g. the byte range being fetched. */
  extra?: LogContext;
}

/**
 * Builds an `onEvent` callback that logs retry activity, and tracks the last
 * attempt number so the caller's terminal record can say how many tries it took.
 */
export function createRetryLog(
  log: Log,
  target: RetryLogTarget,
): { onEvent: (event: RetryEvent) => void; attempts: () => number } {
  let attempts = 0;

  const base = (): LogContext => {
    const context: LogContext = { ...target.extra, cacheKey: target.cacheKey };
    if (target.url !== undefined) context.url = target.url;
    if (target.maxAttempts !== undefined) context.maxAttempts = target.maxAttempts;
    return context;
  };

  return {
    attempts: () => attempts,
    onEvent: (event) => {
      if (event.attempt > attempts) attempts = event.attempt;

      switch (event.kind) {
        case "scheduled": {
          // A retry means the request is degraded but still expected to
          // succeed, which is the definition of `warn` rather than `error`.
          const context = base();
          context.attempt = event.attempt;
          context.delayMs = event.delayMs;
          if (event.statusCode !== undefined) context.httpStatus = event.statusCode;
          if (event.error) {
            context.error = event.error;
            context.reason = event.error.message;
          }
          log.warn("download.retry", context);
          break;
        }

        // The three phases of an offline episode, reported at one level so a
        // reader sees it close as well as open.
        case "reconnectWaiting": {
          const context = base();
          context.reason = "waiting";
          context.attempt = event.attempt;
          if (event.error) context.error = event.error;
          log.warn("download.offline", context);
          break;
        }
        case "reconnectResumed": {
          const context = base();
          context.reason = "resumed";
          context.attempt = event.attempt;
          log.warn("download.offline", context);
          break;
        }
        case "reconnectTimeout": {
          const context = base();
          context.reason = "timeout";
          context.attempt = event.attempt;
          if (event.error) context.error = event.error;
          log.warn("download.offline", context);
          break;
        }

        // Terminal - the caller's catch owns it. See the file comment.
        case "exhausted":
          break;
      }
    },
  };
}
