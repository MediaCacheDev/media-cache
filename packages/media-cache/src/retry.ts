import type { RetryConfig, StatusCodeRetryConfig } from "./types.js";
import { createNamespacedLogger } from "./log.js";
import {
  NetworkTimeoutError,
  OfflineError,
  AbortedError,
  SignedUrlExpiredError,
  HttpError,
} from "./errors.js";

const log = createNamespacedLogger("retry");

/**
 * Fully-resolved retry options (all fields populated with concrete defaults).
 * Shape mirrors the C++ `RetryPolicy` struct so per-field semantics are
 * identical across JS and native. Internal — consumers use `RetryConfig`.
 */
export interface RetryOptions {
  enabled: boolean;
  // HTTP lane
  maxRetries: number;
  backoff: "fixed" | "exponential" | "linear";
  backoffDelay: number;
  maxBackoffDelay: number;
  backoffJitter: number;
  // Transport / reconnect lane
  retryOnReconnect: boolean;
  /** ms. -1 = wait indefinitely for connectivity. */
  reconnectWaitMs: number;
  /** Total cap on transport-lane retries. -1 = unbounded; 0 = no transport retries. */
  maxReconnectRetries: number;
  perStatusCode?: Record<number, StatusCodeRetryConfig>;
}

/** Retry lifecycle events. Mirrors C++ `RetryEventKind`. */
export type RetryEventKind =
  | "scheduled"
  | "reconnectWaiting"
  | "reconnectResumed"
  | "reconnectTimeout"
  | "exhausted";

export interface RetryEvent {
  kind: RetryEventKind;
  /** 0-indexed attempt counter. `scheduled` event fires before attempt `attempt+1`. */
  attempt: number;
  /** Computed delay in ms for `scheduled`. 0 for other kinds. */
  delayMs: number;
  /** HTTP status (non-zero) when triggered by an HTTP error. */
  statusCode?: number;
  /** Error that triggered the event. */
  error?: Error;
}

export type RetryEventCallback = (event: RetryEvent) => void;

/**
 * Canonical defaults. Matches the C++ `RetryPolicy` defaults:
 *   - HTTP lane off (`maxRetries: 0`) — no blind retries on 4xx/5xx.
 *   - Transport lane on (`retryOnReconnect: true`) with a bounded retry cap
 *     (`maxReconnectRetries: 3`) and unbounded patience for the `online`
 *     event itself (`reconnectWaitMs: -1`).
 */
const DEFAULT_RETRY: RetryOptions = {
  enabled: true,
  maxRetries: 0,
  backoff: "exponential",
  backoffDelay: 1000,
  maxBackoffDelay: 60_000,
  backoffJitter: 0.2,
  retryOnReconnect: true,
  reconnectWaitMs: -1,
  maxReconnectRetries: 3,
};

/**
 * Merge a partial `RetryConfig` onto an existing `RetryOptions` without
 * copying `undefined` fields. Fields left `undefined` on the overlay
 * inherit from `base`.
 */
function applyOverlay(base: RetryOptions, overlay: RetryConfig | undefined): RetryOptions {
  if (!overlay) return base;
  const merged: RetryOptions = { ...base };
  if (overlay.enabled !== undefined) merged.enabled = overlay.enabled;
  if (overlay.maxRetries !== undefined) merged.maxRetries = overlay.maxRetries;
  if (overlay.backoff !== undefined) merged.backoff = overlay.backoff;
  if (overlay.backoffDelay !== undefined) merged.backoffDelay = overlay.backoffDelay;
  if (overlay.maxBackoffDelay !== undefined) merged.maxBackoffDelay = overlay.maxBackoffDelay;
  if (overlay.backoffJitter !== undefined) merged.backoffJitter = overlay.backoffJitter;
  if (overlay.retryOnReconnect !== undefined) merged.retryOnReconnect = overlay.retryOnReconnect;
  if (overlay.reconnectWaitMs !== undefined) merged.reconnectWaitMs = overlay.reconnectWaitMs;
  if (overlay.maxReconnectRetries !== undefined) merged.maxReconnectRetries = overlay.maxReconnectRetries;
  if (overlay.perStatusCode !== undefined) {
    merged.perStatusCode = { ...(base.perStatusCode ?? {}), ...overlay.perStatusCode };
  }
  return merged;
}

/**
 * Resolve per-request + cache-level retry configs into a fully populated
 * `RetryOptions` object. Returns `null` only when retries are fully disabled
 * (`enabled: false`) — otherwise returns a valid options object even when
 * `maxRetries: 0`, because the transport lane can still fire on reconnect.
 */
