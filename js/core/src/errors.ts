/**
 * Base class for all MediaCache errors.
 * Consumers can catch `MediaCacheError` for any library-originated error.
 */
export class MediaCacheError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MediaCacheError";
    this.code = code;
  }
}

/**
 * Network-related errors (HTTP failures, timeouts, connectivity).
 */
export class NetworkError extends MediaCacheError {
  readonly status: number | undefined;
  readonly url: string | undefined;

  constructor(message: string, options?: { status?: number; url?: string; code?: string }) {
    super(options?.code ?? "NETWORK_ERROR", message);
    this.name = "NetworkError";
    this.status = options?.status;
    this.url = options?.url;
  }
}

/**
 * HTTP response error with a specific status code.
 */
export class HttpError extends NetworkError {
  constructor(status: number, url: string) {
    super(`HTTP ${status} for "${url}"`, { status, url, code: "HTTP_ERROR" });
    this.name = "HttpError";
  }
}

/**
 * Signed URL has expired — a 403 that triggers re-resolution.
 */
export class SignedUrlExpiredError extends NetworkError {
  readonly key: string;

  constructor(key: string) {
    super(`HTTP 403 (signed URL expired) for "${key}" — re-resolving`, {
      status: 403,
      code: "SIGNED_URL_EXPIRED",
    });
    this.name = "SignedUrlExpiredError";
    this.key = key;
  }
}

/**
 * Content-Length header doesn't match actual bytes received.
 */
export class ContentLengthMismatchError extends NetworkError {
  readonly expected: number;
  readonly received: number;

  constructor(url: string, expected: number, received: number) {
    super(
      `Content-Length mismatch for "${url}": expected ${expected}, received ${received}`,
      { url, code: "CONTENT_LENGTH_MISMATCH" }
    );
    this.name = "ContentLengthMismatchError";
    this.expected = expected;
    this.received = received;
  }
}

/**
 * Network timeout — no connectivity available.
 */
export class NetworkTimeoutError extends NetworkError {
  constructor(message = "Timed out waiting for network") {
    super(message, { code: "NETWORK_TIMEOUT" });
    this.name = "NetworkTimeoutError";
  }
}

/**
 * No network connectivity.
 */
export class OfflineError extends NetworkError {
  constructor(message = "No network connectivity") {
    super(message, { code: "OFFLINE" });
    this.name = "OfflineError";
  }
}

/**
 * `cache-only` request missed: nothing cached (or the entry is expired).
 * A strategy that cannot produce a result rejects rather than resolving a
 * bare `null`, so the cause is
 * catchable and typed. Framework hooks surface this through `{ error }`
 * without throwing.
 */
export class CacheOnlyMissError extends MediaCacheError {
  readonly key: string;

  constructor(key: string) {
    super("CACHE_ONLY_MISS", `cache-only: "${key}" is not cached`);
    this.name = "CacheOnlyMissError";
    this.key = key;
  }
}

/**
 * Operation was aborted (via AbortController or similar).
 */
export class AbortedError extends MediaCacheError {
  constructor(message = "Operation aborted") {
    super("ABORTED", message);
    this.name = "AbortedError";
  }
}


/**
 * Configuration or environment error.
 */
export class ConfigError extends MediaCacheError {
  constructor(message: string) {
    super("CONFIG_ERROR", message);
    this.name = "ConfigError";
  }
}

/**
 * Platform-specific error (wrong platform, missing native module, etc.).
 */
export class PlatformError extends MediaCacheError {
  readonly platform: string | undefined;

  constructor(message: string, platform?: string) {
    super("PLATFORM_ERROR", message);
    this.name = "PlatformError";
    this.platform = platform;
  }
}

/**
 * Storage-related error.
 */
export class StorageError extends MediaCacheError {
  constructor(message: string) {
    super("STORAGE_ERROR", message);
    this.name = "StorageError";
  }
}

/**
 * Narrows a caught value to an `Error`, wrapping non-errors as thrown.
 *
 * `catch (err)` hands us `unknown`, but the `error` log context field is typed
 * as `Error` so sinks can rely on `.message`/`.stack`. Every catch site that
 * logs goes through here rather than inventing its own narrowing — or worse,
 * stringifying and losing the stack.
 */
export function asError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === "string") return new Error(err);
  // A DOMException, a rejected non-error, a thrown object literal: keep whatever
  // text it can give us rather than failing inside the logging path itself.
  try {
    return new Error(String(err));
  } catch {
    return new Error("unknown error");
  }
}

/**
 * True when a failure is an abort rather than a fault — a cancelled request, a
 * torn-down cache. These are expected control flow: they belong at `debug` as
 * `download.cancelled`, never at `error`.
 */
export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) ||
    (err instanceof MediaCacheError && err.code === "ABORTED")
  );
}
