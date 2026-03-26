#pragma once
#include <cstdint>
#include <unordered_map>
#include <cmath>

namespace mediacache {

enum class BackoffStrategy { Fixed, Exponential, Linear };

struct StatusCodeRetryPolicy {
    bool retry = true;
    int64_t backoffMs = 0;    // 0 = use default
    int maxRetries = -1;      // -1 = use global maxRetries
};

struct RetryPolicy {
    bool enabled = false;
    int maxRetries = 3;
    BackoffStrategy backoff = BackoffStrategy::Exponential;
    int64_t backoffDelayMs = 1000;
    bool retryOnReconnect = true;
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

inline int64_t computeBackoffDelay(int attempt, const RetryPolicy& policy, int statusCode = 0) {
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

inline int maxRetriesForStatus(int statusCode, const RetryPolicy& policy) {
    auto it = policy.perStatusCode.find(statusCode);
    if (it != policy.perStatusCode.end() && it->second.maxRetries >= 0) {
        return it->second.maxRetries;
    }
    return policy.maxRetries;
}

}  // namespace mediacache