export function resolveRetryOptions(
  perRequest: RetryConfig | undefined,
  globalConfig: RetryConfig | undefined
): RetryOptions | null {
  const withGlobal = applyOverlay(DEFAULT_RETRY, globalConfig);
  const resolved = applyOverlay(withGlobal, perRequest);
  if (resolved.enabled === false) return null;
  return resolved;
}

function rawBackoff(attempt: number, options: RetryOptions, statusCode?: number): number {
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

/**
 * Compute the final backoff delay for `attempt`, applying the `maxBackoffDelay`
 * clamp and ±`backoffJitter`. Deterministic when `backoffJitter === 0`.
 */
export function computeDelay(attempt: number, options: RetryOptions, statusCode?: number): number {
  let delay = rawBackoff(attempt, options, statusCode);
  if (options.maxBackoffDelay > 0 && delay > options.maxBackoffDelay) {
    delay = options.maxBackoffDelay;
  }
  if (options.backoffJitter > 0 && delay > 0) {
    const j = Math.max(0, Math.min(1, options.backoffJitter));
    const factor = 1 + (Math.random() * 2 - 1) * j;
    delay = Math.max(0, Math.round(delay * factor));
  }
  return delay < 0 ? 0 : delay;
}

function extractStatusCode(error: unknown): number | undefined {
  if (error instanceof HttpError && error.status != null) return error.status;
  if (error instanceof Error) {
    const m = error.message.match(/HTTP (\d{3})/i);
    if (m) return parseInt(m[1], 10);
  }
  return undefined;
}

function isAbortLike(error: unknown): boolean {
  if (error instanceof AbortedError) return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

/**
 * Posix `errno` codes that fetch/Node/undici surface for real connectivity
 * failures (DNS / TCP / TLS handshake / interface down). Anything else is
 * treated as an application/HTTP-lane error so we don't accidentally park
 * on the transport lane (which can wait-for-online + bounded reconnect
 * retries) for a programmer-thrown `Error` like `new Error("Download failed")`.
 */
const TRANSPORT_ERRNO = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EAI_NODATA",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "EPIPE",
  "ECONNCLOSED",
  "ESOCKETTIMEDOUT",
  "EPROTO",
]);

/**
 * True when `error` is identifiably a connectivity / transport failure
 * (offline, DNS, TCP reset, fetch-level NetworkError) rather than an
 * application-level rejection that happens to lack a status code.
 *
 * Conservative on purpose: anything we can't positively identify as
 * transport falls through to the HTTP lane. With the default
 * `maxRetries: 0`, that means unknown rejections fail fast — which matches
 * how almost every consumer expects `cache.get()` to behave when the user
 * has opted out of HTTP retries.
 *
 * Recognises:
 *   - `NetworkTimeoutError` / `OfflineError` (our own markers).
 *   - `Error.cause?.code` ∈ TRANSPORT_ERRNO (Node 18+ / undici fetch).
 *   - `Error.code` ∈ TRANSPORT_ERRNO (some HTTP clients put it on the error).
 *   - `TypeError("Failed to fetch")` (browser fetch) /
 *     `TypeError("NetworkError when attempting to fetch resource.")` (Firefox) /
 *     `TypeError("Load failed")` (Safari) /
 *     `Error("Network request failed")` (React Native fetch).
 *   - `DOMException` with `name === "NetworkError"`.
 *   - `Error` whose `.message` mentions one of the TRANSPORT_ERRNO codes —
 *     covers tests that throw `new Error("ECONNRESET")` to simulate a
 *     reset, plus libraries that stringify the errno into the message.
 */
export function isTransportLike(error: unknown): boolean {
  if (error instanceof NetworkTimeoutError) return true;
  if (error instanceof OfflineError) return true;
  if (!(error instanceof Error)) return false;

  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TRANSPORT_ERRNO.has(code)) return true;

  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "string" && TRANSPORT_ERRNO.has(causeCode)) return true;
  }

  if (error.name === "NetworkError") return true;

  // React Native's polyfilled `fetch()` throws a plain `Error("Network
  // request failed")` rather than a TypeError, so we recognise that
  // message regardless of constructor.
  if (/network request failed/i.test(error.message)) return true;

  // TypeError from a runtime `fetch()` is the canonical browser transport
  // marker — narrow on the message to avoid catching unrelated TypeErrors.
  if (error.name === "TypeError") {
    const msg = error.message;
    if (
      /failed to fetch/i.test(msg) ||
      /network ?error/i.test(msg) ||
      /load failed/i.test(msg)
    ) {
      return true;
    }
  }

  // Last resort: explicit errno mention in the message string. Required
  // because tests (and some HTTP clients) throw `new Error("ECONNRESET")`.
  for (const errno of TRANSPORT_ERRNO) {
    if (error.message.includes(errno)) return true;
  }

  return false;
}

