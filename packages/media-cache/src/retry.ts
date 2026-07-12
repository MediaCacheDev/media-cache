import type {
  RetryConfig,
  HttpRetryConfig,
  TransportRetryConfig,
  StatusCodeRetryConfig,
} from "./types.js";
import { createNamespacedLogger } from "./log.js";
import {
  NetworkTimeoutError,
  OfflineError,
  AbortedError,
  HttpError,
} from "./errors.js";

const log = createNamespacedLogger("retry");

type BackoffKind = "fixed" | "exponential" | "linear";

/** Fully-resolved HTTP-lane options (all fields concrete). */
export interface HttpRetryOptions {
  enabled: boolean;
  maxRetries: number;
  backoff: BackoffKind;
  backoffDelayMs: number;
  maxBackoffDelayMs: number;
  backoffJitter: number;
  perStatusCode?: Record<number, StatusCodeRetryConfig>;
}

/** Fully-resolved transport-lane options (all fields concrete). */
export interface TransportRetryOptions {
  enabled: boolean;
  /** Total cap on transport-lane retries. -1 = unbounded; 0 = none. */
  maxRetries: number;
  waitForReconnect: boolean;
  /** ms. -1 = wait indefinitely for connectivity. */
  reconnectWaitMs: number;
  backoff: BackoffKind;
  backoffDelayMs: number;
  maxBackoffDelayMs: number;
  backoffJitter: number;
}

/**
 * Fully-resolved retry options (all fields populated with concrete defaults).
 * Two independent lanes — shape mirrors the C++ `RetryPolicy` struct so
 * per-field semantics are identical across JS and native. Internal —
 * consumers use `RetryConfig`.
 */
