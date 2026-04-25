#include "mediacache/retry_policy_json.h"

#include <nlohmann/json.hpp>
#include <string>

namespace mediacache {

bool parseRetryPolicyJson(std::string_view json, RetryPolicy& out) {
    if (json.empty()) return false;
    try {
        auto j = nlohmann::json::parse(json, nullptr, true, true);
        if (!j.is_object()) return false;
        if (j.contains("enabled") && j["enabled"].is_boolean())
            out.enabled = j["enabled"].get<bool>();
        if (j.contains("maxRetries") && j["maxRetries"].is_number_integer())
            out.maxRetries = j["maxRetries"].get<int>();
        if (j.contains("backoff") && j["backoff"].is_string()) {
            auto s = j["backoff"].get<std::string>();
            if (s == "fixed") out.backoff = BackoffStrategy::Fixed;
            else if (s == "linear") out.backoff = BackoffStrategy::Linear;
            else out.backoff = BackoffStrategy::Exponential;
        }
        if (j.contains("backoffDelay") && j["backoffDelay"].is_number())
            out.backoffDelayMs = j["backoffDelay"].get<int64_t>();
        if (j.contains("maxBackoffDelay") && j["maxBackoffDelay"].is_number())
            out.maxBackoffDelayMs = j["maxBackoffDelay"].get<int64_t>();
        if (j.contains("backoffJitter") && j["backoffJitter"].is_number())
            out.backoffJitter = j["backoffJitter"].get<double>();
        if (j.contains("retryOnReconnect") && j["retryOnReconnect"].is_boolean())
            out.retryOnReconnect = j["retryOnReconnect"].get<bool>();
        if (j.contains("reconnectWaitMs") && j["reconnectWaitMs"].is_number())
            out.reconnectWaitMs = j["reconnectWaitMs"].get<int64_t>();
        if (j.contains("maxReconnectRetries") && j["maxReconnectRetries"].is_number_integer())
            out.maxReconnectRetries = j["maxReconnectRetries"].get<int>();
        if (j.contains("perStatusCode") && j["perStatusCode"].is_object()) {
            for (auto it = j["perStatusCode"].begin(); it != j["perStatusCode"].end(); ++it) {
                int code = 0;
                try { code = std::stoi(it.key()); } catch (...) { continue; }
                if (!it.value().is_object()) continue;
                StatusCodeRetryPolicy sp;
                if (it.value().contains("retry") && it.value()["retry"].is_boolean())
                    sp.retry = it.value()["retry"].get<bool>();
                if (it.value().contains("backoffMs") && it.value()["backoffMs"].is_number())
                    sp.backoffMs = it.value()["backoffMs"].get<int64_t>();
                if (it.value().contains("maxRetries") && it.value()["maxRetries"].is_number_integer())
                    sp.maxRetries = it.value()["maxRetries"].get<int>();
                out.perStatusCode[code] = sp;
            }
        }
        return true;
    } catch (...) {
        return false;
    }
}

}  // namespace mediacache