/**
 * Decide if an HTTP-status error should be retried. Defaults:
 *   - 408 / 429 / 5xx → retryable
 *   - other 4xx       → not retryable
 *   - overridden by `perStatusCode[code].retry`
 */
function isRetryableStatus(code: number, options: RetryOptions): boolean {
  const perStatus = options.perStatusCode?.[code];
  if (perStatus?.retry !== undefined) return perStatus.retry;
  if (code === 408 || code === 429 || code >= 500) return true;
  if (code >= 400 && code < 500) return false;
  return true;
}

/** Classifies an error into "http-lane" vs "transport-lane". */
type Lane = "http" | "transport" | "abort" | "signed-url";
function classify(error: unknown): { lane: Lane; status?: number } {
  if (isAbortLike(error)) return { lane: "abort" };
  if (error instanceof SignedUrlExpiredError) return { lane: "signed-url" };
  const status = extractStatusCode(error);
  if (status) return { lane: "http", status };
  // No status — only park on the transport lane if we can positively
  // identify a connectivity failure. Otherwise fall through to the HTTP
  // lane with `status: undefined`; under the default `maxRetries: 0` the
  // loop exits on first attempt and the error propagates immediately,
  // which is what consumers expect for application-level rejections.
  if (isTransportLike(error)) return { lane: "transport" };
  return { lane: "http" };
}

/**
 * True when we can be reasonably certain the device is offline.
 * In Node/unknown runtimes we return `true` (assume online) so we don't
 * stall tests that don't simulate `navigator.onLine`.
 */
function isOnline(): boolean {
  if (typeof navigator !== "undefined" && "onLine" in navigator) {
    return navigator.onLine;
  }
  return true;
}

/**
 * Wait until the device comes back online, the supplied signal aborts,
 * or `timeoutMs` elapses. `timeoutMs === -1` means "wait forever".
 *
 * Returns `true` if a reconnect event actually fired (we slept), `false` if
 * the device already reported `online` and we returned synchronously. Callers
 * use the boolean to decide whether to emit a `reconnectResumed` event.
 */
