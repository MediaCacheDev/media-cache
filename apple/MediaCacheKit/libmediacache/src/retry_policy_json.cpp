#include "mediacache/retry_policy_json.h"
#include <cstdint>

#include <nlohmann/json.hpp>
#include <string>

namespace mediacache {

namespace {

BackoffStrategy backoffFromString(const std::string& s) {
    if (s == "fixed") return BackoffStrategy::Fixed;
    if (s == "linear") return BackoffStrategy::Linear;
    return BackoffStrategy::Exponential;
}

void parseHttpLane(const nlohmann::json& j, HttpRetryPolicy& out) {
    if (j.contains("enabled") && j["enabled"].is_boolean())
        out.enabled = j["enabled"].get<bool>();
    if (j.contains("maxRetries") && j["maxRetries"].is_number_integer())
        out.maxRetries = j["maxRetries"].get<int>();
    if (j.contains("backoff") && j["backoff"].is_string())
        out.backoff = backoffFromString(j["backoff"].get<std::string>());
    if (j.contains("backoffDelayMs") && j["backoffDelayMs"].is_number())
        out.backoffDelayMs = j["backoffDelayMs"].get<int64_t>();
    if (j.contains("maxBackoffDelayMs") && j["maxBackoffDelayMs"].is_number())
        out.maxBackoffDelayMs = j["maxBackoffDelayMs"].get<int64_t>();
    if (j.contains("backoffJitter") && j["backoffJitter"].is_number())
        out.backoffJitter = j["backoffJitter"].get<double>();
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
}

void parseTransportLane(const nlohmann::json& j, TransportRetryPolicy& out) {
    if (j.contains("enabled") && j["enabled"].is_boolean())
        out.enabled = j["enabled"].get<bool>();
    if (j.contains("maxRetries") && j["maxRetries"].is_number_integer())
        out.maxRetries = j["maxRetries"].get<int>();
    if (j.contains("waitForReconnect") && j["waitForReconnect"].is_boolean())
        out.waitForReconnect = j["waitForReconnect"].get<bool>();
    if (j.contains("reconnectWaitMs") && j["reconnectWaitMs"].is_number())
        out.reconnectWaitMs = j["reconnectWaitMs"].get<int64_t>();
    if (j.contains("backoff") && j["backoff"].is_string())
        out.backoff = backoffFromString(j["backoff"].get<std::string>());
    if (j.contains("backoffDelayMs") && j["backoffDelayMs"].is_number())
        out.backoffDelayMs = j["backoffDelayMs"].get<int64_t>();
    if (j.contains("maxBackoffDelayMs") && j["maxBackoffDelayMs"].is_number())
        out.maxBackoffDelayMs = j["maxBackoffDelayMs"].get<int64_t>();
    if (j.contains("backoffJitter") && j["backoffJitter"].is_number())
        out.backoffJitter = j["backoffJitter"].get<double>();
}

}  // namespace

bool parseRetryPolicyJson(std::string_view json, RetryPolicy& out) {
    if (json.empty()) return false;
    try {
        auto j = nlohmann::json::parse(json, nullptr, true, true);
        if (!j.is_object()) return false;
        if (j.contains("http") && j["http"].is_object())
            parseHttpLane(j["http"], out.http);
        if (j.contains("transport") && j["transport"].is_object())
            parseTransportLane(j["transport"], out.transport);
        return true;
    } catch (...) {
        return false;
    }
}

}  // namespace mediacache
