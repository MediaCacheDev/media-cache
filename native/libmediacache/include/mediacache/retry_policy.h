#pragma once
#include <cstdint>
#include <unordered_map>
#include <cmath>
#include <algorithm>
#include <random>

namespace mediacache {

enum class BackoffStrategy { Fixed, Exponential, Linear };

struct StatusCodeRetryPolicy {
    bool retry = true;
    int64_t backoffMs = 0;    // 0 = use default
    int maxRetries = -1;      // -1 = use the http lane's maxRetries
};

/**
 * HTTP-lane retry policy — retries for requests that **completed** but came
 * back with a retryable HTTP error status (5xx / 408 / 429 by default,
 * per-code overrides via `perStatusCode`).
 *
 * Disabled by default: the engine never blindly retries HTTP error codes
 * unless the caller opts in with `enabled = true`.
 */
struct HttpRetryPolicy {
    bool enabled = false;
    /** Max retries once the lane is enabled. */
    int maxRetries = 3;
    BackoffStrategy backoff = BackoffStrategy::Exponential;
    int64_t backoffDelayMs = 1000;
    /** Upper bound on any single backoff delay. Prevents exponential runaway. */
    int64_t maxBackoffDelayMs = 60000;
    /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). */
    double backoffJitter = 0.2;
    /** Per-status overrides (only consulted when the lane is enabled). */
    std::unordered_map<int, StatusCodeRetryPolicy> perStatusCode;
};

/**
 * Transport-lane retry policy — retries for requests that **never completed**
 * (offline, DNS, TCP reset, timeout). Enabled by default so a download
 * resumes automatically when connectivity returns.
 */
struct TransportRetryPolicy {
    bool enabled = true;
    /**
     * Total cap on transport-lane retries (across both online-waits and plain
     * backoff sleeps). -1 = unbounded; 0 = none. The default `3` keeps the
     * bound tight so an "always-online but persistently failing" transport
     * (CORS, mock fetcher bug, dead host returning RST) can't spin forever.
     */
    int maxRetries = 3;
    /**
     * When `true` (default) and a `ConnectivityObserver` is wired, transport
     * failures **wait for an `online` event** between retries (bounded by
     * `reconnectWaitMs`). When `false`, retries still happen — but they skip
     * the online-wait and just sleep the backoff curve.
     */
    bool waitForReconnect = true;
    /** Max wait for one reconnect cycle, in ms. -1 = unbounded (until destroyed / aborted). */
    int64_t reconnectWaitMs = -1;
    BackoffStrategy backoff = BackoffStrategy::Exponential;
    int64_t backoffDelayMs = 1000;
    int64_t maxBackoffDelayMs = 60000;
    double backoffJitter = 0.2;
};

/**
 * Two-lane retry policy. Identical shape at the cache level (MediaCacheConfig)
 * and the per-request level (GetOptions) — the caller resolves/merges the two
 * before handing a fully-populated RetryPolicy to the engine.
 *
 * The lanes are fully independent — each has its own `enabled` switch,
 * attempt counter, retry cap, and backoff curve:
 *   - `http`      (httpStatus > 0): retryable error statuses. Off by default.
 *   - `transport` (httpStatus == 0, e.g. offline / DNS / TCP): connectivity
 *     failures with optional wait-for-online. On by default.
 */
struct RetryPolicy {
    HttpRetryPolicy http;
    TransportRetryPolicy transport;
};

inline bool isRetryableStatus(int statusCode, const HttpRetryPolicy& http) {
    auto it = http.perStatusCode.find(statusCode);
    if (it != http.perStatusCode.end()) {
        return it->second.retry;
    }
    if (statusCode == 408 || statusCode == 429 || statusCode >= 500) return true;
    if (statusCode >= 400 && statusCode < 500) return false;
    return true;
}

inline int maxRetriesForStatus(int statusCode, const HttpRetryPolicy& http) {
    auto it = http.perStatusCode.find(statusCode);
    if (it != http.perStatusCode.end() && it->second.maxRetries >= 0) {
        return it->second.maxRetries;
    }
    return http.maxRetries;
}

namespace detail {

/** Raw backoff curve value in ms, before jitter and clamp. `attempt` is 0-indexed. */
inline int64_t rawBackoffCurve(int attempt, BackoffStrategy backoff, int64_t delayMs) {
    switch (backoff) {
        case BackoffStrategy::Fixed:
            return delayMs;
        case BackoffStrategy::Linear:
            return delayMs * (attempt + 1);
        case BackoffStrategy::Exponential:
            return static_cast<int64_t>(delayMs * std::pow(2.0, attempt));
    }
    return delayMs;
}

/** Clamp to `maxMs` (when > 0) and apply ±`jitter`. Deterministic when jitter == 0. */
inline int64_t clampAndJitter(int64_t raw, int64_t maxMs, double jitter) {
    if (maxMs > 0 && raw > maxMs) raw = maxMs;
    if (jitter > 0.0 && raw > 0) {
        thread_local std::mt19937_64 rng{std::random_device{}()};
        double j = std::clamp(jitter, 0.0, 1.0);
        std::uniform_real_distribution<double> dist(-j, j);
        double factor = 1.0 + dist(rng);
        if (factor < 0.0) factor = 0.0;
        raw = static_cast<int64_t>(static_cast<double>(raw) * factor);
    }
    return raw < 0 ? 0 : raw;
}

}  // namespace detail

/**
 * Final HTTP-lane backoff delay for `attempt`: per-status `backoffMs` override
 * (when set) or the lane curve, clamped to `maxBackoffDelayMs` with ±jitter.
 */
inline int64_t computeBackoffDelay(int attempt, const HttpRetryPolicy& http, int statusCode = 0) {
    int64_t raw = 0;
    bool overridden = false;
    if (statusCode != 0) {
        auto it = http.perStatusCode.find(statusCode);
        if (it != http.perStatusCode.end() && it->second.backoffMs > 0) {
            raw = it->second.backoffMs;
            overridden = true;
        }
    }
    if (!overridden) {
        raw = detail::rawBackoffCurve(attempt, http.backoff, http.backoffDelayMs);
    }
    return detail::clampAndJitter(raw, http.maxBackoffDelayMs, http.backoffJitter);
}

/** Final transport-lane backoff delay for `attempt` on the lane's own curve. */
inline int64_t computeBackoffDelay(int attempt, const TransportRetryPolicy& transport) {
    int64_t raw = detail::rawBackoffCurve(attempt, transport.backoff, transport.backoffDelayMs);
    return detail::clampAndJitter(raw, transport.maxBackoffDelayMs, transport.backoffJitter);
}

}  // namespace mediacache
