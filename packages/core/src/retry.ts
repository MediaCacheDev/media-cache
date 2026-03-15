import type { RetryConfig } from "./types.js";
import { createNamespacedLogger } from "./log.js";
import { NetworkTimeoutError, OfflineError, AbortedError, SignedUrlExpiredError, HttpError } from "./errors.js";

const log = createNamespacedLogger("retry");

export interface RetryOptions {
  maxRetries: number;
  backoff: "fixed" | "exponential" | "linear";
  backoffDelay: number;
  perStatusCode?: Record<number, StatusCodeRetryConfig>;
}

export interface StatusCodeRetryConfig {
  retry: boolean;
  backoffMs?: number;
  maxRetries?: number;
}

const DEFAULT_RETRY: RetryOptions = {
  maxRetries: 3,
  backoff: "exponential",
  backoffDelay: 1000,
};

export function resolveRetryOptions(
  perRequest: boolean | RetryConfig | undefined,
  globalConfig: RetryConfig | undefined
): RetryOptions | null {
  if (perRequest === false) return null;

  if (perRequest === true) {
    return { ...DEFAULT_RETRY, ...globalConfig };
  }

  if (perRequest !== undefined && typeof perRequest === "object") {
    return { ...DEFAULT_RETRY, ...globalConfig, ...perRequest };
  }

  // perRequest is undefined — fall back to global config
  if (!globalConfig) return null;
  if ((globalConfig as any).enabled === false) return null;
  return { ...DEFAULT_RETRY, ...globalConfig };
}

export function computeDelay(
  attempt: number,
  options: RetryOptions,
  statusCode?: number
): number {
  if (statusCode && options.perStatusCode?.[statusCode]?.backoffMs != null) {
    return options.perStatusCode[statusCode].backoffMs!;
  }

  switch (options.backoff) {
    case "fixed":
      return options.backoffDelay;
    case "linear":
      return options.backoffDelay * (attempt + 1);
    case "exponential":
      return options.backoffDelay * Math.pow(2, attempt);
  }
}

function isRetryableError(error: unknown, options?: RetryOptions): boolean {
  if (error instanceof AbortedError) return false;
  if (error instanceof Error && error.name === "AbortError") return false;
  if (error instanceof SignedUrlExpiredError) return true;

  // Typed HttpError — check status directly
  if (error instanceof HttpError && error.status != null) {
    const code = error.status;
    if (options?.perStatusCode?.[code] !== undefined) {
      return options.perStatusCode[code].retry;
    }
    if (code === 408 || code === 429 || code >= 500) return true;
    if (code >= 400 && code < 500) return false;
  }

  // Fallback: parse status from message for non-typed errors
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    if (msg.includes("signed url expired")) return true;

    const statusMatch = msg.match(/http (\d{3})/);
    if (statusMatch) {
      const code = parseInt(statusMatch[1], 10);
      if (options?.perStatusCode?.[code] !== undefined) {
        return options.perStatusCode[code].retry;
      }
      if (code === 408 || code === 429 || code >= 500) return true;
      if (code >= 400 && code < 500) return false;
    }
  }

  return true;
}

/**
 * Detect whether the runtime has network connectivity.
 * Returns true if online or unknown, false only when we're certain we're offline.
 */
function isOnline(): boolean {
  if (typeof navigator !== "undefined" && "onLine" in navigator) {
    return navigator.onLine;
  }
  return true;
}

/**
 * Wait until the device comes back online (or resolve immediately if already online).
 * Times out after `maxWaitMs` to prevent indefinite blocking.
 */
function waitForOnline(signal?: AbortSignal, maxWaitMs = 30_000): Promise<void> {
  if (isOnline()) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new NetworkTimeoutError());
    }, maxWaitMs);

    const onOnline = () => {
      cleanup();
      resolve();
    };

    const onAbort = () => {
      cleanup();
      reject(new AbortedError());
    };

    function cleanup() {
      clearTimeout(timeout);
      if (typeof globalThis !== "undefined" && (globalThis as any).removeEventListener) {
        (globalThis as any).removeEventListener("online", onOnline);
      }
      signal?.removeEventListener("abort", onAbort);
    }

    if (typeof globalThis !== "undefined" && (globalThis as any).addEventListener) {
      (globalThis as any).addEventListener("online", onOnline, { once: true });
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wraps an async operation with retry logic, backoff delays, connectivity
 * awareness, and abort support.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
  signal?: AbortSignal,
  onRetry?: (attempt: number, error: Error, delayMs: number) => void
): Promise<T> {
  let lastError: Error | undefined;

  const effectiveMax = options.maxRetries;

  for (let attempt = 0; attempt <= effectiveMax; attempt++) {
    // If offline, wait before attempting
    if (!isOnline() && attempt > 0) {
      log.debug("Device offline — waiting for connectivity before retry", attempt);
      try {
        await waitForOnline(signal);
      } catch {
        throw lastError ?? new OfflineError();
      }
    }

    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (signal?.aborted) throw lastError;
      if (!isRetryableError(error, options)) throw lastError;
      if (attempt >= effectiveMax) throw lastError;

      // Extract status code for per-status delay
      let statusCode: number | undefined;
      const statusMatch = lastError.message.match(/HTTP (\d{3})/i);
      if (statusMatch) statusCode = parseInt(statusMatch[1], 10);

      // Check per-status max retries
      if (statusCode && options.perStatusCode?.[statusCode]) {
        const perStatus = options.perStatusCode[statusCode];
        if (perStatus.maxRetries !== undefined && attempt >= perStatus.maxRetries) {
          throw lastError;
        }
      }

      const delay = computeDelay(attempt, options, statusCode);
      onRetry?.(attempt, lastError, delay);

      await sleep(delay, signal);
    }
  }

  throw lastError!;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortedError());
      return;
    }

    const timer = setTimeout(resolve, ms);

    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new AbortedError());
      },
      { once: true }
    );
  });
}
