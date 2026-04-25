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
    int maxRetries = -1;      // -1 = use global maxRetries
};

/**
 * Unified retry policy. Identical shape at the cache level (MediaCacheConfig)
 * and the per-request level (GetOptions) — the caller resolves/merges the two
 * before handing a fully-populated RetryPolicy to the engine.
 *
 * Two independent lanes (each with its own attempt counter, both sharing the
 * `backoff*` curve config):
 *   - HTTP lane  (httpStatus > 0): governed by `maxRetries`, `perStatusCode`.
 *     Default is NO retries on 4xx/5xx — caller opts in for known-transient
 *     status codes.
 *   - Transport lane (httpStatus == 0, e.g. offline / DNS / TCP): governed by
 *     `retryOnReconnect`, `reconnectWaitMs`, `maxReconnectRetries`. Default
 *     is a small bounded number of retries (3) so a persistent transport-
 *     level failure can't spin an unbounded loop. `retryOnReconnect: true`
 *     additionally waits for an `online` event between retries when offline.
 */
struct RetryPolicy {
    /** Master switch. When false, the engine performs a single attempt and fails. */
    bool enabled = true;

    // ── HTTP lane ────────────────────────────────────────────────
    /** Max retries on HTTP error status. 0 = never retry error codes. */
    int maxRetries = 0;
    BackoffStrategy backoff = BackoffStrategy::Exponential;
    int64_t backoffDelayMs = 1000;
    /** Upper bound on any single backoff delay. Prevents exponential runaway. */
    int64_t maxBackoffDelayMs = 60000;
    /** ±jitter fraction applied on top of backoff (0 = off, 1 = ±100%). */
    double backoffJitter = 0.2;

    // ── Transport / reconnect lane ───────────────────────────────
    /**
     * When `true` (default) and a `ConnectivityObserver` is wired, transport
     * failures **wait for an `online` event** between retries (bounded by
     * `reconnectWaitMs`). When `false`, retries still happen — but they
     * skip the online-wait and just sleep the backoff curve. To disable the
     * transport lane entirely, set `enabled: false` or `maxReconnectRetries: 0`.
     */
    bool retryOnReconnect = true;
    /** Max wait for one reconnect cycle, in ms. -1 = unbounded (until destroyed / aborted). */
    int64_t reconnectWaitMs = -1;
    /**
     * Total cap on transport-lane retries (across both online-waits and plain
     * backoff sleeps). The bound exists to prevent runaway retry loops when
     * an "always-online but persistently failing" transport keeps erroring
     * (CORS, mock fetcher bug, dead host returning RST). Default `3` keeps
     * the bound tight; set higher (or `-1` for unbounded) when transient
     * retries should be more patient.
     */
    int maxReconnectRetries = 3;

    // ── Per-status overrides (HTTP lane) ─────────────────────────
    std::unordered_map<int, StatusCodeRetryPolicy> perStatusCode;
};

inline bool isRetryableStatus(int statusCode, const RetryPolicy& policy) {
    auto it = policy.perStatusCode.find(statusCode);
    if (it != policy.perStatusCode.end()) {
        return it->second.retry;
    }
    if (statusCode == 408 || statusCode == 429 || statusCode >= 500) return true;
    if (statusCode >= 400 && statusCode < 500) return false;
    return true;
}

inline int maxRetriesForStatus(int statusCode, const RetryPolicy& policy) {
    auto it = policy.perStatusCode.find(statusCode);
    if (it != policy.perStatusCode.end() && it->second.maxRetries >= 0) {
        return it->second.maxRetries;
    }
    return policy.maxRetries;
}

/**
 * Raw backoff curve value in ms, before jitter and clamp.
 * `attempt` is 0-indexed.
 */
inline int64_t computeRawBackoff(int attempt, const RetryPolicy& policy, int statusCode = 0) {
    if (statusCode != 0) {
        auto it = policy.perStatusCode.find(statusCode);
        if (it != policy.perStatusCode.end() && it->second.backoffMs > 0) {
            return it->second.backoffMs;
        }
    }
    switch (policy.backoff) {
        case BackoffStrategy::Fixed:
            return policy.backoffDelayMs;
        case BackoffStrategy::Linear:
            return policy.backoffDelayMs * (attempt + 1);
        case BackoffStrategy::Exponential:
            return static_cast<int64_t>(policy.backoffDelayMs * std::pow(2.0, attempt));
    }
    return policy.backoffDelayMs;
}

/**
 * Final backoff delay to sleep: raw curve clamped to maxBackoffDelayMs,
 * with ±jitter applied. Deterministic when `backoffJitter == 0`.
 */
inline int64_t computeBackoffDelay(int attempt, const RetryPolicy& policy, int statusCode = 0) {
    int64_t raw = computeRawBackoff(attempt, policy, statusCode);
    if (policy.maxBackoffDelayMs > 0 && raw > policy.maxBackoffDelayMs) {
        raw = policy.maxBackoffDelayMs;
    }
    if (policy.backoffJitter > 0.0 && raw > 0) {
        thread_local std::mt19937_64 rng{std::random_device{}()};
        double j = std::clamp(policy.backoffJitter, 0.0, 1.0);
        std::uniform_real_distribution<double> dist(-j, j);
        double factor = 1.0 + dist(rng);
        if (factor < 0.0) factor = 0.0;
        raw = static_cast<int64_t>(static_cast<double>(raw) * factor);
    }
    return raw < 0 ? 0 : raw;
}

}  // namespace mediacache