export interface RetryOptions {
  http: HttpRetryOptions;
  transport: TransportRetryOptions;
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
 *   - HTTP lane **off** (`http.enabled: false`) — no blind retries on
 *     4xx/5xx. Once enabled, `maxRetries` defaults to 3.
 *   - Transport lane **on** (`transport.enabled: true`) with a bounded retry
 *     cap (`maxRetries: 3`), wait-for-reconnect, and unbounded patience for
 *     the `online` event itself (`reconnectWaitMs: -1`).
 */
export const DEFAULT_HTTP_RETRY: HttpRetryOptions = {
  enabled: false,
  maxRetries: 3,
  backoff: "exponential",
  backoffDelayMs: 1000,
  maxBackoffDelayMs: 60_000,
  backoffJitter: 0.2,
};

export const DEFAULT_TRANSPORT_RETRY: TransportRetryOptions = {
  enabled: true,
  maxRetries: 3,
  waitForReconnect: true,
  reconnectWaitMs: -1,
  backoff: "exponential",
  backoffDelayMs: 1000,
  maxBackoffDelayMs: 60_000,
  backoffJitter: 0.2,
};

function overlayHttp(base: HttpRetryOptions, o: HttpRetryConfig | undefined): HttpRetryOptions {
  if (!o) return base;
  const merged: HttpRetryOptions = { ...base };
  if (o.enabled !== undefined) merged.enabled = o.enabled;
  if (o.maxRetries !== undefined) merged.maxRetries = o.maxRetries;
  if (o.backoff !== undefined) merged.backoff = o.backoff;
  if (o.backoffDelayMs !== undefined) merged.backoffDelayMs = o.backoffDelayMs;
  if (o.maxBackoffDelayMs !== undefined) merged.maxBackoffDelayMs = o.maxBackoffDelayMs;
  if (o.backoffJitter !== undefined) merged.backoffJitter = o.backoffJitter;
  if (o.perStatusCode !== undefined) {
    merged.perStatusCode = { ...(base.perStatusCode ?? {}), ...o.perStatusCode };
  }
  return merged;
}

function overlayTransport(
  base: TransportRetryOptions,
  o: TransportRetryConfig | undefined
): TransportRetryOptions {
  if (!o) return base;
  const merged: TransportRetryOptions = { ...base };
  if (o.enabled !== undefined) merged.enabled = o.enabled;
  if (o.maxRetries !== undefined) merged.maxRetries = o.maxRetries;
  if (o.waitForReconnect !== undefined) merged.waitForReconnect = o.waitForReconnect;
  if (o.reconnectWaitMs !== undefined) merged.reconnectWaitMs = o.reconnectWaitMs;
  if (o.backoff !== undefined) merged.backoff = o.backoff;
  if (o.backoffDelayMs !== undefined) merged.backoffDelayMs = o.backoffDelayMs;
  if (o.maxBackoffDelayMs !== undefined) merged.maxBackoffDelayMs = o.maxBackoffDelayMs;
  if (o.backoffJitter !== undefined) merged.backoffJitter = o.backoffJitter;
  return merged;
}

/**
 * Merge a partial `RetryConfig` onto an existing `RetryOptions` without
 * copying `undefined` fields — per-lane, per-field. Fields left `undefined`
 * on the overlay inherit from `base`.
 */
function applyOverlay(base: RetryOptions, overlay: RetryConfig | undefined): RetryOptions {
  if (!overlay) return base;
  return {
    http: overlayHttp(base.http, overlay.http),
    transport: overlayTransport(base.transport, overlay.transport),
  };
}

/**
 * Resolve per-request + cache-level retry configs into a fully populated
 * `RetryOptions` object. Returns `null` only when **both lanes** are
 * disabled — otherwise returns a valid options object; each lane's branch
 * inside `withRetry` checks its own `enabled` flag.
 */
export function resolveRetryOptions(
  perRequest: RetryConfig | undefined,
  globalConfig: RetryConfig | undefined
): RetryOptions | null {
  const defaults: RetryOptions = {
    http: DEFAULT_HTTP_RETRY,
    transport: DEFAULT_TRANSPORT_RETRY,
  };
  const withGlobal = applyOverlay(defaults, globalConfig);
  const resolved = applyOverlay(withGlobal, perRequest);
  if (!resolved.http.enabled && !resolved.transport.enabled) return null;
  return resolved;
}

/** The backoff-curve subset both lane option shapes share. */
export interface BackoffParams {
  backoff: BackoffKind;
  backoffDelayMs: number;
  maxBackoffDelayMs: number;
  backoffJitter: number;
  perStatusCode?: Record<number, StatusCodeRetryConfig>;
}

function rawBackoff(attempt: number, lane: BackoffParams, statusCode?: number): number {
  if (statusCode && lane.perStatusCode?.[statusCode]?.backoffMs != null) {
    return lane.perStatusCode[statusCode].backoffMs!;
  }
  switch (lane.backoff) {
    case "fixed":
      return lane.backoffDelayMs;
    case "linear":
      return lane.backoffDelayMs * (attempt + 1);
    case "exponential":
      return lane.backoffDelayMs * Math.pow(2, attempt);
  }
}

/**
 * Compute the final backoff delay for `attempt` on one lane, applying the
 * `maxBackoffDelayMs` clamp and ±`backoffJitter`. Deterministic when
 * `backoffJitter === 0`.
 */
export function computeDelay(attempt: number, lane: BackoffParams, statusCode?: number): number {
  let delay = rawBackoff(attempt, lane, statusCode);
  if (lane.maxBackoffDelayMs > 0 && delay > lane.maxBackoffDelayMs) {
    delay = lane.maxBackoffDelayMs;
  }
  if (lane.backoffJitter > 0 && delay > 0) {
    const j = Math.max(0, Math.min(1, lane.backoffJitter));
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
 * transport falls through to the HTTP lane. With the HTTP lane disabled by
 * default, that means unknown rejections fail fast — which matches how
 * almost every consumer expects `cache.get()` to behave when the user has
 * not opted in to HTTP retries.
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
function isRetryableStatus(code: number, http: HttpRetryOptions): boolean {
  const perStatus = http.perStatusCode?.[code];
  if (perStatus?.retry !== undefined) return perStatus.retry;
  if (code === 408 || code === 429 || code >= 500) return true;
  if (code >= 400 && code < 500) return false;
  return true;
}

/** Classifies an error into "http-lane" vs "transport-lane". */
type Lane = "http" | "transport" | "abort";
function classify(error: unknown): { lane: Lane; status?: number } {
  if (isAbortLike(error)) return { lane: "abort" };
  // NOTE: signed-URL 403 recovery is handled *inline* at the call site (a
  // single, free re-resolution before the retry loop sees anything). By the
  // time an error reaches here it's already a "real" status, so it flows
  // through the normal HTTP lane and obeys `perStatusCode`/defaults.
  const status = extractStatusCode(error);
  if (status) return { lane: "http", status };
  // No status — only park on the transport lane if we can positively
  // identify a connectivity failure. Otherwise fall through to the HTTP
  // lane with `status: undefined`; with the HTTP lane disabled (the
  // default) the loop exits on first attempt and the error propagates
  // immediately, which is what consumers expect for application-level
  // rejections.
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
 * Core retry loop. Implements the two-lane model with fully independent
 * per-lane configuration:
 *
 *   - HTTP lane   (error with a status code): gated by `http.enabled`,
 *                 capped by `http.maxRetries` and
 *                 `http.perStatusCode[code].maxRetries`, with the HTTP
 *                 lane's own backoff + jitter curve.
 *   - Transport lane (no status, e.g. offline/DNS): gated by
 *                 `transport.enabled`, capped by `transport.maxRetries`
 *                 (-1 = unbounded). When `transport.waitForReconnect: true`
 *                 and the runtime reports offline, we additionally park on
 *                 the `"online"` event up to `transport.reconnectWaitMs`
 *                 (-1 = forever) before each retry. In every case we sleep
 *                 the transport lane's backoff curve before re-running the
 *                 operation — so a misbehaving fetch can't spin a tight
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

      if (lane === "http") {
        const http = options.http;
        if (!http.enabled) throw lastError;
        const code = status!;
        if (!isRetryableStatus(code, http)) throw lastError;

        const perStatusMax = http.perStatusCode?.[code]?.maxRetries;
        const maxForThis = perStatusMax !== undefined ? perStatusMax : http.maxRetries;
        if (httpAttempt >= maxForThis) {
          extras.onEvent?.({ kind: "exhausted", attempt: httpAttempt, delayMs: 0, statusCode: code, error: lastError });
          throw lastError;
        }

        const delayMs = computeDelay(httpAttempt, http, code);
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
      const transport = options.transport;
      if (!transport.enabled) throw lastError;
      // `transport.maxRetries` is the single bound for transport-lane retries.
      // 0 = no transport retries; -1 = unbounded; positive = exact cap.
      if (transport.maxRetries === 0) {
        extras.onEvent?.({ kind: "exhausted", attempt: reconnectAttempt, delayMs: 0, error: lastError });
        throw lastError;
      }
      if (transport.maxRetries > 0 && reconnectAttempt >= transport.maxRetries) {
        extras.onEvent?.({ kind: "exhausted", attempt: reconnectAttempt, delayMs: 0, error: lastError });
        throw lastError;
      }

      // Optional wait-for-online phase. Only fires when the user opted in
      // *and* the runtime reports offline. When we're already online — or
      // `waitForReconnect: false` — we skip straight to the backoff sleep.
      if (transport.waitForReconnect && !isOnline()) {
        extras.onEvent?.({
          kind: "reconnectWaiting",
          attempt: reconnectAttempt,
          delayMs: 0,
          error: lastError,
        });
        try {
          await waitForOnline(combinedSignal, transport.reconnectWaitMs);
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
      const delayMs = computeDelay(reconnectAttempt, transport);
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
