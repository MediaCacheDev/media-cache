import type { RetryConfig } from "./types.js";

export interface RetryOptions {
  maxRetries: number;
  backoff: "fixed" | "exponential" | "linear";
  backoffDelay: number;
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
  if (perRequest === true || perRequest === undefined) {
    if (!globalConfig) return null;
    return { ...DEFAULT_RETRY, ...globalConfig };
  }
  return { ...DEFAULT_RETRY, ...perRequest };
}

export function computeDelay(attempt: number, options: RetryOptions): number {
  switch (options.backoff) {
    case "fixed":
      return options.backoffDelay;
    case "linear":
      return options.backoffDelay * (attempt + 1);
    case "exponential":
      return options.backoffDelay * Math.pow(2, attempt);
  }
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === "AbortError") return false;

    const msg = error.message.toLowerCase();

    // Signed URL expiration (403 with re-resolve) is always retryable
    if (msg.includes("signed url expired")) return true;

    if (msg.includes("http 4") && !msg.includes("http 408") && !msg.includes("http 429")) {
      return false;
    }
  }
  return true;
}

/**
 * Wraps an async operation with retry logic, backoff delays, and abort support.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
  signal?: AbortSignal,
  onRetry?: (attempt: number, error: Error, delayMs: number) => void
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (signal?.aborted) throw lastError;
      if (!isRetryableError(error)) throw lastError;
      if (attempt >= options.maxRetries) throw lastError;

      const delay = computeDelay(attempt, options);
      onRetry?.(attempt, lastError, delay);

      await sleep(delay, signal);
    }
  }

  throw lastError!;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }

    const timer = setTimeout(resolve, ms);

    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      },
      { once: true }
    );
  });
}