function waitForOnline(signal?: AbortSignal, timeoutMs: number = -1): Promise<boolean> {
  if (isOnline()) return Promise.resolve(false);
  return new Promise<boolean>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (timeoutMs >= 0) {
      timer = setTimeout(() => {
        cleanup();
        reject(new NetworkTimeoutError());
      }, timeoutMs);
    }
    const onOnline = () => {
      cleanup();
      resolve(true);
    };
    const onAbort = () => {
      cleanup();
      reject(new AbortedError());
    };
    function cleanup() {
      if (timer !== undefined) clearTimeout(timer);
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

/**
 * Options for `withRetry`. `onEvent` replaces the legacy `(attempt, error, delayMs)`
 * callback; callers that still want the terse form can adapt in-line. A
 * `destroyedSignal` can be passed to interrupt waits when the owning cache
 * is destroyed (e.g. a component unmounts).
 */
export interface WithRetryExtras {
  onEvent?: RetryEventCallback;
  destroyedSignal?: AbortSignal;
}

function mergeAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  const merged = new AbortController();
  const forward = (s: AbortSignal) => {
    if (s.aborted) merged.abort();
    else s.addEventListener("abort", () => merged.abort(), { once: true });
  };
  forward(a);
  forward(b);
  return merged.signal;
}

/**
 * Core retry loop. Implements the two-lane model:
 *
 *   - HTTP lane   (error with a status code): capped by `maxRetries` and
 *                 `perStatusCode[code].maxRetries`, backoff + jitter applied.
 *   - Transport lane (no status, e.g. offline/DNS): capped by
 *                 `maxReconnectRetries` (-1 = unbounded). When
 *                 `retryOnReconnect: true` and the runtime reports offline,
 *                 we additionally park on the `"online"` event up to
 *                 `reconnectWaitMs` (-1 = forever) before each retry.
 *                 In every case we sleep the backoff curve before re-running
 *                 the operation — so a misbehaving fetch can't spin a tight
 *                 zero-delay loop, and reconnect storms don't thunder-herd.
 *
 * `AbortedError` / `AbortError` short-circuits every lane. Both `signal` and
 * `extras.destroyedSignal` interrupt sleeps and reconnect waits.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
  signal?: AbortSignal,
  extras: WithRetryExtras = {}
): Promise<T> {
  const combinedSignal = mergeAbortSignals(signal, extras.destroyedSignal);

  let lastError: Error | undefined;
  let httpAttempt = 0;
  let reconnectAttempt = 0;

  while (true) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (combinedSignal?.aborted) throw lastError;
      const { lane, status } = classify(error);

      if (lane === "abort") throw lastError;

      if (lane === "signed-url") {
        // Always allow a single re-resolution retry for signed-URL expiry,
        // independent of the HTTP lane's maxRetries.
        if (httpAttempt >= (options.maxRetries > 0 ? options.maxRetries : 3)) {
          extras.onEvent?.({ kind: "exhausted", attempt: httpAttempt, delayMs: 0, error: lastError });
          throw lastError;
        }
        const delayMs = computeDelay(httpAttempt, options);
        extras.onEvent?.({ kind: "scheduled", attempt: httpAttempt, delayMs, error: lastError });
        httpAttempt++;
        await sleep(delayMs, combinedSignal);
        continue;
      }

      if (lane === "http") {
        if (!options.enabled) throw lastError;
        const code = status!;
        if (!isRetryableStatus(code, options)) throw lastError;

        const perStatusMax = options.perStatusCode?.[code]?.maxRetries;
        const maxForThis = perStatusMax !== undefined ? perStatusMax : options.maxRetries;
        if (httpAttempt >= maxForThis) {
          extras.onEvent?.({ kind: "exhausted", attempt: httpAttempt, delayMs: 0, statusCode: code, error: lastError });
          throw lastError;
        }

        const delayMs = computeDelay(httpAttempt, options, code);
        extras.onEvent?.({
          kind: "scheduled",
          attempt: httpAttempt,
          delayMs,
          statusCode: code,
          error: lastError,
        });
        httpAttempt++;
        await sleep(delayMs, combinedSignal);
        continue;
      }

      // lane === "transport"
      if (!options.enabled) {
        extras.onEvent?.({ kind: "exhausted", attempt: reconnectAttempt, delayMs: 0, error: lastError });
        throw lastError;
      }
      // `maxReconnectRetries` is the single bound for transport-lane retries.
      // 0 = no transport retries; -1 = unbounded; positive = exact cap.
      if (options.maxReconnectRetries === 0) {
        extras.onEvent?.({ kind: "exhausted", attempt: reconnectAttempt, delayMs: 0, error: lastError });
        throw lastError;
      }
      if (options.maxReconnectRetries > 0 && reconnectAttempt >= options.maxReconnectRetries) {
        extras.onEvent?.({ kind: "exhausted", attempt: reconnectAttempt, delayMs: 0, error: lastError });
        throw lastError;
      }

      // Optional wait-for-online phase. Only fires when the user opted in
      // *and* the runtime reports offline. When we're already online — or
      // `retryOnReconnect: false` — we skip straight to the backoff sleep.
      if (options.retryOnReconnect && !isOnline()) {
        extras.onEvent?.({
          kind: "reconnectWaiting",
          attempt: reconnectAttempt,
          delayMs: 0,
          error: lastError,
        });
        try {
          await waitForOnline(combinedSignal, options.reconnectWaitMs);
        } catch (waitError) {
          if (waitError instanceof AbortedError) throw waitError;
          extras.onEvent?.({
            kind: "reconnectTimeout",
            attempt: reconnectAttempt,
            delayMs: 0,
            error: lastError,
          });
          throw lastError;
        }
        extras.onEvent?.({
          kind: "reconnectResumed",
          attempt: reconnectAttempt,
          delayMs: 0,
        });
      }

      // Backoff sleep before the retry. Applied even after a reconnect so
      // we don't stampede the server, and serves as the only delay between
      // retries when there's no online-wait phase. Uses the transport-attempt
      // curve — independent of the HTTP-lane attempt counter.
      const delayMs = computeDelay(reconnectAttempt, options);
      extras.onEvent?.({
        kind: "scheduled",
        attempt: reconnectAttempt,
        delayMs,
        error: lastError,
      });
      await sleep(delayMs, combinedSignal);
      reconnectAttempt++;
      log.debug("transport retry", reconnectAttempt);
    }
  }
}
